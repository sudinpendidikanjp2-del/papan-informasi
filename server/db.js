import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

// Direktori data yang tidak bisa ditulis (bind mount milik root, volume platform) paling sering di Docker.
// Beri pesan yang bisa ditindaklanjuti alih-alih tumpukan galat SQLite.
function failData(reason) {
  let owner = '?';
  try { const st = fs.statSync(DATA_DIR); owner = `uid ${st.uid} gid ${st.gid} mode ${(st.mode & 0o777).toString(8)}`; } catch { /* abaikan */ }
  const me = typeof process.getuid === 'function' ? `uid ${process.getuid()} gid ${process.getgid()}` : 'uid tidak diketahui';
  console.error(`Tidak dapat memakai direktori data ${DATA_DIR}: ${reason}.\n`
    + `  Proses berjalan sebagai ${me}; direktori dimiliki ${owner}.\n`
    + '  Perbaiki: beri pemilik direktori itu ke pengguna yang menjalankan server '
    + '(mis. "chown -R 1000:1000 <folder>" pada host), atau jalankan container sebagai root agar entrypoint '
    + 'memperbaikinya otomatis (jangan pakai --user bila tidak perlu).');
  process.exit(1);
}
const DB_FILE = path.join(DATA_DIR, 'papan.db');
try { fs.accessSync(DATA_DIR, fs.constants.W_OK); } catch { failData('tidak dapat ditulis'); }
if (fs.existsSync(DB_FILE)) { try { fs.accessSync(DB_FILE, fs.constants.R_OK | fs.constants.W_OK); } catch { failData('papan.db tidak dapat dibaca/ditulis'); } }
export const db = new DatabaseSync(DB_FILE);

db.exec(`
PRAGMA busy_timeout = 5000;
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS contents (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  type        TEXT    NOT NULL CHECK (type IN ('text','image','video','pdf','youtube')),
  title       TEXT    NOT NULL DEFAULT '',
  body        TEXT    NOT NULL DEFAULT '',
  file        TEXT    NOT NULL DEFAULT '',
  url         TEXT    NOT NULL DEFAULT '',
  duration    INTEGER NOT NULL DEFAULT 15,
  sort        INTEGER NOT NULL DEFAULT 0,
  active      INTEGER NOT NULL DEFAULT 1,
  screensaver INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS categories (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  name   TEXT    NOT NULL,
  prefix TEXT    NOT NULL UNIQUE,
  sort   INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS counters (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT    NOT NULL,
  category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
  active      INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS tickets (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  counter_id  INTEGER REFERENCES counters(id) ON DELETE SET NULL,
  number      INTEGER NOT NULL,
  day         TEXT    NOT NULL,
  status      TEXT    NOT NULL DEFAULT 'waiting'
              CHECK (status IN ('waiting','called','serving','done','skipped')),
  served_by   INTEGER REFERENCES counters(id) ON DELETE SET NULL,
  priority    INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  called_at   INTEGER,
  done_at     INTEGER,
  UNIQUE (category_id, day, number)
);
CREATE INDEX IF NOT EXISTS idx_tickets_queue ON tickets (day, status, category_id);

-- Layar: tiap layar bisa punya playlist dan filter kategori sendiri.
CREATE TABLE IF NOT EXISTS screens (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  slug         TEXT    NOT NULL UNIQUE,
  name         TEXT    NOT NULL,
  idle_minutes INTEGER
);
-- Tanpa baris = semua kategori.
CREATE TABLE IF NOT EXISTS screen_categories (
  screen_id   INTEGER NOT NULL REFERENCES screens(id)    ON DELETE CASCADE,
  category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  PRIMARY KEY (screen_id, category_id)
);
-- Tanpa baris = konten bersama (tampil di semua layar).
CREATE TABLE IF NOT EXISTS content_screens (
  content_id INTEGER NOT NULL REFERENCES contents(id) ON DELETE CASCADE,
  screen_id  INTEGER NOT NULL REFERENCES screens(id)  ON DELETE CASCADE,
  PRIMARY KEY (content_id, screen_id)
);

-- Rahasia server (mis. kunci VAPID). Tabel terpisah dari settings agar tidak ikut terkirim
-- lewat /api/settings yang publik.
CREATE TABLE IF NOT EXISTS secrets (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Langganan notifikasi push milik pengunjung, terikat pada satu tiket.
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id     INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  endpoint      TEXT    NOT NULL UNIQUE,
  p256dh        TEXT    NOT NULL,
  auth          TEXT    NOT NULL,
  created_at    INTEGER NOT NULL,
  notified_near INTEGER NOT NULL DEFAULT 0
);

-- Pembatas percobaan login (bertahan saat server dimulai ulang).
CREATE TABLE IF NOT EXISTS login_attempts (
  key        TEXT PRIMARY KEY,
  count      INTEGER NOT NULL DEFAULT 0,
  until      INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

-- Pegawai dan sesi login.
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  name          TEXT    NOT NULL,
  password_hash TEXT    NOT NULL,
  role          TEXT    NOT NULL DEFAULT 'staff' CHECK (role IN ('admin','staff')),
  active        INTEGER NOT NULL DEFAULT 1
);
-- Meja yang boleh dipakai pegawai.
CREATE TABLE IF NOT EXISTS user_counters (
  user_id    INTEGER NOT NULL REFERENCES users(id)    ON DELETE CASCADE,
  counter_id INTEGER NOT NULL REFERENCES counters(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, counter_id)
);
CREATE TABLE IF NOT EXISTS sessions (
  id_hash    TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  counter_id INTEGER REFERENCES counters(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
`);

// Migrasi dari iterasi 1: catat pegawai yang melayani tiap antrian.
// Basis data lama: tabel contents belum mengenal tipe 'youtube' dan kolom url. SQLite tidak bisa mengubah CHECK,
// jadi tabel dibangun ulang (data utuh) di dalam transaksi dengan foreign_keys dimatikan sementara.
{
  const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'contents'").get().sql;
  if (!sql.includes("'youtube'")) {
    db.exec('PRAGMA foreign_keys = OFF');
    db.exec('BEGIN');
    try {
      db.exec(`CREATE TABLE contents_new (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        type        TEXT    NOT NULL CHECK (type IN ('text','image','video','pdf','youtube')),
        title       TEXT    NOT NULL DEFAULT '',
        body        TEXT    NOT NULL DEFAULT '',
        file        TEXT    NOT NULL DEFAULT '',
        url         TEXT    NOT NULL DEFAULT '',
        duration    INTEGER NOT NULL DEFAULT 15,
        sort        INTEGER NOT NULL DEFAULT 0,
        active      INTEGER NOT NULL DEFAULT 1,
        screensaver INTEGER NOT NULL DEFAULT 0
      )`);
      db.exec(`INSERT INTO contents_new (id, type, title, body, file, duration, sort, active, screensaver)
               SELECT id, type, title, body, file, duration, sort, active, screensaver FROM contents`);
      db.exec('DROP TABLE contents');
      db.exec('ALTER TABLE contents_new RENAME TO contents');
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    } finally {
      db.exec('PRAGMA foreign_keys = ON');
    }
  }
}

// Panggil = melayani: status 'called' (alur dua langkah lama) digabung ke 'serving'. Aman diulang.
db.exec("UPDATE tickets SET status = 'serving' WHERE status = 'called'");

// Mode layar: show_queue = 0 berarti layar hanya papan informasi (tanpa antrian) yang interaktif;
// resume_seconds = jeda tanpa gerakan sebelum tayangan dilanjutkan (kosong = bawaan 20 detik).
{
  const screenCols = db.prepare('PRAGMA table_info(screens)').all().map((c) => c.name);
  if (!screenCols.includes('show_queue')) db.exec('ALTER TABLE screens ADD COLUMN show_queue INTEGER NOT NULL DEFAULT 1');
  if (!screenCols.includes('resume_seconds')) db.exec('ALTER TABLE screens ADD COLUMN resume_seconds INTEGER');
  // Suara video: video konten/YouTube dan video screensaver. Bawaan mati (browser menahan audio tanpa interaksi/flag autoplay).
  if (!screenCols.includes('video_sound')) db.exec('ALTER TABLE screens ADD COLUMN video_sound INTEGER NOT NULL DEFAULT 0');
  if (!screenCols.includes('saver_sound')) db.exec('ALTER TABLE screens ADD COLUMN saver_sound INTEGER NOT NULL DEFAULT 0');
}

// Kamera/CCTV: sumber video untuk jendela kamera di papan. kind: http (MJPEG atau snapshot JPEG), rtsp (diubah ffmpeg),
// usb (perangkat V4L2 di server, ffmpeg), browser (kamera USB pada perangkat yang membuka papan, lewat getUserMedia).
// URL berkredensial disimpan di server dan disamarkan ke admin; browser layar tidak pernah menerimanya.
db.exec(`
CREATE TABLE IF NOT EXISTS cameras (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  name   TEXT NOT NULL,
  kind   TEXT NOT NULL CHECK (kind IN ('http','rtsp','usb','browser')),
  url    TEXT,
  device TEXT,
  fps    INTEGER NOT NULL DEFAULT 5,
  active INTEGER NOT NULL DEFAULT 1
);
`);
{
  const cols = db.prepare('PRAGMA table_info(screens)').all().map((c) => c.name);
  if (!cols.includes('camera_id')) db.exec('ALTER TABLE screens ADD COLUMN camera_id INTEGER REFERENCES cameras(id) ON DELETE SET NULL');
  if (!cols.includes('camera_pos')) db.exec("ALTER TABLE screens ADD COLUMN camera_pos TEXT NOT NULL DEFAULT 'br'");
  if (!cols.includes('camera_size')) db.exec("ALTER TABLE screens ADD COLUMN camera_size TEXT NOT NULL DEFAULT 'md'");
}
// Visibilitas kamera mengikuti konten: aktif/nonaktif dan daftar layar. Tanpa baris = tampil di semua layar.
db.exec(`
CREATE TABLE IF NOT EXISTS camera_screens (
  camera_id INTEGER NOT NULL REFERENCES cameras(id) ON DELETE CASCADE,
  screen_id INTEGER NOT NULL REFERENCES screens(id) ON DELETE CASCADE,
  PRIMARY KEY (camera_id, screen_id)
);
`);
// Satu kamera per layar (screens.camera_id, versi sebelumnya) menjadi baris camera_screens.
if (db.prepare('SELECT 1 FROM screens WHERE camera_id IS NOT NULL').get()) {
  db.exec('INSERT OR IGNORE INTO camera_screens (camera_id, screen_id) SELECT camera_id, id FROM screens WHERE camera_id IS NOT NULL');
  db.exec('UPDATE screens SET camera_id = NULL');
}

// Riwayat nomor yang dilewati per meja (sebuah nomor dapat dilewati lebih dari sekali, lalu dipanggil kembali).
db.exec(`
CREATE TABLE IF NOT EXISTS ticket_skips (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id  INTEGER NOT NULL REFERENCES tickets(id)  ON DELETE CASCADE,
  counter_id INTEGER NOT NULL REFERENCES counters(id) ON DELETE CASCADE,
  at         INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_skips_counter ON ticket_skips (counter_id, ticket_id);
`);

const ticketCols = db.prepare('PRAGMA table_info(tickets)').all().map((c) => c.name);
if (!ticketCols.includes('served_user_id')) {
  db.exec('ALTER TABLE tickets ADD COLUMN served_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL');
}
// Iterasi 3: meja asal saat antrian dipindahkan.
if (!ticketCols.includes('transferred_from')) {
  db.exec('ALTER TABLE tickets ADD COLUMN transferred_from INTEGER REFERENCES counters(id) ON DELETE SET NULL');
}

// Iterasi 4: token acak per tiket untuk halaman pantau di ponsel pengunjung.
if (!ticketCols.includes('token')) {
  db.exec('ALTER TABLE tickets ADD COLUMN token TEXT');
}
// Iterasi 5: nomor sebelumnya saat antrian dipindahkan ke kategori lain.
if (!ticketCols.includes('prev_label')) {
  db.exec('ALTER TABLE tickets ADD COLUMN prev_label TEXT');
}
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_tickets_token ON tickets (token) WHERE token IS NOT NULL');

// Transaksi sederhana (DatabaseSync tidak punya helper transaction).
export function tx(fn) {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

const DEFAULT_SETTINGS = {
  org_name: 'Nama Instansi',
  org_logo: '',
  idle_minutes: '3',
  timezone: 'Asia/Jakarta',
  sound_enabled: '1',
  tts_enabled: '1',
  // Kiosk publik bisa disalahgunakan, jadi tombol prioritas mati secara bawaan.
  priority_enabled: '0',
  // Notifikasi pengunjung: alamat dasar untuk QR (kosong = ikut alamat yang dipakai kiosk),
  // batas "hampir giliran", dan saklar notifikasi push.
  public_base_url: '',
  notify_ahead: '3',
  push_enabled: '1',
};

// Untuk /healthz: apakah database masih bisa dibaca.
export function dbOk() {
  try {
    db.prepare('SELECT 1').get();
    return true;
  } catch {
    return false;
  }
}

export function getSecret(key) {
  const r = db.prepare('SELECT value FROM secrets WHERE key = ?').get(key);
  return r ? r.value : null;
}

export function setSecret(key, value) {
  db.prepare('INSERT INTO secrets (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}

const insSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) insSetting.run(k, v);

// Data contoh hanya ditulis saat database masih kosong.
if (db.prepare('SELECT COUNT(*) AS n FROM categories').get().n === 0) {
  const cat = db.prepare('INSERT INTO categories (name, prefix, sort) VALUES (?, ?, ?)');
  cat.run('Pelayanan Umum', 'A', 1);
  cat.run('Administrasi', 'B', 2);
  const ctr = db.prepare('INSERT INTO counters (name, category_id) VALUES (?, ?)');
  ctr.run('Meja 1', 1);
  ctr.run('Meja 2', 1);
  ctr.run('Meja 3', 2);
  db.prepare(
    'INSERT INTO contents (type, title, body, duration, sort) VALUES (?, ?, ?, ?, ?)'
  ).run('text', 'Selamat datang', 'Silakan ambil nomor antrian melalui kiosk. Terima kasih atas kesabaran Anda.', 15, 1);
}

export function getSettings() {
  const out = {};
  for (const r of db.prepare('SELECT key, value FROM settings').all()) out[r.key] = r.value;
  return out;
}

export function setSetting(key, value) {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, String(value));
}
