// Mengirim byte ESC/POS dari browser ke printer thermal USB lewat WebUSB atau Web Serial.
// Butuh Chrome/Edge (Chromium), HTTPS atau localhost, dan izin sekali lewat ketukan ("Hubungkan printer").
// Setelah diizinkan, perangkat diingat browser dan tersambung otomatis pada kunjungan berikutnya.
const CHUNK = 4096;

export const supports = (kind) => (kind === 'webusb' ? !!navigator.usb : kind === 'webserial' ? !!navigator.serial : false);

export function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

const state = { usb: null, serial: null };

// Harus dipanggil dari ketukan/klik pengguna.
export async function pair(kind) {
  if (!supports(kind)) throw new Error(kind === 'webusb' ? 'Browser ini tidak mendukung WebUSB (pakai Chrome atau Edge lewat HTTPS/localhost).' : 'Browser ini tidak mendukung Web Serial (pakai Chrome atau Edge lewat HTTPS/localhost).');
  try {
    if (kind === 'webusb') state.usb = await navigator.usb.requestDevice({ filters: [] });
    else state.serial = await navigator.serial.requestPort();
  } catch (e) {
    if (e && e.name === 'NotFoundError') throw new Error('Tidak ada printer yang dipilih.');
    throw new Error(explain(e, kind));
  }
  return true;
}

export async function paired(kind) {
  if (!supports(kind)) return false;
  try {
    if (kind === 'webusb') { if (!state.usb) state.usb = (await navigator.usb.getDevices())[0] || null; return !!state.usb; }
    if (!state.serial) state.serial = (await navigator.serial.getPorts())[0] || null;
    return !!state.serial;
  } catch { return false; }
}

async function sendUsb(bytes) {
  const dev = state.usb;
  if (!dev.opened) await dev.open();
  if (!dev.configuration) await dev.selectConfiguration(1);
  // Antarmuka printer (kelas 7) bila ada, kalau tidak antarmuka pertama yang punya endpoint bulk OUT.
  let pick = null;
  for (const itf of dev.configuration.interfaces) {
    for (const alt of itf.alternates) {
      const ep = alt.endpoints.find((e) => e.direction === 'out' && e.type === 'bulk');
      if (ep && (!pick || alt.interfaceClass === 7)) pick = { itf, alt, ep };
    }
  }
  if (!pick) throw new Error('Perangkat ini tidak punya endpoint cetak (bukan printer?)');
  if (!pick.itf.claimed) await dev.claimInterface(pick.itf.interfaceNumber);
  if (pick.alt.alternateSetting) await dev.selectAlternateInterface(pick.itf.interfaceNumber, pick.alt.alternateSetting);
  for (let i = 0; i < bytes.length; i += CHUNK) await dev.transferOut(pick.ep.endpointNumber, bytes.subarray(i, i + CHUNK));
}

async function sendSerial(bytes, baud) {
  const port = state.serial;
  if (!port.writable) await port.open({ baudRate: baud || 9600 });
  const w = port.writable.getWriter();
  try { await w.write(bytes); } finally { w.releaseLock(); }
}

async function once(kind, bytes, baud) {
  if (!(await paired(kind))) throw new Error('Printer belum dihubungkan. Ketuk "Hubungkan printer".');
  if (kind === 'webusb') await sendUsb(bytes); else await sendSerial(bytes, baud);
}

// Galat WebUSB/Web Serial dari browser sering kurang jelas ("Access denied"); terjemahkan ke penyebab dan langkah perbaikan.
export function explain(e, kind) {
  const n = (e && e.name) || '';
  const m = String((e && e.message) || '');
  if (kind === 'webusb' && (n === 'SecurityError' || n === 'NetworkError' || /access denied|unable to claim|claim/i.test(m))) {
    return 'Akses ke printer USB ditolak oleh sistem operasi (' + m + '). Penyebab umum: (1) Windows: printer dipegang driver cetak bawaan; pasang driver WinUSB untuk printer itu dengan Zadig. (2) Linux: tanpa izin ke perangkat; tambahkan aturan udev untuk printer, atau driver usblp memegangnya (lepas dengan "sudo modprobe -r usblp"). (3) Ada program/tab lain yang sedang memakai printer. Alternatif tanpa pengaturan ini: sambungkan printer lewat jaringan, atau pakai jenis "USB/serial di server".';
  }
  if (kind === 'webserial' && (n === 'SecurityError' || n === 'NetworkError' || /access denied|failed to open/i.test(m))) {
    return 'Port serial tidak dapat dibuka (' + m + '). Pastikan tidak dipakai program lain, kabel terpasang, dan (Linux) pengguna browser ada di grup dialout.';
  }
  if (n === 'NotAllowedError') return 'Izin perangkat ditolak atau pemilihan dibatalkan. Ketuk "Hubungkan printer" lalu pilih printer.';
  return m || 'Gagal mengirim ke printer';
}

export async function send(kind, bytes, baud) {
  try {
    await once(kind, bytes, baud);
  } catch (e) {
    // Sambungan lama bisa basi (printer dicabut/dinyalakan ulang): tutup dan coba sekali lagi.
    try { if (kind === 'webusb' && state.usb && state.usb.opened) await state.usb.close(); if (kind === 'webserial' && state.serial && state.serial.writable) await state.serial.close(); } catch { /* abaikan */ }
    try { await once(kind, bytes, baud); } catch (e2) { throw new Error(explain(e2, kind)); }
  }
}
