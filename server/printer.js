// Printer thermal ESC/POS untuk kiosk. Tiga jalur pengiriman:
//   network    server mengirim byte ke printer lewat TCP (port 9100) di jaringan
//   usb        server menulis ke perangkat di mesin server (/dev/usb/lpN, /dev/ttyUSBN, /dev/ttyACMN, ...)
//   webusb / webserial   byte dikembalikan ke browser kiosk, yang mengirimnya lewat WebUSB/Web Serial
// Template nomor antrian disimpan sebagai daftar blok (lihat escpos.js) dan berlaku untuk semua printer.
import fs from 'node:fs';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { db, tx, getSettings, setSetting } from './db.js';
import { HttpError, bus } from './service.js';
import { DEFAULT_TEMPLATE, normalizeTemplate, renderTicket } from './escpos.js';
import { trackUrl } from './notify.js';

export const KINDS = ['network', 'usb', 'webusb', 'webserial'];
const SEND_TIMEOUT_MS = 5000;
const DEVICE_RE = /^\/dev\/(usb\/lp\d{1,2}|ttyUSB\d{1,2}|ttyACM\d{1,2}|ttyS\d{1,2}|rfcomm\d{1,2})$/;
const HOST_RE = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
const BAUDS = [9600, 19200, 38400, 57600, 115200];

db.exec(`
CREATE TABLE IF NOT EXISTS printers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('network','usb','webusb','webserial')),
  host TEXT NOT NULL DEFAULT '',
  port INTEGER NOT NULL DEFAULT 9100,
  device TEXT NOT NULL DEFAULT '',
  baud INTEGER NOT NULL DEFAULT 9600,
  width INTEGER NOT NULL DEFAULT 58,
  cut INTEGER NOT NULL DEFAULT 1,
  active INTEGER NOT NULL DEFAULT 1,
  is_default INTEGER NOT NULL DEFAULT 0
);
`);

const row = (id) => db.prepare('SELECT * FROM printers WHERE id = ?').get(id);

const present = (p) => ({
  id: p.id, name: p.name, kind: p.kind, host: p.host, port: p.port, device: p.device, baud: p.baud,
  width: p.width, cut: !!p.cut, active: !!p.active, isDefault: !!p.is_default,
});

export function normalizeInput(b) {
  const name = String(b.name || '').trim().slice(0, 80);
  if (!name) throw new HttpError(400, 'Nama printer wajib diisi');
  const kind = String(b.kind || '');
  if (!KINDS.includes(kind)) throw new HttpError(400, 'Jenis koneksi tidak dikenal');
  let host = '';
  let port = 9100;
  let device = '';
  if (kind === 'network') {
    host = String(b.host || '').trim();
    if (!HOST_RE.test(host)) throw new HttpError(400, 'Alamat printer tidak valid (IP atau nama host)');
    port = parseInt(b.port, 10) || 9100;
    if (port < 1 || port > 65535) throw new HttpError(400, 'Port tidak valid');
  }
  if (kind === 'usb') {
    device = String(b.device || '').trim();
    if (!DEVICE_RE.test(device)) throw new HttpError(400, 'Perangkat harus berupa /dev/usb/lp0, /dev/ttyUSB0, /dev/ttyACM0, /dev/ttyS0, atau /dev/rfcomm0');
  }
  const baud = BAUDS.includes(parseInt(b.baud, 10)) ? parseInt(b.baud, 10) : 9600;
  const width = parseInt(b.width, 10) === 80 ? 80 : 58;
  return { name, kind, host, port, device, baud, width, cut: b.cut === false || b.cut === 0 ? 0 : 1, active: b.active === false || b.active === 0 ? 0 : 1, isDefault: b.isDefault ? 1 : 0 };
}

export function list() {
  return db.prepare('SELECT * FROM printers ORDER BY name COLLATE NOCASE, id').all().map(present);
}

export function exists(id) { return !!row(id); }

export function save(id, b) {
  if (id && !row(id)) throw new HttpError(404, 'Printer tidak ditemukan');
  const v = normalizeInput(b);
  let rid = id;
  tx(() => {
    if (id) {
      db.prepare('UPDATE printers SET name=?, kind=?, host=?, port=?, device=?, baud=?, width=?, cut=?, active=?, is_default=? WHERE id=?')
        .run(v.name, v.kind, v.host, v.port, v.device, v.baud, v.width, v.cut, v.active, v.isDefault, id);
    } else {
      rid = Number(db.prepare('INSERT INTO printers (name, kind, host, port, device, baud, width, cut, active, is_default) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(v.name, v.kind, v.host, v.port, v.device, v.baud, v.width, v.cut, v.active, v.isDefault).lastInsertRowid);
    }
    if (v.isDefault) db.prepare('UPDATE printers SET is_default = 0 WHERE id <> ?').run(rid);
  });
  bus.emit('settings');
  return { ok: true, id: rid };
}

export function remove(id) {
  db.prepare('DELETE FROM printers WHERE id = ?').run(id);
  bus.emit('settings');
  return { ok: true };
}

// Untuk kiosk (publik): hanya printer aktif, tanpa alamat atau perangkat.
export function publicInfo() {
  const printers = db.prepare('SELECT * FROM printers WHERE active = 1 ORDER BY is_default DESC, id').all();
  const def = printers.find((p) => p.is_default) || printers[0] || null;
  return { defaultId: def ? def.id : null, printers: printers.map((p) => ({ id: p.id, name: p.name, kind: p.kind, baud: p.baud })) };
}

export function devices() {
  const out = [];
  for (const dir of ['/dev/usb', '/dev']) {
    try {
      for (const n of fs.readdirSync(dir)) {
        const full = dir + '/' + n;
        if (DEVICE_RE.test(full)) out.push(full);
      }
    } catch { /* direktori tidak ada */ }
  }
  return out.sort();
}

// ---------- Template ----------

export function getTemplate() {
  try {
    const raw = getSettings().print_template;
    if (raw) return normalizeTemplate(JSON.parse(raw));
  } catch { /* simpanan rusak: pakai bawaan */ }
  return DEFAULT_TEMPLATE;
}

export function saveTemplate(t) {
  let norm;
  try { norm = normalizeTemplate(t); } catch (e) { throw new HttpError(400, e.message); }
  setSetting('print_template', JSON.stringify(norm));
  return { ok: true, template: norm };
}

export function resetTemplate() {
  db.prepare("DELETE FROM settings WHERE key = 'print_template'").run();
  return { ok: true, template: DEFAULT_TEMPLATE };
}

// ---------- Isi tiket ----------

export function varsFor(info, base) {
  const s = getSettings();
  const tz = s.timezone || 'Asia/Jakarta';
  const when = new Date(info.createdAt || Date.now());
  const date = new Intl.DateTimeFormat('id-ID', { timeZone: tz, day: '2-digit', month: '2-digit', year: 'numeric' }).format(when);
  const time = new Intl.DateTimeFormat('id-ID', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false }).format(when).replace('.', ':');
  return {
    org: s.org_name || '',
    category: info.categoryName || '',
    number: info.label || '',
    date, time,
    ahead: info.ahead ?? 0,
    eta: info.etaMinutes ? info.etaMinutes + ' menit' : '',
    priority: info.priority ? 'PRIORITAS' : '',
    url: info.token ? trackUrl(info.token, base) : '',
  };
}

export function sample() {
  return { label: 'A-001', categoryName: 'Pelayanan Umum', priority: false, ahead: 3, etaMinutes: 9, token: 'a'.repeat(24), createdAt: Date.now() };
}

export function build(printer, info, base) {
  return renderTicket(getTemplate(), varsFor(info, base), { width: printer.width, cut: !!printer.cut });
}

// ---------- Pengiriman ke printer server ----------

const queues = new Map(); // satu pekerjaan per printer pada satu waktu agar cetakan tidak bercampur

function withTimeout(p, ms, msg, onTimeout) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => { if (onTimeout) onTimeout(); rej(new Error(msg)); }, ms); })]).finally(() => clearTimeout(t));
}

function sendNetwork(p, buf) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: p.host, port: p.port });
    let done = false;
    const fin = (err) => { if (done) return; done = true; sock.destroy(); err ? reject(err) : resolve(); };
    sock.setTimeout(SEND_TIMEOUT_MS, () => fin(new Error('Printer tidak menjawab (timeout)')));
    sock.on('error', (e) => fin(new Error(e.code === 'ECONNREFUSED' ? 'Printer menolak sambungan' : e.code === 'EHOSTUNREACH' || e.code === 'ENETUNREACH' ? 'Printer tidak terjangkau' : e.message)));
    sock.on('connect', () => sock.end(buf, () => setTimeout(() => fin(), 150)));
  });
}

async function sendDevice(p, buf) {
  if (/^\/dev\/(tty|rfcomm)/.test(p.device)) {
    // Atur kecepatan serial dan mode mentah; gagal tidak fatal (printer USB-serial sering sudah benar).
    await new Promise((res) => { const c = spawn('stty', ['-F', p.device, String(p.baud), 'raw', '-echo'], { stdio: 'ignore' }); c.on('error', res); c.on('close', res); });
  }
  let fh;
  try {
    fh = await withTimeout(fs.promises.open(p.device, 'w'), SEND_TIMEOUT_MS, 'Perangkat printer tidak menjawab');
    await withTimeout(fh.writeFile(buf), SEND_TIMEOUT_MS * 2, 'Penulisan ke printer terlalu lama');
  } catch (e) {
    throw new Error(e.code === 'ENOENT' ? 'Perangkat ' + p.device + ' tidak ditemukan' : e.code === 'EACCES' ? 'Tidak ada izin ke ' + p.device + ' (tambahkan pengguna server ke grup lp/dialout)' : e.message);
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

export function sendServer(p, buf) {
  const prev = queues.get(p.id) || Promise.resolve();
  const job = prev.catch(() => {}).then(() => (p.kind === 'network' ? sendNetwork(p, buf) : sendDevice(p, buf)));
  queues.set(p.id, job.catch(() => {}));
  return job;
}

// Mencetak tiket. Printer server: dikirim langsung. Printer browser: byte dikembalikan (base64) untuk dikirim kiosk.
// Kegagalan tidak melempar: nomor antrian tetap sah dan kiosk dapat menawarkan cetak ulang.
export async function printTicket(printerId, info, base) {
  const p = printerId ? row(printerId) : null;
  if (!p || !p.active) return { ok: false, mode: 'none', error: 'Printer tidak tersedia' };
  let buf;
  try { buf = build(p, info, base); } catch (e) { return { ok: false, mode: 'none', error: 'Template tidak dapat dicetak: ' + e.message }; }
  if (p.kind === 'webusb' || p.kind === 'webserial') return { ok: true, mode: 'browser', kind: p.kind, baud: p.baud, data: buf.toString('base64') };
  try {
    await sendServer(p, buf);
    return { ok: true, mode: 'server' };
  } catch (e) {
    return { ok: false, mode: 'server', error: e.message };
  }
}

export async function printTest(printerId, base) {
  const p = row(printerId);
  if (!p) throw new HttpError(404, 'Printer tidak ditemukan');
  return printTicket(printerId, sample(), base).then((r) => (p.active ? r : { ...r, ok: false, error: 'Printer nonaktif' }));
}
