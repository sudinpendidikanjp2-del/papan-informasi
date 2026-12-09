// Integrasi kamera: admin menambah kamera dan menautkannya ke layar; papan menampilkan jendela kamera di sudut yang dipilih
// (aliran MJPEG dari server, kamera browser lewat getUserMedia), kotak di bawah konten pada ponsel, dan pulih saat kamera putus.
const http = require('node:http');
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dev = (name, extra = {}) => { const { defaultBrowserType, ...d } = devices[name]; return { ...d, ...extra }; };

(async () => {
  const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });

  // Frame JPEG sungguhan (bisa didekode browser): tangkapan layar halaman berwarna bergantian.
  const framePage = await (await browser.newContext({ viewport: { width: 320, height: 180 } })).newPage();
  const frames = [];
  for (const color of ['#2f6df0', '#ffc52e', '#1f9d6b']) {
    await framePage.setContent(`<body style="margin:0;background:${color};font:700 40px sans-serif;color:#fff;display:grid;place-items:center">CCTV ${color}</body>`);
    frames.push(await framePage.screenshot({ type: 'jpeg', quality: 70 }));
  }

  // Kamera IP palsu (MJPEG). Dapat dimatikan untuk menguji pemulihan.
  let up = true;
  const conns = new Set();
  const cam = http.createServer((req, res) => {
    if (!up || req.url !== '/video.mjpg') { res.writeHead(503); return res.end(); }
    conns.add(res);
    res.writeHead(200, { 'content-type': 'multipart/x-mixed-replace; boundary=frame' });
    let n = 0;
    const t = setInterval(() => {
      const f = frames[n++ % frames.length];
      res.write('--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ' + f.length + '\r\n\r\n');
      res.write(f);
      res.write('\r\n');
    }, 150);
    res.on('close', () => { clearInterval(t); conns.delete(res); });
  });
  await new Promise((r) => cam.listen(0, '127.0.0.1', r));
  const camUrl = `http://operator:sandi@127.0.0.1:${cam.address().port}/video.mjpg`;

  const api = await request.newContext({ baseURL: B });
  const call = async (m, u, d) => { const r = await api[m](u, d ? { data: d } : undefined); return { s: r.status(), b: await r.json().catch(() => null) }; };
  await call('post', '/api/auth/login', { username: 'admin', password: 'rahasia123' });
  const seed = (await call('get', '/api/admin/content')).b;
  if (seed.length) await call('post', '/api/admin/content/bulk', { ids: seed.map((c) => c.id), action: 'delete' });
  await call('post', '/api/admin/content', { type: 'text', title: 'Selamat datang', body: 'Silakan ambil nomor antrian.', duration: 600 });
  await call('post', '/api/admin/screens', { name: 'Lobi', slug: 'lobi' });
  await call('post', '/api/tickets', { categoryId: 1 });

  // ---------- Admin: tambah kamera, uji, tautkan ke layar ----------
  const ctxA = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const a = await ctxA.newPage(); watch(a, 'admin');
  await a.goto(B + '/admin#cameras');
  await a.waitForSelector('#loginForm:visible');
  await a.fill('#u', 'admin'); await a.fill('#p', 'rahasia123'); await a.click('#loginForm button');
  await a.waitForSelector('#shell:visible');
  await a.waitForSelector('#addCamera');
  ok(await a.isVisible('#page-cameras') && (await a.textContent('#cameraRows')).includes('Belum ada kamera'), 'admin: halaman Kamera tampil dan kosong');
  await a.click('#addCamera');
  await a.waitForSelector('#cameraForm:visible');
  ok(await a.isVisible('#camUrlField') && await a.isHidden('#camDeviceField') && await a.isHidden('#camTestBox'), 'form kamera baru: kolom URL tampil, uji tersembunyi sebelum disimpan');
  await a.selectOption('#camKind', 'usb');
  ok(await a.isHidden('#camUrlField') && await a.isVisible('#camDeviceField'), 'jenis USB: kolom perangkat menggantikan URL');
  await a.selectOption('#camKind', 'rtsp');
  ok((await a.getAttribute('#camUrl', 'placeholder')).startsWith('rtsp://'), 'jenis RTSP: contoh URL rtsp://');
  await a.selectOption('#camKind', 'http');
  await a.fill('#cameraForm [name=name]', 'CCTV Lobi');
  await a.fill('#camUrl', camUrl);
  await a.click('#cameraForm button[type=submit]');
  await a.waitForFunction(() => document.getElementById('cameraRows').textContent.includes('CCTV Lobi'));
  const rowText = await a.textContent('#cameraRows');
  ok(!rowText.includes('sandi') && rowText.includes('operator:***@'), 'tabel kamera menyamarkan password URL');
  await a.locator('#cameraRows [data-edit]').first().click();
  await a.waitForSelector('#camTestBox:visible');
  ok(!(await a.inputValue('#camUrl')).includes('sandi'), 'form ubah tidak memuat password asli');
  await a.click('#camTest');
  await a.waitForFunction(() => /Tersambung/.test(document.getElementById('camTestMsg').textContent), null, { timeout: 15000 });
  await a.waitForFunction(() => { const i = document.getElementById('camPreview'); return !i.classList.contains('hidden') && i.complete && i.naturalWidth > 0; });
  ok(true, 'uji sambungan berhasil dan pratinjau gambar tampil');
  await a.screenshot({ path: SHOTS + '/cam-admin-form.png' });
  await a.click('#cameraForm [data-close]');

  await a.goto(B + '/admin#screens');
  await a.waitForSelector('#screenRows tr');
  await a.locator('#screenRows tr', { hasText: 'Lobi' }).locator('[data-edit]').click();
  await a.waitForSelector('#screenForm:visible');
  ok(await a.isHidden('#screenCamOpts'), 'form layar: opsi posisi/ukuran tersembunyi bila tanpa kamera');
  await a.selectOption('#screenCamera', { label: 'CCTV Lobi' });
  ok(await a.isVisible('#screenCamOpts'), 'memilih kamera menampilkan opsi posisi dan ukuran');
  await a.selectOption('#screenForm [name=cameraPos]', 'tl');
  await a.selectOption('#screenForm [name=cameraSize]', 'lg');
  await a.click('#screenForm button[type=submit]');
  await a.waitForSelector('#screenForm', { state: 'hidden' });
  const cfg = (await call('get', '/api/screen/lobi')).b;
  ok(cfg.camera && cfg.camera.pos === 'tl' && cfg.camera.size === 'lg' && !JSON.stringify(cfg).includes('sandi'), 'konfigurasi layar memuat kamera, posisi, ukuran, tanpa kredensial');
  await a.goto(B + '/admin#cameras');
  await a.waitForSelector('#cameraRows tr');
  ok((await a.textContent('#cameraRows')).includes('Lobi'), 'tabel kamera menunjukkan layar yang memakainya');

  // ---------- Papan desktop ----------
  const ctxD = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const d = await ctxD.newPage(); watch(d, 'papan');
  await d.goto(B + '/layar/lobi?sound=on');
  await d.waitForSelector('#camwin:not(.hidden)');
  await d.waitForFunction(() => { const i = document.querySelector('#camframe img'); return i && i.complete && i.naturalWidth > 0; }, null, { timeout: 15000 });
  const g = await d.evaluate(() => {
    const r = document.getElementById('camwin').getBoundingClientRect();
    const off = document.getElementById('camoff');
    return { l: r.left, t: r.top, w: r.width, h: r.height, fixed: getComputedStyle(document.getElementById('camwin')).position, offHidden: off.classList.contains('hidden'), lbl: document.getElementById('camlbl').textContent, vw: innerWidth };
  });
  ok(g.fixed === 'fixed' && g.l < 60 && g.t > 100 && g.t < 160, `papan: jendela kamera mengambang di kiri atas, di bawah header (${Math.round(g.l)}, ${Math.round(g.t)})`);
  ok(g.w > 480 && Math.abs(g.w / g.h - 16 / 9) < 0.05, `papan: ukuran besar berbentuk 16:9 (${Math.round(g.w)}x${Math.round(g.h)})`);
  ok(g.offHidden && g.lbl === 'CCTV Lobi', 'papan: gambar tampil tanpa pesan kesalahan, label nama kamera');
  const seen = await d.evaluate(async () => {
    const c = document.createElement('canvas'); c.width = 8; c.height = 8;
    const img = document.querySelector('#camframe img'); const out = new Set();
    for (let i = 0; i < 12; i++) { await new Promise((r) => setTimeout(r, 120)); const x = c.getContext('2d'); x.drawImage(img, 0, 0, 8, 8); out.add([...x.getImageData(4, 4, 1, 1).data].join(',')); }
    return out.size;
  });
  ok(seen >= 2, `papan: gambar bergerak (frame berganti, ${seen} warna berbeda terbaca)`);
  const camPort = String(cam.address().port);
  ok(await d.evaluate(() => !document.documentElement.outerHTML.includes('sandi')) && !(await d.evaluate(() => performance.getEntriesByType('resource').map((e) => e.name).join(' '))).includes(':' + camPort), 'papan: tidak ada URL/kredensial kamera di halaman maupun permintaan jaringan');
  await d.screenshot({ path: SHOTS + '/cam-board-desktop.png' });

  // Ubah posisi dan ukuran lewat admin: papan menyesuaikan tanpa muat ulang
  const sid = (await call('get', '/api/admin/screens')).b.find((s) => s.slug === 'lobi').id;
  await call('put', '/api/admin/screens/' + sid, { name: 'Lobi', slug: 'lobi', cameraId: cfg.camera.id, cameraPos: 'br', cameraSize: 'sm' });
  await d.waitForFunction(() => document.getElementById('camwin').dataset.pos === 'br' && document.getElementById('camwin').dataset.size === 'sm', null, { timeout: 8000 });
  const g2 = await d.evaluate(() => { const r = document.getElementById('camwin').getBoundingClientRect(); return { r: innerWidth - r.right, b: innerHeight - r.bottom, w: r.width }; });
  ok(g2.r < 60 && g2.b < 60 && g2.w < g.w, `papan menyesuaikan konfigurasi baru langsung: kanan bawah dan lebih kecil (${Math.round(g2.w)} px)`);

  // Kamera putus: papan menampilkan pesan, lalu pulih sendiri
  up = false; for (const r of conns) r.destroy();
  await d.waitForFunction(() => !document.getElementById('camoff').classList.contains('hidden'), null, { timeout: 20000 });
  ok(true, 'kamera putus: papan menampilkan pesan "mencoba lagi"');
  await d.screenshot({ path: SHOTS + '/cam-board-offline.png' });
  up = true;
  await d.waitForFunction(() => document.getElementById('camoff').classList.contains('hidden'), null, { timeout: 40000 });
  ok(true, 'kamera tersambung kembali: pesan hilang dan gambar kembali tampil');

  // ---------- Ponsel: kotak di bawah konten ----------
  const ctxM = await browser.newContext(dev('iPhone 13'));
  const m = await ctxM.newPage(); watch(m, 'ponsel');
  await m.goto(B + '/layar/lobi?sound=on');
  await m.waitForSelector('#camwin:not(.hidden)');
  await m.waitForFunction(() => { const i = document.querySelector('#camframe img'); return i && i.complete && i.naturalWidth > 0; }, null, { timeout: 15000 });
  const mg = await m.evaluate(() => { const c = document.getElementById('camwin').getBoundingClientRect(); const s = document.getElementById('slide').getBoundingClientRect(); const ig = document.getElementById('infoGrid').getBoundingClientRect(); return { pos: getComputedStyle(document.getElementById('camwin')).position, top: c.top, slideBottom: s.bottom, igTop: ig.top, w: c.width, vw: innerWidth, h: c.height }; });
  ok(mg.pos === 'relative' && mg.top >= mg.slideBottom - 1 && mg.igTop >= mg.top + mg.h - 1, 'ponsel: kamera menjadi kotak di bawah konten dan di atas daftar informasi');
  ok(mg.w >= mg.vw - 40 && mg.w <= mg.vw, `ponsel: kotak kamera selebar konten (${Math.round(mg.w)} dari ${mg.vw})`);
  ok(await m.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'ponsel: tanpa gulir horizontal');
  await m.evaluate(() => document.getElementById('camwin').scrollIntoView({ block: 'center' }));
  await m.waitForTimeout(300);
  await m.screenshot({ path: SHOTS + '/cam-board-mobile.png' });
  await ctxM.close();

  // ---------- Kamera USB di perangkat layar (browser) ----------
  const bid = (await call('post', '/api/admin/cameras', { name: 'Kamera meja', kind: 'browser' })).b.id;
  await call('put', '/api/admin/screens/' + sid, { name: 'Lobi', slug: 'lobi', cameraId: bid, cameraPos: 'bl', cameraSize: 'md' });
  const ctxB = await browser.newContext({ viewport: { width: 1280, height: 720 }, permissions: ['camera'] });
  const b = await ctxB.newPage(); watch(b, 'kamera-browser');
  await b.goto(B + '/layar/lobi?sound=on');
  await b.waitForSelector('#camframe video', { timeout: 15000 });
  await b.waitForFunction(() => { const v = document.querySelector('#camframe video'); return v && v.videoWidth > 0 && !v.paused; }, null, { timeout: 15000 });
  ok(await b.evaluate(() => document.getElementById('camoff').classList.contains('hidden')), 'kamera browser: video dari getUserMedia diputar di jendela kamera');
  ok(await b.evaluate(() => document.getElementById('camwin').dataset.pos === 'bl' && !document.querySelector('#camframe img')), 'kamera browser: tanpa aliran server, di kiri bawah');
  await b.screenshot({ path: SHOTS + '/cam-board-browser.png' });
  // Izin ditolak: pesan jelas
  const ctxN = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const n = await ctxN.newPage(); watch(n, 'kamera-ditolak');
  await n.addInitScript(() => { navigator.mediaDevices.getUserMedia = () => Promise.reject(Object.assign(new Error('x'), { name: 'NotAllowedError' })); });
  await n.goto(B + '/layar/lobi?sound=on');
  await n.waitForFunction(() => /Izin kamera ditolak/.test(document.getElementById('camoff').textContent), null, { timeout: 10000 });
  ok(true, 'kamera browser: izin ditolak menampilkan pesan yang jelas');

  // Kamera dihapus: jendela hilang
  await call('delete', '/api/admin/cameras/' + bid);
  await b.waitForFunction(() => document.getElementById('camwin').classList.contains('hidden'), null, { timeout: 8000 });
  ok(true, 'kamera dihapus: jendela kamera hilang dari papan tanpa muat ulang');

  await browser.close();
  for (const r of conns) r.destroy();
  cam.close();
  ok(errs.length === 0, 'tanpa error konsol atau pelanggaran CSP' + (errs.length ? ': ' + errs.slice(0, 3).join(' | ') : ''));
  console.log(`\nGagal: ${fails}`);
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error('E2E GAGAL:', e.message); process.exit(1); });
