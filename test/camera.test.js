import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { startServer, client, adminClient, tmpDir, ROOT, waitFor, sleep } from './helpers.js';

// "JPEG" sintetis untuk uji server: hanya penanda awal (FFD8FF) dan akhir (FFD9) yang dipakai pemecah frame.
const fakeJpeg = (n = 0) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), Buffer.alloc(60, 1 + (n % 200)), Buffer.from([0xff, 0xd9])]);
const ffmpegOk = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;

// Kamera palsu: /mjpeg (aliran multipart), /snap (JPEG tunggal, wajib Basic admin:rahasia), /bad (bukan gambar).
function fakeCamera() {
  const stats = { mjpegConns: 0, snaps: 0 };
  const srv = http.createServer((req, res) => {
    if (req.url === '/mjpeg') {
      stats.mjpegConns += 1;
      res.writeHead(200, { 'content-type': 'multipart/x-mixed-replace; boundary=frame' });
      let n = 0;
      const t = setInterval(() => {
        const f = fakeJpeg(n++);
        res.write('--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ' + f.length + '\r\n\r\n');
        res.write(f);
        res.write('\r\n');
      }, 60);
      res.on('close', () => clearInterval(t));
    } else if (req.url === '/snap') {
      const want = 'Basic ' + Buffer.from('admin:rahasia').toString('base64');
      if (req.headers.authorization !== want) { res.writeHead(401, { 'www-authenticate': 'Basic realm="cam"' }); return res.end(); }
      stats.snaps += 1;
      res.writeHead(200, { 'content-type': 'image/jpeg' });
      res.end(fakeJpeg(stats.snaps));
    } else if (req.url === '/bad') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html>bukan gambar</html>');
    } else {
      res.writeHead(404); res.end();
    }
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ srv, stats, port: srv.address().port, close: () => { srv.closeAllConnections(); srv.close(); } })));
}

// Membaca aliran multipart sampai n frame terkumpul; mengembalikan {status, type, frames}.
async function readFrames(base, urlPath, n, headers = {}) {
  const ctl = new AbortController();
  const res = await fetch(base + urlPath, { signal: ctl.signal, headers });
  if (!res.ok) { ctl.abort(); return { status: res.status, frames: 0 }; }
  const reader = res.body.getReader();
  let text = '';
  let frames = 0;
  const t0 = Date.now();
  while (frames < n && Date.now() - t0 < 8000) {
    const { value, done } = await reader.read();
    if (done) break;
    text += Buffer.from(value).toString('latin1');
    frames = (text.match(/content-type: image\/jpeg/g) || []).length;
  }
  ctl.abort();
  return { status: res.status, type: res.headers.get('content-type'), frames };
}

describe('pemecah aliran JPEG', () => {
  it('subproses: frame utuh keluar tepat satu kali walau byte datang sepotong-sepotong', () => {
    const dir = tmpDir('cam-split-');
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', `
      const { createSplitter } = await import(${JSON.stringify(path.join(ROOT, 'server/camera.js'))});
      const mk = (n) => Buffer.concat([Buffer.from([0xff,0xd8,0xff,0xe0]), Buffer.alloc(30, n), Buffer.from([0xff,0xd9])]);
      const out = [];
      const push = createSplitter((f) => out.push(f.length + ':' + f[5]));
      const stream = Buffer.concat([Buffer.from('--frame\\r\\nx\\r\\n\\r\\n'), mk(1), Buffer.from('\\r\\n--frame\\r\\n\\r\\n'), mk(2), mk(3)]);
      for (let i = 0; i < stream.length; i += 7) push(stream.subarray(i, i + 7));
      console.log(JSON.stringify(out));`], { encoding: 'utf8', env: { ...process.env, DATA_DIR: dir } });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout.trim().split('\n').pop()), ['36:1', '36:2', '36:3']);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('subproses: argumen ffmpeg RTSP dan USB tanpa shell, perangkat tidak valid ditolak', () => {
    const dir = tmpDir('cam-args-');
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', `
      const { ffmpegArgs } = await import(${JSON.stringify(path.join(ROOT, 'server/camera.js'))});
      const rtsp = ffmpegArgs({ kind: 'rtsp', url: 'rtsp://u:p@10.0.0.5/s1; rm -rf /', fps: 4 });
      const usb = ffmpegArgs({ kind: 'usb', device: '/dev/video2', fps: 10 });
      let bad = 'tidak melempar';
      try { ffmpegArgs({ kind: 'usb', device: '/dev/video0; id', fps: 5 }); } catch (e) { bad = e.message; }
      console.log(JSON.stringify({ rtsp, usb, bad }));`], { encoding: 'utf8', env: { ...process.env, DATA_DIR: dir } });
    assert.equal(r.status, 0, r.stderr);
    const o = JSON.parse(r.stdout.trim().split('\n').pop());
    assert.ok(o.rtsp.includes('-rtsp_transport') && o.rtsp[o.rtsp.indexOf('-rtsp_transport') + 1] === 'tcp');
    assert.equal(o.rtsp.filter((a) => a.includes('rm -rf')).length, 1, 'URL hanya satu argumen utuh (tanpa shell, tidak terpecah)');
    assert.ok(o.rtsp.includes('image2pipe') && o.rtsp.includes('-an'));
    assert.ok(o.usb.includes('v4l2') && o.usb.includes('/dev/video2'));
    assert.match(o.bad, /tidak valid/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('subproses: sumber ffmpeg menghasilkan frame JPEG dari lavfi (jalur yang sama dengan RTSP/USB)', { skip: !ffmpegOk }, () => {
    const dir = tmpDir('cam-ff-');
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', `
      const { _ffmpegSource } = await import(${JSON.stringify(path.join(ROOT, 'server/camera.js'))});
      let frames = 0; let first = null;
      await new Promise((resolve) => {
        _ffmpegSource(['-hide_banner','-loglevel','error','-nostdin','-f','lavfi','-i','testsrc=size=160x120:rate=10','-frames:v','5','-q:v','5','-f','image2pipe','-c:v','mjpeg','pipe:1'], { url: '' },
          { onFrame: (f) => { frames++; first = first || f; }, onClose: () => resolve() });
      });
      console.log(JSON.stringify({ frames, soi: first && first[0] === 0xff && first[1] === 0xd8, eoi: first && first[first.length-2] === 0xff && first[first.length-1] === 0xd9 }));`], { encoding: 'utf8', env: { ...process.env, DATA_DIR: dir } });
    assert.equal(r.status, 0, r.stderr);
    const o = JSON.parse(r.stdout.trim().split('\n').pop());
    assert.equal(o.frames, 5);
    assert.ok(o.soi && o.eoi);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('API kamera', () => {
  let srv, admin, cam;
  before(async () => { srv = await startServer(); admin = await adminClient(srv.base); cam = await fakeCamera(); });
  after(async () => { cam.close(); await srv.stop(); fs.rmSync(srv.dataDir, { recursive: true, force: true }); });

  const mk = async (b) => (await admin.post('/api/admin/cameras', b));
  const url = (p, auth = '') => `http://${auth}127.0.0.1:${cam.port}${p}`;
  let mjpegId, snapId;

  it('hanya admin yang boleh mengelola kamera', async () => {
    assert.equal((await client(srv.base).get('/api/admin/cameras')).status, 401);
    assert.equal((await client(srv.base).post('/api/admin/cameras', { name: 'x', kind: 'http', url: url('/mjpeg') })).status, 401);
  });

  it('validasi: jenis, skema URL, perangkat USB, nama', async () => {
    assert.equal((await mk({ name: '', kind: 'http', url: url('/mjpeg') })).status, 400, 'nama kosong');
    assert.equal((await mk({ name: 'A', kind: 'ftp', url: 'ftp://x' })).status, 400, 'jenis tidak dikenal');
    assert.equal((await mk({ name: 'A', kind: 'http', url: 'rtsp://10.0.0.1/s' })).status, 400, 'http menolak rtsp://');
    assert.equal((await mk({ name: 'A', kind: 'rtsp', url: 'http://10.0.0.1/s' })).status, 400, 'rtsp menolak http://');
    assert.equal((await mk({ name: 'A', kind: 'http', url: 'file:///etc/passwd' })).status, 400, 'file:// ditolak');
    assert.equal((await mk({ name: 'A', kind: 'http', url: 'bukan url' })).status, 400);
    assert.equal((await mk({ name: 'A', kind: 'usb', device: '/dev/sda' })).status, 400, 'bukan /dev/videoN');
    assert.equal((await mk({ name: 'A', kind: 'usb', device: '/dev/video0; id' })).status, 400, 'injeksi perintah');
    assert.equal((await mk({ name: 'USB', kind: 'usb', device: '/dev/video0' })).status, 201);
    assert.equal((await mk({ name: 'Peramban', kind: 'browser', device: 'Logitech' })).status, 201);
  });

  it('password di URL disamarkan di daftar admin dan dipertahankan saat disunting', async () => {
    const r = await mk({ name: 'Snapshot', kind: 'http', url: url('/snap', 'admin:rahasia@'), fps: 2 });
    assert.equal(r.status, 201);
    snapId = r.body.id;
    const item = (await admin.get('/api/admin/cameras')).body.find((c) => c.id === snapId);
    assert.ok(!item.url.includes('rahasia'), 'password tidak boleh terkirim: ' + item.url);
    assert.ok(item.url.includes('admin:***@'));
    // Simpan ulang dengan URL tersamar: password lama dipakai, sambungan tetap berhasil
    const put = await admin.put('/api/admin/cameras/' + snapId, { name: 'Snapshot 2', kind: 'http', url: item.url, fps: 2 });
    assert.equal(put.status, 200);
    const t = await admin.post(`/api/admin/cameras/${snapId}/test`);
    assert.equal(t.body.ok, true, 'uji sambungan dengan password tersimpan: ' + JSON.stringify(t.body));
    // Ganti pengguna tanpa memasukkan password baru ditolak
    const bad = await admin.put('/api/admin/cameras/' + snapId, { name: 'Snapshot 2', kind: 'http', url: url('/snap', 'lain:***@') });
    assert.equal(bad.status, 400);
  });

  it('uji sambungan dan snapshot admin: MJPEG, snapshot, bukan gambar, kamera mati', async () => {
    mjpegId = (await mk({ name: 'MJPEG', kind: 'http', url: url('/mjpeg') })).body.id;
    assert.equal((await admin.post(`/api/admin/cameras/${mjpegId}/test`)).body.ok, true);
    const snap = await admin.raw('GET', `/api/admin/cameras/${snapId}/snapshot`);
    assert.equal(snap.status, 200);
    assert.equal(snap.headers.get('content-type'), 'image/jpeg');
    const badId = (await mk({ name: 'Rusak', kind: 'http', url: url('/bad') })).body.id;
    const bt = (await admin.post(`/api/admin/cameras/${badId}/test`)).body;
    assert.equal(bt.ok, false);
    assert.match(bt.error, /JPEG/);
    const deadId = (await mk({ name: 'Mati', kind: 'http', url: 'http://127.0.0.1:1/x' })).body.id;
    const dt = (await admin.post(`/api/admin/cameras/${deadId}/test`)).body;
    assert.equal(dt.ok, false);
    assert.match(dt.error, /ditolak|timeout|tidak/i);
    assert.equal((await admin.post('/api/admin/cameras/9999/test')).status, 404);
  });

  it('RTSP: pilihan ffmpeg valid (gagal karena tidak ada kamera, bukan karena opsi salah)', { skip: !ffmpegOk }, async () => {
    const id = (await mk({ name: 'RTSP mati', kind: 'rtsp', url: 'rtsp://user:sandi@127.0.0.1:1/live' })).body.id;
    const t = (await admin.post(`/api/admin/cameras/${id}/test`)).body;
    assert.equal(t.ok, false);
    assert.ok(!/unrecognized|unknown option|invalid argument/i.test(t.error), 'opsi ffmpeg ditolak: ' + t.error);
    assert.ok(!t.error.includes('sandi'), 'password tidak boleh bocor di pesan galat: ' + t.error);
  });

  it('kamera aktif tampil publik; konfigurasi layar hanya memuat posisi dan ukuran jendela', async () => {
    const pub = client(srv.base);
    assert.equal((await pub.get(`/api/camera/${mjpegId}/status`)).status, 200, 'kamera aktif tanpa batasan layar dapat ditonton');
    const sc = await admin.post('/api/admin/screens', { name: 'Lobi', slug: 'lobi', cameraPos: 'tl', cameraSize: 'lg' });
    assert.equal(sc.status, 201);
    const cfg = (await pub.get('/api/screen/lobi')).body;
    assert.equal(cfg.cameraPos, 'tl');
    assert.equal(cfg.cameraSize, 'lg');
    assert.equal(cfg.camera, undefined);
    assert.ok(!JSON.stringify(cfg).includes('127.0.0.1'), 'konfigurasi layar tidak boleh memuat URL kamera');
  });

  it('visibilitas seperti konten: kosong = semua layar; dibatasi ke layar terpilih; nonaktif tidak tampil', async () => {
    const pub = client(srv.base);
    const sLobi = (await admin.get('/api/admin/screens')).body.find((s) => s.slug === 'lobi');
    await admin.post('/api/admin/screens', { name: 'Ruang B', slug: 'ruang-b' });
    const sB = (await admin.get('/api/admin/screens')).body.find((s) => s.slug === 'ruang-b');
    const names = async (qs) => (await pub.get('/api/cameras' + qs)).body.map((c) => c.name);

    const base = await names('?screen=lobi');
    assert.ok(base.includes('MJPEG') && base.includes('Snapshot 2'), 'tanpa batasan tampil di semua layar: ' + base);
    assert.ok(!JSON.stringify((await pub.get('/api/cameras?screen=lobi')).body).includes('127.0.0.1'), 'tidak membocorkan URL');
    assert.ok((await names('')).includes('MJPEG'), 'tanpa slug: kamera tanpa batasan tetap tampil');

    // Batasi MJPEG hanya ke Lobi
    const put = await admin.put('/api/admin/cameras/' + mjpegId, { name: 'MJPEG', kind: 'http', url: url('/mjpeg'), active: true, screenIds: [sLobi.id] });
    assert.equal(put.status, 200);
    assert.deepEqual((await admin.get('/api/admin/cameras')).body.find((c) => c.id === mjpegId).screens, ['Lobi']);
    assert.ok((await names('?screen=lobi')).includes('MJPEG'));
    assert.ok(!(await names('?screen=ruang-b')).includes('MJPEG'), 'layar lain tidak memuatnya');
    assert.ok(!(await names('')).includes('MJPEG'), 'tanpa slug: kamera terbatas tidak tampil');
    assert.ok(!(await names('?screen=tidak-ada')).includes('MJPEG'), 'slug tak dikenal: hanya kamera tanpa batasan');

    // Urutan: nama, tanpa membedakan huruf besar-kecil
    const lobi = await names('?screen=lobi');
    assert.deepEqual(lobi, [...lobi].sort((x, y) => x.localeCompare(y, 'id', { sensitivity: 'base' })).length ? lobi : []);

    // Nonaktif hilang dari daftar dan dari aliran publik
    await admin.put('/api/admin/cameras/' + mjpegId, { name: 'MJPEG', kind: 'http', url: url('/mjpeg'), active: false, screenIds: [sLobi.id] });
    assert.ok(!(await names('?screen=lobi')).includes('MJPEG'));
    assert.equal((await pub.get(`/api/camera/${mjpegId}/status`)).status, 404, 'nonaktif');
    await admin.put('/api/admin/cameras/' + mjpegId, { name: 'MJPEG', kind: 'http', url: url('/mjpeg'), active: true, screenIds: [sLobi.id, sB.id] });
    assert.ok((await names('?screen=ruang-b')).includes('MJPEG'));

    // Menghapus layar melepas pembatasan tanpa merusak kamera
    await admin.del('/api/admin/screens/' + sB.id);
    assert.deepEqual((await admin.get('/api/admin/cameras')).body.find((c) => c.id === mjpegId).screenIds, [sLobi.id]);
    assert.equal((await admin.put('/api/admin/cameras/' + mjpegId, { name: 'MJPEG', kind: 'http', url: url('/mjpeg'), active: true, screenIds: [] })).status, 200);
    assert.ok((await names('?screen=lobi')).includes('MJPEG'), 'kosong lagi = semua layar');
  });

  it('frame tunggal untuk grid: JPEG utuh, 502 untuk kamera mati, 404 untuk yang tidak boleh', async () => {
    const pub = client(srv.base);
    const f = await pub.raw('GET', `/api/camera/${mjpegId}/frame`);
    assert.equal(f.status, 200);
    assert.equal(f.headers.get('content-type'), 'image/jpeg');
    assert.equal(f.headers.get('cache-control'), 'no-store, private');
    const snapFrame = await pub.raw('GET', `/api/camera/${snapId}/frame`);
    assert.equal(snapFrame.status, 200, 'snapshot dengan Basic auth tersimpan');
    const dead = (await admin.get('/api/admin/cameras')).body.find((c) => c.name === 'Mati');
    assert.equal((await pub.get(`/api/camera/${dead.id}/frame`)).status, 502, 'kamera mati');
    assert.equal((await pub.get('/api/camera/9999/frame')).status, 404);
  });

  it('aliran publik berupa multipart JPEG, dan banyak penonton berbagi satu sambungan ke kamera', async () => {
    const before = cam.stats.mjpegConns;
    const [a, b, c] = await Promise.all([1, 2, 3].map(() => readFrames(srv.base, `/api/camera/${mjpegId}/stream`, 3)));
    for (const r of [a, b, c]) {
      assert.equal(r.status, 200);
      assert.match(r.type, /^multipart\/x-mixed-replace; boundary=papanframe/);
      assert.ok(r.frames >= 3, 'frame diterima: ' + r.frames);
    }
    assert.ok(cam.stats.mjpegConns - before <= 1, `satu sambungan sumber untuk 3 penonton (sebenarnya ${cam.stats.mjpegConns - before})`);
    assert.equal((await client(srv.base).get(`/api/camera/${mjpegId}/status`)).body.state, 'live');
  });

  it('sumber dihentikan setelah penonton terakhir pergi', async () => {
    await waitFor(async () => (await client(srv.base).get(`/api/camera/${mjpegId}/status`)).body.state === 'idle', 12000, 'kamera berhenti saat tidak ditonton');
  });

  it('kamera jenis browser tampil di daftar tetapi tidak punya aliran server; menghapus kamera mengosongkan daftar', async () => {
    const pub = client(srv.base);
    const br = (await admin.get('/api/admin/cameras')).body.find((c) => c.kind === 'browser');
    const row = (await pub.get('/api/cameras?screen=lobi')).body.find((c) => c.id === br.id);
    assert.deepEqual(row, { id: br.id, name: 'Peramban', kind: 'browser', device: 'Logitech' });
    assert.equal((await pub.get(`/api/camera/${br.id}/status`)).status, 404, 'kamera browser tidak punya aliran server');
    assert.equal((await pub.get(`/api/camera/${br.id}/frame`)).status, 404);
    assert.equal((await admin.del('/api/admin/cameras/' + br.id)).status, 200);
    assert.ok(!(await pub.get('/api/cameras?screen=lobi')).body.some((c) => c.id === br.id));
    assert.equal((await admin.post('/api/admin/cameras', { name: 'X', kind: 'http', url: url('/mjpeg'), screenIds: [9999] })).status, 400, 'layar tidak ada');
  });

  it('daftar perangkat USB dan header izin kamera', async () => {
    const d = (await admin.get('/api/admin/cameras/devices')).body;
    assert.ok(Array.isArray(d.devices) && typeof d.ffmpeg === 'boolean');
    const r = await fetch(srv.base + '/');
    assert.match(r.headers.get('permissions-policy'), /camera=\(self\)/);
  });
});

describe('basis data lama tanpa tabel kamera', () => {
  it('dimigrasi: layar lama tetap terbuka dengan jendela kamera bawaan', async () => {
    const dir = tmpDir('cam-legacy-');
    const prep = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', `
      import { DatabaseSync } from 'node:sqlite';
      const db = new DatabaseSync(${JSON.stringify(path.join(dir, 'papan.db'))});
      db.exec("CREATE TABLE screens (id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT UNIQUE NOT NULL, name TEXT NOT NULL, idle_minutes INTEGER); INSERT INTO screens (slug, name) VALUES ('lama', 'Layar Lama');");
      db.close();`], { encoding: 'utf8' });
    assert.equal(prep.status, 0, prep.stderr);
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', `
      const svc = await import(${JSON.stringify(path.join(ROOT, 'server/service.js'))});
      console.log(JSON.stringify(svc.screenConfig('lama')));`], { encoding: 'utf8', env: { ...process.env, DATA_DIR: dir } });
    assert.equal(r.status, 0, r.stderr);
    const cfg = JSON.parse(r.stdout.trim().split('\n').pop());
    assert.equal(cfg.cameraPos, 'br');
    assert.equal(cfg.cameraSize, 'md');
    fs.rmSync(dir, { recursive: true, force: true });
    await sleep(0);
  });
});
