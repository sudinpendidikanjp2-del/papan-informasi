// Printer thermal: admin menambah printer dan menyusun template; kiosk mencetak nomor antrian (printer jaringan di server,
// printer WebUSB di browser kiosk, galat cetak + cetak ulang).
const net = require('node:net');
const SHOTS = process.env.E2E_SHOTS;
const { chromium, request, devices } = require('playwright');
const B = process.env.E2E_BASE;
const errs = [];
let fails = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const watch = (p, tag) => {
  p.on('pageerror', (e) => errs.push(`[${tag}] pageerror: ${e.message}`));
  p.on('console', (m) => { if (m.type() === 'error' && !/status of (400|401|404|409|403|502|503)|Failed to load resource|ERR_/.test(m.text())) errs.push(`[${tag}] console: ${m.text().slice(0, 160)}`); });
};
const dev = (name, extra = {}) => { const { defaultBrowserType, ...d } = devices[name]; return { ...d, ...extra }; };

(async () => {
  const browser = await chromium.launch();
  // Printer jaringan palsu
  const got = [];
  const srv = net.createServer((s) => { const c = []; s.on('data', (d) => c.push(d)); s.on('end', () => got.push(Buffer.concat(c))); s.on('error', () => {}); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  const api = await request.newContext({ baseURL: B });
  const call = async (m, u, d) => { const r = await api[m](u, d ? { data: d } : undefined); return { s: r.status(), b: await r.json().catch(() => null) }; };
  await call('post', '/api/auth/login', { username: 'admin', password: 'rahasia123' });

  // ---------- Admin ----------
  const ctxA = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const a = await ctxA.newPage(); watch(a, 'admin');
  await a.goto(B + '/admin#printers');
  await a.waitForSelector('#loginForm:visible');
  await a.fill('#u', 'admin'); await a.fill('#p', 'rahasia123'); await a.click('#loginForm button');
  await a.waitForSelector('#shell:visible');
  await a.waitForSelector('#addPrinter');
  ok((await a.textContent('#printerRows')).includes('Belum ada printer'), 'admin: halaman Printer tampil dan kosong');
  ok((await a.locator('#tplBlocks .tpl-b').count()) >= 8, 'admin: template bawaan tampil sebagai daftar blok');
  const prev0 = await a.textContent('#tplPreview');
  ok(prev0.includes('A-001') && prev0.includes('Dinas Pendidikan') && !prev0.includes('PRIORITAS') && (await a.locator('#tplPreview svg').count()) === 1, 'admin: pratinjau struk memuat nomor contoh dan QR, blok {priority} kosong dilewati');
  await a.click('#addPrinter');
  await a.waitForSelector('#printerForm:visible');
  ok(await a.isVisible('#prHostField') && await a.isHidden('#prDeviceField'), 'form printer: jaringan menampilkan alamat dan port');
  await a.selectOption('#prKind', 'usb');
  ok(await a.isVisible('#prDeviceField') && await a.isHidden('#prHostField') && await a.isVisible('#prBaudField'), 'form printer: USB server menampilkan perangkat dan baud');
  await a.selectOption('#prKind', 'network');
  await a.fill('#printerForm [name=name]', 'Printer lobi');
  await a.fill('#printerForm [name=host]', '127.0.0.1');
  await a.fill('#printerForm [name=port]', String(port));
  await a.selectOption('#printerForm [name=width]', '80');
  await a.click('#printerForm button[type=submit]');
  await a.waitForFunction(() => document.getElementById('printerRows').textContent.includes('Printer lobi'));
  const row = await a.textContent('#printerRows');
  ok(row.includes('Default') && row.includes('80 mm') && row.includes('127.0.0.1:' + port), 'tabel: printer pertama otomatis Default');
  await a.locator('#printerRows [data-test]').click();
  await a.waitForFunction((n) => true, 0);
  await new Promise((r) => setTimeout(r, 600));
  ok(got.length === 1 && got[0].includes('A-001'), 'uji cetak: byte ESC/POS diterima printer palsu');

  // Template: ubah teks, tambah blok, pindah, simpan
  await a.locator('#tplBlocks .tpl-b').first().locator('input[data-f=text]').fill('KANTOR {org}');
  await a.selectOption('#tplAdd', 'text');
  const last = a.locator('#tplBlocks .tpl-b').last();
  await last.locator('input[data-f=text]').fill('Terima kasih');
  await last.locator('[data-mv="-1"]').click();
  ok((await a.textContent('#tplPreview')).includes('KANTOR Dinas Pendidikan') && (await a.textContent('#tplPreview')).includes('Terima kasih'), 'template: pratinjau langsung mengikuti perubahan');
  await a.selectOption('#tplWidth', '58');
  await a.screenshot({ path: SHOTS + '/printer-admin.png', fullPage: true });
  await a.click('#tplSave');
  await a.waitForFunction(() => /disimpan/i.test(document.body.textContent));
  const saved = (await call('get', '/api/admin/print/template')).b.template;
  ok(saved[0].text === 'KANTOR {org}' && saved.some((b) => b.text === 'Terima kasih'), 'template tersimpan di server');

  // ---------- Kiosk: printer jaringan ----------
  const ctxK = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const k = await ctxK.newPage(); watch(k, 'kiosk');
  await k.goto(B + '/kiosk');
  await k.waitForSelector('button.cat');
  const n0 = got.length;
  await k.locator('button.cat').first().click();
  await k.waitForSelector('#overlay:not(.hidden)');
  const label = (await k.textContent('#sNum')).trim();
  await k.waitForFunction(() => /dicetak/.test(document.getElementById('printMsg').textContent));
  await new Promise((r) => setTimeout(r, 400));
  ok(got.length === n0 + 1 && got.at(-1).includes(label) && got.at(-1).includes('KANTOR'), `kiosk: menekan tombol layanan mencetak nomor ${label} sesuai template`);
  ok(got.at(-1).includes(Buffer.from([0x1d, 0x76, 0x30, 0x00])), 'kiosk: QR pelacakan ikut tercetak (bitmap)');
  await k.screenshot({ path: SHOTS + '/printer-kiosk-slip.png' });
  await k.click('#overlay .slip', { position: { x: 5, y: 5 } }).catch(() => {});

  // Printer mati: pesan galat dan cetak ulang
  const id = (await call('get', '/api/admin/printers')).b[0].id;
  const live = srv.address().port;
  await call('put', '/api/admin/printers/' + id, { name: 'Printer lobi', kind: 'network', host: '127.0.0.1', port: 1, width: 80, isDefault: true });
  await k.reload();
  await k.waitForSelector('button.cat');
  await k.locator('button.cat').first().click();
  await k.waitForSelector('#printRow.err');
  ok(/Gagal mencetak/.test(await k.textContent('#printMsg')) && await k.isVisible('#reprint') && await k.textContent('#sNum'), 'kiosk: printer mati menampilkan galat, nomor tetap terbit');
  await call('put', '/api/admin/printers/' + id, { name: 'Printer lobi', kind: 'network', host: '127.0.0.1', port: live, width: 80, isDefault: true });
  const n1 = got.length;
  await k.click('#reprint');
  await k.waitForFunction(() => /dicetak/.test(document.getElementById('printMsg').textContent));
  await new Promise((r) => setTimeout(r, 400));
  ok(got.length === n1 + 1 && await k.isHidden('#reprint'), 'kiosk: cetak ulang berhasil setelah printer pulih');
  await ctxK.close();

  // ?printer=off mematikan cetak
  const ctxO = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const o = await ctxO.newPage(); watch(o, 'kiosk-off');
  await o.goto(B + '/kiosk?printer=off');
  await o.waitForSelector('button.cat');
  const n2 = got.length;
  await o.locator('button.cat').first().click();
  await o.waitForSelector('#overlay:not(.hidden)');
  await new Promise((r) => setTimeout(r, 400));
  ok(got.length === n2 && await o.isHidden('#printRow'), 'kiosk: ?printer=off tidak mencetak dan tidak menampilkan status cetak');
  await ctxO.close();

  // ---------- Kiosk: printer WebUSB (browser) ----------
  await call('delete', '/api/admin/printers/' + id);
  await call('post', '/api/admin/printers', { name: 'USB kiosk', kind: 'webusb', isDefault: true });
  const ctxU = await browser.newContext(dev('Pixel 7'));
  const u = await ctxU.newPage(); watch(u, 'kiosk-usb');
  await u.addInitScript(() => {
    window.__usb = { sent: [], paired: false };
    const dev = {
      opened: false, configuration: null,
      async open() { this.opened = true; },
      async selectConfiguration() { this.configuration = this._cfg; },
      async claimInterface() { this._cfg.interfaces[0].claimed = true; },
      async selectAlternateInterface() {},
      async transferOut(ep, data) { window.__usb.sent.push(Array.from(data)); return { status: 'ok', bytesWritten: data.length }; },
      async close() { this.opened = false; },
    };
    dev._cfg = { interfaces: [{ interfaceNumber: 0, claimed: false, alternates: [{ alternateSetting: 0, interfaceClass: 7, endpoints: [{ endpointNumber: 1, direction: 'out', type: 'bulk' }] }] }] };
    Object.defineProperty(navigator, 'usb', { configurable: true, value: {
      getDevices: async () => (window.__usb.paired ? [dev] : []),
      requestDevice: async () => { window.__usb.paired = true; return dev; },
    } });
  });
  await u.goto(B + '/kiosk');
  await u.waitForSelector('button.cat');
  await u.waitForSelector('#pair:not(.hidden)');
  ok(true, 'kiosk WebUSB: tombol "Hubungkan printer" tampil sebelum dipasangkan');
  await u.locator('#pair').tap();
  await u.waitForSelector('#pair', { state: 'hidden' });
  await u.screenshot({ path: SHOTS + '/printer-kiosk-mobile.png' });
  await u.locator('button.cat').first().tap();
  await u.waitForSelector('#overlay:not(.hidden)');
  const lbl = (await u.textContent('#sNum')).trim();
  await u.waitForFunction(() => /dicetak/.test(document.getElementById('printMsg').textContent));
  const sent = await u.evaluate(() => window.__usb.sent.flat());
  const bytes = Buffer.from(sent);
  ok(bytes.length > 300 && bytes[0] === 0x1b && bytes[1] === 0x40 && bytes.includes(lbl) && bytes.includes(Buffer.from([0x1d, 0x76, 0x30])), `kiosk WebUSB: browser mengirim ESC/POS dengan nomor ${lbl} dan QR lewat transferOut`);
  await ctxU.close();

  await browser.close();
  srv.close();
  ok(errs.length === 0, 'tanpa error konsol atau pelanggaran CSP' + (errs.length ? ': ' + errs.slice(0, 3).join(' | ') : ''));
  console.log(`\nGagal: ${fails}`);
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error('E2E GAGAL:', e.message); process.exit(1); });
