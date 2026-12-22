// Integrasi kamera/CCTV. Semua sumber diubah menjadi aliran JPEG yang sama, lalu dibagikan ke semua penonton
// lewat satu koneksi sumber per kamera (hub), sehingga 10 layar yang menayangkan kamera yang sama hanya
// membebani kamera sekali. Layar menerima multipart/x-mixed-replace (cukup <img src>); URL dan kredensial
// kamera tidak pernah keluar dari server.
//
//   http     MJPEG (multipart) atau snapshot JPEG yang diambil berkala; autentikasi Basic lewat user:pass@ di URL
//   rtsp     ffmpeg menarik RTSP lalu mengeluarkan JPEG
//   usb      ffmpeg membaca perangkat V4L2 di server (/dev/videoN)
//   browser  kamera pada perangkat yang membuka papan (getUserMedia); server hanya menyimpan konfigurasi
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { db, tx } from './db.js';
import { HttpError, bus } from './service.js';

export const KINDS = ['http', 'rtsp', 'usb', 'browser'];
export const MAX_VIEWERS = Number(process.env.CAMERA_MAX_VIEWERS || 30);
const IDLE_STOP_MS = 5000;       // sumber dihentikan setelah penonton terakhir pergi
const FIRST_FRAME_MS = 12000;
const MAX_FRAME = 4 * 1024 * 1024;
const TLS_INSECURE = process.env.CAMERA_TLS_INSECURE === '1'; // kamera https bersertifikat self-signed

// ---------- Validasi dan penyamaran ----------

const DEVICE_RE = /^\/dev\/video\d{1,3}$/;
const MASK = '***';

function parseUrl(raw, protocols) {
  let u;
  try {
    u = new URL(String(raw || '').trim());
  } catch {
    throw new HttpError(400, 'URL kamera tidak valid');
  }
  if (!protocols.includes(u.protocol)) throw new HttpError(400, 'URL harus berawalan ' + protocols.map((x) => x + '//').join(' atau '));
  if (!u.hostname) throw new HttpError(400, 'URL kamera tidak memiliki alamat host');
  return u;
}

export function maskUrl(raw) {
  if (!raw) return '';
  try {
    const u = new URL(raw);
    if (u.password) u.password = MASK;
    return u.toString();
  } catch {
    return '';
  }
}

// Menormalkan isian form. Bila password URL berupa "***" (hasil penyamaran saat ditampilkan), password lama dipakai ulang.
export function normalizeInput(b, existing = null) {
  const name = String(b.name || '').trim().slice(0, 80);
  if (!name) throw new HttpError(400, 'Nama kamera wajib diisi');
  const kind = String(b.kind || '');
  if (!KINDS.includes(kind)) throw new HttpError(400, 'Jenis kamera tidak dikenal');
  const fps = Math.max(1, Math.min(15, parseInt(b.fps, 10) || 5));
  let url = null;
  let device = null;
  if (kind === 'http' || kind === 'rtsp') {
    const u = parseUrl(b.url, kind === 'http' ? ['http:', 'https:'] : ['rtsp:', 'rtsps:']);
    if (u.password === MASK) {
      let old = null;
      try { old = existing && existing.url ? new URL(existing.url) : null; } catch { /* abaikan */ }
      if (!old || old.username !== u.username) throw new HttpError(400, 'Masukkan ulang password kamera');
      u.password = old.password;
    }
    url = u.toString();
    if (url.length > 500) throw new HttpError(400, 'URL kamera terlalu panjang');
  } else if (kind === 'usb') {
    device = String(b.device || '').trim();
    if (!DEVICE_RE.test(device)) throw new HttpError(400, 'Perangkat harus berbentuk /dev/video0');
  } else {
    device = String(b.device || '').trim().slice(0, 80) || null; // petunjuk nama kamera (opsional)
  }
  const screenIds = [...new Set((Array.isArray(b.screenIds) ? b.screenIds : []).map(Number).filter(Number.isInteger))];
  return { name, kind, url, device, fps, active: b.active === false || b.active === 0 ? 0 : 1, screenIds };
}

const row = (id) => db.prepare('SELECT * FROM cameras WHERE id = ?').get(id);

// Tanpa layar terpilih = tampil di semua layar (sama seperti konten).
function present(c) {
  const screens = db.prepare('SELECT s.id, s.name FROM camera_screens cs JOIN screens s ON s.id = cs.screen_id WHERE cs.camera_id = ? ORDER BY s.name').all(c.id);
  return { id: c.id, name: c.name, kind: c.kind, url: maskUrl(c.url), device: c.device || '', fps: c.fps, active: !!c.active,
    screenIds: screens.map((s) => s.id), screens: screens.map((s) => s.name) };
}

// Kamera yang tampil di sebuah layar: aktif, dan (tanpa batasan layar, atau layar ini dipilih). Slug kosong atau tidak
// dikenal berarti hanya kamera tanpa batasan layar, seperti konten bersama di alamat /.
export function visibleFor(slug) {
  const screen = slug ? db.prepare('SELECT id FROM screens WHERE slug = ?').get(slug) : null;
  return db.prepare(
    `SELECT c.id, c.name, c.kind, c.device FROM cameras c
      WHERE c.active = 1
        AND (NOT EXISTS (SELECT 1 FROM camera_screens x WHERE x.camera_id = c.id)
             OR EXISTS (SELECT 1 FROM camera_screens x WHERE x.camera_id = c.id AND x.screen_id = ?))
      ORDER BY c.name COLLATE NOCASE, c.id`
  ).all(screen ? screen.id : -1).map((c) => ({ id: c.id, name: c.name, kind: c.kind, device: c.kind === 'browser' ? c.device || '' : '' }));
}

export function list() {
  return db.prepare('SELECT * FROM cameras ORDER BY name').all().map(present);
}

export function save(id, b) {
  const existing = id ? row(id) : null;
  if (id && !existing) throw new HttpError(404, 'Kamera tidak ditemukan');
  const v = normalizeInput(b, existing);
  for (const sid of v.screenIds) if (!db.prepare('SELECT 1 FROM screens WHERE id = ?').get(sid)) throw new HttpError(400, 'Layar tidak ditemukan');
  let rid = id;
  tx(() => {
    if (id) {
      db.prepare('UPDATE cameras SET name = ?, kind = ?, url = ?, device = ?, fps = ?, active = ? WHERE id = ?').run(v.name, v.kind, v.url, v.device, v.fps, v.active, id);
    } else {
      rid = Number(db.prepare('INSERT INTO cameras (name, kind, url, device, fps, active) VALUES (?, ?, ?, ?, ?, ?)').run(v.name, v.kind, v.url, v.device, v.fps, v.active).lastInsertRowid);
    }
    db.prepare('DELETE FROM camera_screens WHERE camera_id = ?').run(rid);
    const ins = db.prepare('INSERT OR IGNORE INTO camera_screens (camera_id, screen_id) SELECT ?, id FROM screens WHERE id = ?');
    for (const sid of v.screenIds) ins.run(rid, sid);
  });
  if (id) invalidate(id); // sumber lama dihentikan; penonton menyambung ulang ke konfigurasi baru
  bus.emit('screens');
  return { ok: true, id: rid };
}

export function remove(id) {
  invalidate(id);
  db.prepare('DELETE FROM cameras WHERE id = ?').run(id);
  bus.emit('screens');
  return { ok: true };
}

// Perangkat V4L2 yang terlihat oleh server (di Docker perlu --device /dev/video0).
export function devices() {
  try {
    return fs.readdirSync('/dev').filter((n) => /^video\d{1,3}$/.test(n)).sort((a, b) => parseInt(a.slice(5), 10) - parseInt(b.slice(5), 10)).map((n) => '/dev/' + n);
  } catch {
    return [];
  }
}

// Aliran publik hanya untuk kamera aktif (sama seperti konten yang nonaktif tidak tampil); kamera browser tidak punya aliran server.
export function isPublic(id) {
  const c = row(id);
  return !!c && !!c.active && c.kind !== 'browser';
}

export const exists = (id) => !!row(id);

// ---------- Pemecah aliran JPEG ----------

const SOI = Buffer.from([0xff, 0xd8, 0xff]);
const EOI = Buffer.from([0xff, 0xd9]);

// Mengeluarkan setiap frame JPEG dari aliran byte (MJPEG multipart atau JPEG berurutan dari ffmpeg).
// Penanda akhir FFD9 tidak muncul di data terkompresi (FF selalu diselingi 00), jadi pemindaian aman.
export function createSplitter(onFrame, maxFrame = MAX_FRAME) {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    for (;;) {
      const s = buf.indexOf(SOI);
      if (s < 0) {
        buf = buf.subarray(Math.max(0, buf.length - 2));
        return;
      }
      const e = buf.indexOf(EOI, s + 2);
      if (e < 0) {
        buf = buf.subarray(s);
        if (buf.length > maxFrame) buf = Buffer.alloc(0); // frame rusak/terlalu besar
        return;
      }
      onFrame(buf.subarray(s, e + 2));
      buf = buf.subarray(e + 2);
    }
  };
}

// ---------- Sumber ----------

const FILTER = (fps) => `fps=${fps},scale=-2:'min(720,ih)'`;

// Argumen ffmpeg tanpa shell (spawn dengan array). Kredensial RTSP ikut di argumen proses, jadi terlihat oleh
// pengguna lain di mesin yang sama lewat `ps`; gunakan akun kamera khusus baca-saja.
export function ffmpegArgs(cam) {
  const out = ['-an', '-vf', FILTER(cam.fps || 5), '-q:v', '5', '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1'];
  const base = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
  if (cam.kind === 'rtsp') {
    return [...base, '-fflags', 'nobuffer', '-flags', 'low_delay', '-rtsp_transport', 'tcp', '-timeout', '10000000', '-i', cam.url, ...out];
  }
  if (cam.kind === 'usb') {
    if (!DEVICE_RE.test(cam.device || '')) throw new Error('Perangkat tidak valid');
    return [...base, '-f', 'v4l2', '-framerate', String(Math.max(5, cam.fps || 5)), '-i', cam.device, ...out];
  }
  throw new Error('Jenis kamera tidak memakai ffmpeg');
}

// Menyamarkan URL (dan password) dari pesan galat sebelum disimpan atau ditampilkan.
function scrub(text, cam) {
  let t = String(text || '');
  if (cam.url) {
    t = t.split(cam.url).join(maskUrl(cam.url));
    try { const u = new URL(cam.url); if (u.password) t = t.split(decodeURIComponent(u.password)).join(MASK); } catch { /* abaikan */ }
  }
  return t.trim().split('\n').slice(-2).join(' ').slice(0, 200);
}

function ffmpegSource(args, cam, { onFrame, onClose }, bin = 'ffmpeg') {
  let p;
  let tail = '';
  let closed = false;
  const done = (msg) => { if (!closed) { closed = true; onClose(msg); } };
  try {
    p = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    setImmediate(() => done('ffmpeg tidak dapat dijalankan'));
    return () => {};
  }
  p.stdout.on('data', createSplitter(onFrame));
  p.stderr.on('data', (d) => { tail = (tail + d).slice(-600); });
  p.on('error', () => done('ffmpeg tidak terpasang di server'));
  p.on('close', (code, sig) => done(scrub(tail, cam) || (sig ? 'ffmpeg dihentikan' : 'ffmpeg berhenti (kode ' + code + ')')));
  return () => { closed = true; try { p.kill('SIGKILL'); } catch { /* sudah selesai */ } };
}

// Kamera HTTP: MJPEG (aliran tak berujung) atau snapshot JPEG (tiap permintaan satu gambar, diulang tiap 1/fps detik).
function httpSource(cam, { onFrame, onClose }) {
  let req = null;
  let timer = null;
  let stopped = false;
  const fail = (msg) => { if (!stopped) { stopped = true; try { req && req.destroy(); } catch { /* abaikan */ } clearTimeout(timer); onClose(msg); } };

  const fetchOnce = (urlStr, hops) => {
    let u;
    try { u = new URL(urlStr); } catch { return fail('URL tidak valid'); }
    const mod = u.protocol === 'https:' ? https : http;
    const opts = { method: 'GET', timeout: 10000, headers: { 'user-agent': 'papan-informasi', accept: 'image/jpeg, multipart/x-mixed-replace, */*' } };
    if (u.username) opts.auth = decodeURIComponent(u.username) + ':' + decodeURIComponent(u.password);
    if (u.protocol === 'https:' && TLS_INSECURE) opts.rejectUnauthorized = false;
    req = mod.request(u, opts, (res) => {
      const code = res.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(code) && res.headers.location && hops < 3) {
        res.resume();
        let next;
        try { next = new URL(res.headers.location, u).toString(); } catch { return fail('Pengalihan tidak valid'); }
        return fetchOnce(next, hops + 1);
      }
      if (code === 401) { res.resume(); return fail('Kamera menolak login (hanya autentikasi Basic yang didukung)'); }
      if (code !== 200) { res.resume(); return fail('Kamera membalas HTTP ' + code); }
      const type = String(res.headers['content-type'] || '').toLowerCase();
      if (type.startsWith('multipart/') || type.includes('mjpeg')) {
        res.on('data', createSplitter(onFrame));
        res.on('end', () => fail('Aliran kamera terputus'));
        res.on('error', () => fail('Aliran kamera terputus'));
        return;
      }
      const parts = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > MAX_FRAME) return fail('Gambar kamera terlalu besar');
        parts.push(c);
      });
      res.on('end', () => {
        if (stopped) return;
        const body = Buffer.concat(parts);
        if (body.length < 4 || body[0] !== 0xff || body[1] !== 0xd8) return fail('Kamera tidak mengirim gambar JPEG');
        onFrame(body);
        timer = setTimeout(() => fetchOnce(cam.url, 0), Math.max(66, Math.round(1000 / (cam.fps || 1))));
      });
      res.on('error', () => fail('Koneksi ke kamera terputus'));
    });
    req.on('timeout', () => fail('Kamera tidak menjawab (timeout)'));
    req.on('error', (e) => fail(scrub(e.code === 'ECONNREFUSED' ? 'Koneksi ke kamera ditolak' : e.code === 'ENOTFOUND' ? 'Alamat kamera tidak ditemukan' : e.message, cam)));
    req.end();
  };
  fetchOnce(cam.url, 0);
  return () => { stopped = true; clearTimeout(timer); try { req && req.destroy(); } catch { /* abaikan */ } };
}

function startSource(cam, handlers) {
  if (cam.kind === 'http') return httpSource(cam, handlers);
  return ffmpegSource(ffmpegArgs(cam), cam, handlers);
}

// ---------- Hub: satu sumber per kamera, dibagi ke semua penonton ----------

const hubs = new Map(); // id -> { cam, sinks:Set, stop, state, error, last, lastAt, backoff, retry, idle }

function hubOf(id) {
  let h = hubs.get(id);
  if (!h) {
    h = { id, cam: null, sinks: new Set(), stop: null, state: 'idle', error: '', last: null, lastAt: 0, backoff: 2000, retry: null, idle: null };
    hubs.set(id, h);
  }
  return h;
}

function connect(h) {
  clearTimeout(h.retry);
  h.retry = null;
  const c = row(h.id);
  if (!c || !c.active || c.kind === 'browser') { h.state = 'error'; h.error = 'Kamera tidak aktif'; return; }
  h.cam = c;
  h.state = 'connecting';
  h.error = '';
  const gen = (h.gen = (h.gen || 0) + 1);
  h.stop = startSource(c, {
    onFrame(frame) {
      if (h.gen !== gen) return;
      if (h.state !== 'live') { h.state = 'live'; h.error = ''; }
      h.backoff = 2000;
      h.last = frame;
      h.lastAt = Date.now();
      for (const s of h.sinks) s.write(frame);
    },
    onClose(msg) {
      if (h.gen !== gen) return;
      h.stop = null;
      h.state = 'error';
      h.error = msg || 'Sumber kamera berhenti';
      if (h.sinks.size) {
        h.retry = setTimeout(() => { h.retry = null; connect(h); }, h.backoff);
        h.retry.unref();
        h.backoff = Math.min(30000, h.backoff * 2);
      }
    },
  });
}

function halt(h) {
  h.gen = (h.gen || 0) + 1;
  clearTimeout(h.retry);
  h.retry = null;
  clearTimeout(h.idle);
  if (h.stop) { try { h.stop(); } catch { /* abaikan */ } }
  h.stop = null;
  h.state = 'idle';
  h.last = null;
}

// Mendaftarkan penonton {write(frame), end()}. Mengembalikan fungsi berhenti menonton.
export function subscribe(id, sink) {
  const h = hubOf(id);
  if (h.sinks.size >= MAX_VIEWERS) throw new HttpError(503, 'Terlalu banyak penonton untuk kamera ini');
  clearTimeout(h.idle);
  h.sinks.add(sink);
  if (!h.stop && !h.retry) connect(h);
  if (h.last && Date.now() - h.lastAt < 5000) sink.write(h.last);
  return () => {
    h.sinks.delete(sink);
    if (!h.sinks.size) {
      clearTimeout(h.idle);
      h.idle = setTimeout(() => { if (!h.sinks.size) halt(h); }, IDLE_STOP_MS);
      h.idle.unref();
    }
  };
}

// Menghentikan sumber dan memutus penonton (kamera diubah atau dihapus); layar menyambung ulang sendiri.
export function invalidate(id) {
  const h = hubs.get(id);
  if (!h) return;
  for (const s of h.sinks) { try { s.end(); } catch { /* abaikan */ } }
  h.sinks.clear();
  halt(h);
  hubs.delete(id);
}

export function status(id) {
  const h = hubs.get(id);
  if (!h) return { state: 'idle', error: '', viewers: 0 };
  return { state: h.state, error: h.error, viewers: h.sinks.size };
}

// Uji sambungan: tunggu satu frame (atau galat) lalu lepas. Dipakai tombol "Uji" dan pratinjau admin.
export function probe(id, timeoutMs = FIRST_FRAME_MS) {
  return new Promise((resolve) => {
    let unsub = () => {};
    let timer = null;
    let poll = null;
    const finish = (r) => { clearTimeout(timer); clearInterval(poll); setImmediate(() => unsub()); resolve(r); };
    const sink = { write: (frame) => finish({ ok: true, bytes: frame.length, frame }), end: () => finish({ ok: false, error: 'Dibatalkan' }) };
    try { unsub = subscribe(id, sink); } catch (e) { return resolve({ ok: false, error: e.message }); }
    poll = setInterval(() => {
      const s = status(id);
      if (s.state === 'error' && s.error) finish({ ok: false, error: s.error });
    }, 150);
    timer = setTimeout(() => finish({ ok: false, error: status(id).error || 'Tidak ada gambar dalam ' + Math.round(timeoutMs / 1000) + ' detik' }), timeoutMs);
  });
}

export function shutdown() {
  for (const h of hubs.values()) {
    for (const s of h.sinks) { try { s.end(); } catch { /* abaikan */ } }
    h.sinks.clear();
    halt(h);
  }
  hubs.clear();
}

// Untuk pengujian: menjalankan sumber ffmpeg dengan argumen sendiri (mis. lavfi testsrc).
export const _ffmpegSource = ffmpegSource;
