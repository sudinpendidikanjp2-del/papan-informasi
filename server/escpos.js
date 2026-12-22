// Encoder ESC/POS untuk printer thermal: template nomor antrian (blok teks, garis, spasi, QR) menjadi byte perintah.
// Murni fungsi (tanpa I/O) supaya mudah diuji. Teks diubah ke ASCII (tanpa tanda diakritik) agar aman di semua
// printer tanpa bergantung pada code page; QR digambar sebagai bitmap raster (didukung hampir semua printer) atau
// memakai perintah QR bawaan printer bila dipilih.
import qrcode from 'qrcode-generator';

export const PAPER = { 58: { dots: 384, cols: 32 }, 80: { dots: 576, cols: 48 } };
export const MAX_BLOCKS = 40;

const ESC = 0x1b;
const GS = 0x1d;
const LF = 0x0a;

export const DEFAULT_TEMPLATE = [
  { type: 'text', text: '{org}', size: 2, bold: true, align: 'center' },
  { type: 'line', char: '-' },
  { type: 'text', text: '{category}', size: 1, bold: false, align: 'center' },
  { type: 'text', text: '{number}', size: 6, bold: true, align: 'center' },
  { type: 'text', text: '{priority}', size: 2, bold: true, align: 'center' },
  { type: 'line', char: '-' },
  { type: 'text', text: '{date}  {time}', size: 1, bold: false, align: 'center' },
  { type: 'text', text: 'Di depan Anda: {ahead}', size: 1, bold: false, align: 'center' },
  { type: 'qr', text: '{url}', size: 6, mode: 'raster', align: 'center' },
  { type: 'text', text: 'Pindai untuk memantau antrian di ponsel', size: 1, bold: false, align: 'center' },
  { type: 'feed', lines: 2 },
];

const ALIGN = { left: 0, center: 1, right: 2 };
const clampInt = (v, lo, hi, d) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d;
};

// Merapikan template dari admin; nilai tak dikenal ditolak atau dikembalikan ke bawaan. Melempar Error bila bentuknya salah.
export function normalizeTemplate(input) {
  if (!Array.isArray(input)) throw new Error('Template harus berupa daftar blok');
  if (input.length > MAX_BLOCKS) throw new Error('Template maksimal ' + MAX_BLOCKS + ' blok');
  return input.map((b, i) => {
    if (!b || typeof b !== 'object') throw new Error('Blok ' + (i + 1) + ' tidak valid');
    const align = ALIGN[b.align] !== undefined ? b.align : 'center';
    if (b.type === 'text') {
      return { type: 'text', text: String(b.text ?? '').slice(0, 200), size: clampInt(b.size, 1, 6, 1), bold: !!b.bold, align };
    }
    if (b.type === 'line') return { type: 'line', char: ['-', '=', '.', '*'].includes(b.char) ? b.char : '-' };
    if (b.type === 'feed') return { type: 'feed', lines: clampInt(b.lines, 1, 10, 1) };
    if (b.type === 'qr') {
      return { type: 'qr', text: String(b.text || '{url}').slice(0, 300), size: clampInt(b.size, 2, 10, 6), mode: b.mode === 'native' ? 'native' : 'raster', align };
    }
    throw new Error('Jenis blok ' + (i + 1) + ' tidak dikenal');
  });
}

// ASCII murni: buang tanda diakritik, ganti sisanya dengan "?". Karakter kontrol dibuang.
export function toAscii(s) {
  return String(s)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[^\x20-\x7e\n]/g, '?');
}

export function fill(template, vars) {
  return String(template).replace(/\{(\w+)\}/g, (m, k) => (vars[k] === undefined || vars[k] === null ? '' : String(vars[k])));
}

// Memecah teks menjadi baris selebar cols karakter (patah di spasi bila mungkin).
export function wrap(text, cols) {
  const out = [];
  for (const raw of String(text).split('\n')) {
    let line = raw;
    if (!line.length) { out.push(''); continue; }
    while (line.length > cols) {
      let cut = line.lastIndexOf(' ', cols);
      if (cut <= 0) cut = cols;
      out.push(line.slice(0, cut).replace(/\s+$/, ''));
      line = line.slice(cut).replace(/^\s+/, '');
    }
    out.push(line);
  }
  return out;
}

export function qrMatrix(text, level = 'M') {
  const q = qrcode(0, level);
  q.addData(text);
  q.make();
  const n = q.getModuleCount();
  return { n, dark: (r, c) => q.isDark(r, c) };
}

// Bitmap raster QR (GS v 0) dalam pita 64 baris agar tidak melebihi buffer printer murah. Zona tenang 2 modul.
export function qrRaster(text, moduleSize, maxDots, align) {
  const m = qrMatrix(text, 'M');
  const quiet = 2;
  const modules = m.n + quiet * 2;
  const scale = Math.max(1, Math.min(moduleSize, Math.floor(maxDots / modules)));
  const px = modules * scale;
  const bytesPerRow = Math.ceil(px / 8);
  const rows = Buffer.alloc(bytesPerRow * px);
  for (let y = 0; y < px; y += 1) {
    const r = Math.floor(y / scale) - quiet;
    for (let x = 0; x < px; x += 1) {
      const c = Math.floor(x / scale) - quiet;
      if (r >= 0 && c >= 0 && r < m.n && c < m.n && m.dark(r, c)) rows[y * bytesPerRow + (x >> 3)] |= 0x80 >> (x & 7);
    }
  }
  const parts = [Buffer.from([ESC, 0x61, ALIGN[align] ?? 1])];
  const band = 64;
  for (let y = 0; y < px; y += band) {
    const h = Math.min(band, px - y);
    parts.push(Buffer.from([GS, 0x76, 0x30, 0x00, bytesPerRow & 0xff, bytesPerRow >> 8, h & 0xff, h >> 8]));
    parts.push(rows.subarray(y * bytesPerRow, (y + h) * bytesPerRow));
  }
  parts.push(Buffer.from([LF]));
  return Buffer.concat(parts);
}

// Perintah QR bawaan printer (GS ( k, model 2). Tidak semua printer murah mendukungnya.
export function qrNative(text, moduleSize, align) {
  const data = Buffer.from(toAscii(text), 'latin1');
  const len = data.length + 3;
  return Buffer.concat([
    Buffer.from([ESC, 0x61, ALIGN[align] ?? 1]),
    Buffer.from([GS, 0x28, 0x6b, 4, 0, 49, 65, 50, 0]),
    Buffer.from([GS, 0x28, 0x6b, 3, 0, 49, 67, Math.max(1, Math.min(16, moduleSize))]),
    Buffer.from([GS, 0x28, 0x6b, 3, 0, 49, 69, 49]),
    Buffer.from([GS, 0x28, 0x6b, len & 0xff, len >> 8, 49, 80, 48]), data,
    Buffer.from([GS, 0x28, 0x6b, 3, 0, 49, 81, 48]),
    Buffer.from([LF]),
  ]);
}

// opts: { width: 58|80, cut: boolean }. vars: nilai untuk {org}, {number}, {category}, {date}, {time}, {ahead}, {eta}, {priority}, {url}.
export function renderTicket(template, vars, opts = {}) {
  const paper = PAPER[opts.width] || PAPER[58];
  const parts = [Buffer.from([ESC, 0x40])]; // inisialisasi
  for (const b of normalizeTemplate(template)) {
    if (b.type === 'text') {
      const text = toAscii(fill(b.text, vars));
      if (!text.trim() && /\{\w+\}/.test(b.text)) continue; // blok berisi variabel yang kosong (mis. {priority}) dilewati
      const cols = Math.max(1, Math.floor(paper.cols / b.size));
      const sz = ((b.size - 1) << 4) | (b.size - 1);
      parts.push(Buffer.from([ESC, 0x61, ALIGN[b.align], ESC, 0x45, b.bold ? 1 : 0, GS, 0x21, sz]));
      for (const line of wrap(text, cols)) parts.push(Buffer.from(line, 'latin1'), Buffer.from([LF]));
      parts.push(Buffer.from([ESC, 0x45, 0, GS, 0x21, 0]));
    } else if (b.type === 'line') {
      parts.push(Buffer.from([ESC, 0x61, 0]), Buffer.from(b.char.repeat(paper.cols), 'latin1'), Buffer.from([LF]));
    } else if (b.type === 'feed') {
      parts.push(Buffer.from([ESC, 0x64, b.lines]));
    } else if (b.type === 'qr') {
      const text = fill(b.text, vars);
      if (!text) continue;
      parts.push(b.mode === 'native' ? qrNative(text, b.size, b.align) : qrRaster(text, b.size, paper.dots, b.align));
    }
  }
  parts.push(Buffer.from([ESC, 0x61, 0]));
  if (opts.cut !== false) parts.push(Buffer.from([ESC, 0x64, 3, GS, 0x56, 66, 3])); // maju lalu potong sebagian
  else parts.push(Buffer.from([ESC, 0x64, 4]));
  return Buffer.concat(parts);
}
