// Integrasi kamera: visibilitas mengikuti layar seperti konten (kosong = semua layar), jendela berupa grid yang dapat digeser,
// layar penuh untuk semua kamera dan untuk satu kamera, kamera browser (getUserMedia), ponsel, dan pemulihan saat kamera putus.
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
    if (!up || !req.url.startsWith('/video.mjpg')) { res.writeHead(503); return res.end(); }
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
  await call('post', '/api/admin/screens', { name: 'Lobi', slug: 'lobi', cameraPos: 'tl', cameraSize: 'lg' });
  await call('post', '/api/admin/screens', { name: 'Ruang B', slug: 'ruang-b' });
  await call('post', '/api/admin/screens', { name: 'Ruang C', slug: 'ruang-c' });
  await call('post', '/api/tickets', { categoryId: 1 });

  // ---------- Admin: tambah kamera lewat form, batasi ke layar ----------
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
  ok((await a.locator('#cameraScreens input').count()) === 3, 'form kamera: daftar layar sebagai kotak centang (visibilitas seperti konten)');
  await a.selectOption('#camKind', 'usb');
  ok(await a.isHidden('#camUrlField') && await a.isVisible('#camDeviceField'), 'jenis USB: kolom perangkat menggantikan URL');
  await a.selectOption('#camKind', 'http');
  await a.fill('#cameraForm [name=name]', 'CCTV Lobi');
  await a.fill('#camUrl', camUrl + '?c=0');
  await a.click('#cameraForm button[type=submit]');
  await a.waitForFunction(() => document.getElementById('cameraRows').textContent.includes('CCTV Lobi'));
  const rowText = await a.textContent('#cameraRows');
  ok(!rowText.includes('sandi') && rowText.includes('operator:***@'), 'tabel kamera menyamarkan password URL');
  ok(rowText.includes('Semua layar'), 'kamera tanpa batasan ditandai "Semua layar"');
  await a.locator('#cameraRows [data-edit]').first().click();
  await a.waitForSelector('#camTestBox:visible');
  ok(!(await a.inputValue('#camUrl')).includes('sandi'), 'form ubah tidak memuat password asli');
  await a.click('#camTest');
  await a.waitForFunction(() => /Tersambung/.test(document.getElementById('camTestMsg').textContent), null, { timeout: 15000 });
  ok(true, 'uji sambungan berhasil');
  await a.locator('#cameraScreens label', { hasText: 'Lobi' }).locator('input').check();
  await a.locator('#cameraScreens label', { hasText: 'Ruang B' }).locator('input').check();
  await a.click('#cameraForm button[type=submit]');
  await a.waitForFunction(() => /Lobi/.test(document.getElementById('cameraRows').textContent) && /Ruang B/.test(document.getElementById('cameraRows').textContent));
  ok(!(await a.textContent('#cameraRows')).includes('Semua layar'), 'tabel kamera menampilkan layar terpilih');
  await a.screenshot({ path: SHOTS + '/cam-admin-table.png' });
  await a.goto(B + '/admin#screens');
  await a.waitForSelector('#screenRows tr');
  await a.locator('#screenRows tr', { hasText: 'Lobi' }).locator('[data-edit]').click();
  await a.waitForSelector('#screenForm:visible');
  ok(await a.locator('#screenCamera').count() === 0 && await a.isVisible('#screenForm [name=cameraPos]'), 'form layar: tanpa pilihan kamera, hanya posisi dan ukuran jendela');
  await a.click('#screenForm [data-close]');

  // Kamera lain lewat API: 4 tanpa batasan, 1 hanya Ruang C, 1 nonaktif
  const sc = (await call('get', '/api/admin/screens')).b;
  const sidOf = (slug) => sc.find((x) => x.slug === slug).id;
  const mk = async (name, extra = {}) => (await call('post', '/api/admin/cameras', { name, kind: 'http', url: camUrl + '?c=' + encodeURIComponent(name), ...extra })).b.id;
  await mk('Gerbang'); await mk('Parkir'); await mk('Lorong'); await mk('Server');
  const only = await mk('Khusus C', { screenIds: [sidOf('ruang-c')] });
  const off = await mk('Nonaktif', { active: false });

  // ---------- Papan desktop: grid yang dapat digeser ----------
  const ctxD = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const d = await ctxD.newPage(); watch(d, 'papan');
  await d.goto(B + '/layar/lobi?sound=on');
  await d.waitForSelector('#camwin:not(.hidden) .camtile');
  const names = () => d.evaluate(() => [...document.querySelectorAll('#camwin .camlbl')].map((e) => e.textContent));
  const got = await names();
  ok(got.length === 5 && !got.includes('Khusus C') && !got.includes('Nonaktif'), `papan: hanya kamera yang boleh tampil di layar ini (${got.join(', ')})`);
  await d.waitForFunction(() => { const i = document.querySelector('#camwin .camtile img'); return i && i.complete && i.naturalWidth > 0; }, null, { timeout: 15000 });
  const g = await d.evaluate(() => {
    const w = document.getElementById('camwin'); const r = w.getBoundingClientRect(); const gr = w.querySelector('.camgrid');
    const cols = getComputedStyle(gr).gridTemplateColumns.split(' ').length;
    return { l: r.left, t: r.top, w: r.width, fixed: getComputedStyle(w).position, cols, scroll: gr.scrollHeight > gr.clientHeight + 4, ttl: w.querySelector('.camttl').textContent, all: !!w.querySelector('.camall') };
  });
  ok(g.fixed === 'fixed' && g.l < 60 && g.t > 100 && g.t < 160 && g.w > 480, `papan: jendela besar di kiri atas, di bawah header (${Math.round(g.l)}, ${Math.round(g.t)}, ${Math.round(g.w)} px)`);
  ok(g.cols === 2 && g.scroll, 'papan: grid 2 kolom dan dapat digulir karena kamera lebih banyak dari yang muat');
  ok(g.ttl.includes('5') && g.all, 'papan: header menampilkan jumlah kamera dan tombol "Semua"');
  const lazy = await d.evaluate(() => [...document.querySelectorAll('#camwin .camtile')].filter((t) => !t.querySelector('img, video')).length);
  ok(lazy >= 1, `papan: petak yang belum terlihat tidak memuat gambar (${lazy} petak menunggu)`);
  ok(await d.evaluate(() => !document.documentElement.outerHTML.includes('sandi')) && !(await d.evaluate(() => performance.getEntriesByType('resource').map((e) => e.name).join(' '))).includes(':' + String(cam.address().port)), 'papan: tidak ada URL/kredensial kamera di halaman maupun permintaan jaringan');
  await d.screenshot({ path: SHOTS + '/cam-board-grid.png' });

  // Gulir dengan roda mouse dan dengan seret mouse
  const gridBox = await d.locator('#camwin .camgrid').boundingBox();
  await d.mouse.move(gridBox.x + gridBox.width / 2, gridBox.y + gridBox.height / 2);
  await d.mouse.wheel(0, 400);
  await d.waitForFunction(() => document.querySelector('#camwin .camgrid').scrollTop > 20);
  ok(true, 'papan: grid bergeser dengan roda mouse');
  await d.waitForFunction(() => document.querySelectorAll('#camwin .camtile img').length >= 1);
  const lastLoaded = await d.waitForFunction(() => { const t = [...document.querySelectorAll('#camwin .camtile')].pop(); const i = t.querySelector('img'); return i && i.naturalWidth > 0; }, null, { timeout: 10000 }).then(() => true, () => false);
  ok(lastLoaded, 'papan: kamera terakhir ikut memuat gambar setelah digeser terlihat');
  await d.evaluate(() => { document.querySelector('#camwin .camgrid').scrollTop = 0; });
  await d.waitForTimeout(200);
  const before = await d.evaluate(() => document.querySelector('#camwin .camgrid').scrollTop);
  await d.mouse.move(gridBox.x + 40, gridBox.y + 60);
  await d.mouse.down(); await d.mouse.move(gridBox.x + 40, gridBox.y + 10, { steps: 6 }); await d.mouse.move(gridBox.x + 40, gridBox.y - 40, { steps: 6 }); await d.mouse.up();
  const after = await d.evaluate(() => document.querySelector('#camwin .camgrid').scrollTop);
  ok(after > before + 20, `papan: grid bergeser dengan seret mouse (${before} -> ${after})`);
  ok(await d.isHidden('#camfs'), 'papan: seret tidak membuka layar penuh');
  await d.evaluate(() => { document.querySelector('#camwin .camgrid').scrollTop = 0; });

  // Layar penuh: semua kamera
  await d.click('#camwin .camall');
  await d.waitForSelector('#camfs:not(.hidden) .camfs-all .camtile');
  ok((await d.locator('#camfs .camtile').count()) === 5, 'layar penuh semua: semua kamera yang boleh tampil ada di grid');
  const fa = await d.evaluate(() => { const b = document.querySelector('#camfs .camfs-body').getBoundingClientRect(); const ts = [...document.querySelectorAll('#camfs .camtile')].map((t) => t.getBoundingClientRect()); return { cols: getComputedStyle(document.querySelector('#camfs .camfs-body')).gridTemplateColumns.split(' ').length, inside: ts.every((r) => r.left >= b.left - 1 && r.right <= b.right + 1 && r.bottom <= b.bottom + 1 && r.top >= b.top - 1), vw: innerWidth, bw: b.width }; });
  ok(fa.cols === 3 && fa.inside && fa.bw > fa.vw - 80, `layar penuh semua: 5 kamera muat tanpa gulir dalam grid ${fa.cols} kolom`);
  await d.waitForFunction(() => document.querySelectorAll('#camfs .camtile img').length === 5 && [...document.querySelectorAll('#camfs .camtile img')].every((i) => i.naturalWidth > 0), null, { timeout: 20000 });
  ok(await d.evaluate(() => document.querySelectorAll('#camwin .camtile img, #camwin .camtile video').length === 0), 'layar penuh: jendela berhenti agar sambungan hanya dipakai satu tampilan');
  await d.screenshot({ path: SHOTS + '/cam-fullscreen-all.png' });
  await d.keyboard.press('Escape');
  await d.waitForSelector('#camfs', { state: 'hidden' });
  await d.waitForFunction(() => document.querySelector('#camwin .camtile img'), null, { timeout: 10000 });
  ok(await d.evaluate(() => document.querySelectorAll('#camfs .camtile').length === 0), 'Esc menutup layar penuh dan jendela kembali tayang');

  // Layar penuh: satu kamera
  await d.locator('#camwin .camtile').nth(1).hover();
  await d.locator('#camwin .camtile').nth(1).locator('.camfs1').click();
  await d.waitForSelector('#camfs:not(.hidden) .camfs-one .camtile');
  const t1 = await d.textContent('#camfs .camfs-title');
  ok(t1 === 'Gerbang' && (await d.locator('#camfs .camtile').count()) === 1, `layar penuh satu: menampilkan kamera yang dipilih (${t1})`);
  await d.waitForFunction(() => { const i = document.querySelector('#camfs .camtile img'); return i && i.src.includes('/stream') && i.naturalWidth > 0; }, null, { timeout: 15000 });
  ok(true, 'layar penuh satu: memakai aliran MJPEG yang mulus');
  const one = await d.evaluate(() => { const t = document.querySelector('#camfs .camtile').getBoundingClientRect(); return { w: t.width, h: t.height, vw: innerWidth, vh: innerHeight }; });
  ok(one.w > one.vw * 0.9 && one.h > one.vh * 0.8, `layar penuh satu: petak memenuhi layar (${Math.round(one.w)}x${Math.round(one.h)})`);
  await d.click('#camfs [aria-label="Kamera berikutnya"]');
  await d.waitForFunction(() => document.querySelector('#camfs .camfs-title').textContent === 'Lorong');
  await d.click('#camfs [aria-label="Kamera sebelumnya"]');
  await d.click('#camfs [aria-label="Kamera sebelumnya"]');
  await d.waitForFunction(() => document.querySelector('#camfs .camfs-title').textContent === 'CCTV Lobi');
  ok(true, 'layar penuh satu: tombol berikutnya/sebelumnya berpindah kamera (urut nama)');
  await d.screenshot({ path: SHOTS + '/cam-fullscreen-one.png' });
  await d.click('#camfs [aria-label="Lihat semua kamera"]');
  await d.waitForSelector('#camfs .camfs-all');
  await d.click('#camfs [aria-label="Tutup layar penuh"]');
  await d.waitForSelector('#camfs', { state: 'hidden' });
  ok(true, 'tombol "lihat semua" dan "tutup" bekerja dari layar penuh satu kamera');

  // Visibilitas berubah dari admin: papan menyesuaikan tanpa muat ulang
  await call('put', '/api/admin/cameras/' + off, { name: 'Nonaktif', kind: 'http', url: camUrl + '?c=off', active: true });
  await d.waitForFunction(() => document.querySelectorAll('#camwin .camtile').length === 6, null, { timeout: 8000 });
  ok(true, 'kamera diaktifkan: muncul di papan tanpa muat ulang');
  await call('put', '/api/admin/cameras/' + off, { name: 'Nonaktif', kind: 'http', url: camUrl + '?c=off', active: true, screenIds: [sidOf('ruang-c')] });
  await d.waitForFunction(() => document.querySelectorAll('#camwin .camtile').length === 5, null, { timeout: 8000 });
  ok(true, 'kamera dibatasi ke layar lain: hilang dari papan ini');
  await call('put', '/api/admin/screens/' + sidOf('lobi'), { name: 'Lobi', slug: 'lobi', cameraPos: 'br', cameraSize: 'sm' });
  await d.waitForFunction(() => document.getElementById('camwin').dataset.pos === 'br' && document.getElementById('camwin').dataset.size === 'sm', null, { timeout: 8000 });
  const g2 = await d.evaluate(() => { const r = document.getElementById('camwin').getBoundingClientRect(); return { r: innerWidth - r.right, b: innerHeight - r.bottom, w: r.width }; });
  ok(g2.r < 60 && g2.b < 60 && g2.w < g.w, `papan menyesuaikan posisi dan ukuran jendela: kanan bawah, lebih kecil (${Math.round(g2.w)} px)`);

  // Layar penuh mencegah screensaver dan tahan setelah pembaruan data
  await d.screenshot({ path: SHOTS + '/cam-board-small.png' });

  // ---------- Layar lain: kamera yang dibatasi hanya tampil di layarnya ----------
  const ctxS = await browser.newContext({ viewport: { width: 1600, height: 900 } });
  const s1 = await ctxS.newPage(); watch(s1, 'ruang-c');
  await s1.goto(B + '/layar/ruang-c?sound=on');
  await s1.waitForSelector('#camwin:not(.hidden) .camtile');
  const cNames = await s1.evaluate(() => [...document.querySelectorAll('#camwin .camlbl')].map((e) => e.textContent));
  ok(cNames.length === 6 && cNames.includes('Khusus C') && cNames.includes('Nonaktif') && !cNames.includes('CCTV Lobi'), `layar Ruang C: kamera khusus layar ini tampil, kamera khusus Lobi tidak (${cNames.join(', ')})`);
  await ctxS.close();
  const ctxR = await browser.newContext({ viewport: { width: 1600, height: 900 } });
  const r0 = await ctxR.newPage(); watch(r0, 'tanpa-slug');
  await r0.goto(B + '/?sound=on');
  await r0.waitForSelector('#camwin:not(.hidden) .camtile');
  const rNames = await r0.evaluate(() => [...document.querySelectorAll('#camwin .camlbl')].map((e) => e.textContent));
  ok(rNames.length === 4 && !rNames.includes('Khusus C'), `papan tanpa slug: hanya kamera tanpa batasan layar (${rNames.join(', ')})`);
  await ctxR.close();

  // ---------- Layar papan-informasi-saja: CCTV mengikuti daftar informasi di kiri ----------
  await call('post', '/api/admin/screens', { name: 'Info', slug: 'info', showQueue: false, resumeSeconds: 5 });
  const ctxI = await browser.newContext({ viewport: { width: 1600, height: 900 } });
  const inf = await ctxI.newPage(); watch(inf, 'info');
  await inf.goto(B + '/layar/info?sound=on');
  await inf.waitForSelector('#camwin .camtile', { state: 'attached' });
  const vis = () => inf.evaluate(() => getComputedStyle(document.getElementById('camwin')).display !== 'none');
  ok(!(await vis()), 'layar info: CCTV tersembunyi selama daftar informasi tersembunyi');
  await inf.mouse.move(300, 300); await inf.mouse.move(420, 380);
  await inf.waitForFunction(() => document.getElementById('browse').classList.contains('open'));
  ok(await vis(), 'layar info: CCTV tampil bersama daftar informasi saat kursor bergerak');
  await inf.waitForFunction(() => !document.getElementById('browse').classList.contains('open'), null, { timeout: 15000 });
  ok(!(await vis()), 'layar info: CCTV ikut hilang setelah daftar tersembunyi lagi');
  await ctxI.close();

  // Kamera putus: petak menampilkan pesan, lalu pulih sendiri
  up = false; for (const r of conns) r.destroy();
  await d.waitForFunction(() => [...document.querySelectorAll('#camwin .camoff')].some((e) => !e.classList.contains('hidden')), null, { timeout: 25000 });
  ok(true, 'kamera putus: petak menampilkan pesan "mencoba lagi"');
  await d.screenshot({ path: SHOTS + '/cam-board-offline.png' });
  up = true;
  await d.waitForFunction(() => document.querySelector('#camwin .camtile img') && [...document.querySelectorAll('#camwin .camoff')].slice(0, 2).every((e) => e.classList.contains('hidden')), null, { timeout: 40000 });
  ok(true, 'kamera tersambung kembali: pesan hilang dan gambar kembali tampil');

  // ---------- Ponsel ----------
  const ctxM = await browser.newContext(dev('iPhone 13'));
  const m = await ctxM.newPage(); watch(m, 'ponsel');
  await m.goto(B + '/layar/lobi?sound=on');
  await m.waitForSelector('#camwin:not(.hidden) .camtile');
  await m.waitForFunction(() => { const i = document.querySelector('#camwin .camtile img'); return i && i.complete && i.naturalWidth > 0; }, null, { timeout: 15000 });
  const mg = await m.evaluate(() => { const c = document.getElementById('camwin').getBoundingClientRect(); const s = document.getElementById('slide').getBoundingClientRect(); const ig = document.getElementById('infoGrid').getBoundingClientRect(); const gr = document.querySelector('#camwin .camgrid'); return { pos: getComputedStyle(document.getElementById('camwin')).position, top: c.top, slideBottom: s.bottom, igTop: ig.top, w: c.width, vw: innerWidth, h: c.height, scroll: gr.scrollHeight > gr.clientHeight + 4 }; });
  ok(mg.pos === 'relative' && mg.top >= mg.slideBottom - 1 && mg.igTop >= mg.top + mg.h - 1, 'ponsel: jendela kamera berupa kotak di bawah konten dan di atas daftar informasi');
  ok(mg.w >= mg.vw - 40 && mg.w <= mg.vw && mg.scroll, `ponsel: kotak selebar konten dan grid dapat digeser (${Math.round(mg.w)} dari ${mg.vw})`);
  ok(await m.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'ponsel: tanpa gulir horizontal');
  await m.evaluate(() => document.getElementById('camwin').scrollIntoView({ block: 'center' }));
  await m.waitForTimeout(300);
  await m.screenshot({ path: SHOTS + '/cam-board-mobile.png' });
  const fsBtn = await m.locator('#camwin .camfs1').first().boundingBox();
  ok(fsBtn.width >= 28 && fsBtn.height >= 28, `ponsel: tombol layar penuh petak cukup besar untuk disentuh (${Math.round(fsBtn.width)} px)`);
  await m.locator('#camwin .camall').tap();
  await m.waitForSelector('#camfs:not(.hidden) .camfs-all .camtile');
  const mf = await m.evaluate(() => { const b = document.querySelector('#camfs .camfs-body').getBoundingClientRect(); return { r: b.right, bt: b.bottom, vw: innerWidth, vh: innerHeight, sw: document.documentElement.scrollWidth }; });
  ok(mf.r <= mf.vw + 1 && mf.bt <= mf.vh + 1 && mf.sw <= mf.vw + 1, 'ponsel: layar penuh semua muat di layar');
  await m.screenshot({ path: SHOTS + '/cam-fullscreen-mobile.png' });
  await m.locator('#camfs .camfs-btn[aria-label="Tutup layar penuh"]').tap();
  await m.waitForSelector('#camfs', { state: 'hidden' });
  await m.locator('#camwin .camfs1').first().tap();
  await m.waitForSelector('#camfs .camfs-one .camtile');
  ok(true, 'ponsel: ketuk tombol petak membuka layar penuh satu kamera');
  await ctxM.close();

  // ---------- Kamera USB di perangkat layar (browser) ----------
  const bid = (await call('post', '/api/admin/cameras', { name: 'Kamera meja', kind: 'browser', screenIds: [sidOf('ruang-b')] })).b.id;
  const ctxB = await browser.newContext({ viewport: { width: 1280, height: 720 }, permissions: ['camera'] });
  const b = await ctxB.newPage(); watch(b, 'kamera-browser');
  await b.goto(B + '/layar/ruang-b?sound=on');
  await b.waitForSelector('#camwin .camtile video', { timeout: 15000 });
  await b.waitForFunction(() => { const v = document.querySelector('#camwin .camtile video'); return v && v.videoWidth > 0 && !v.paused; }, null, { timeout: 15000 });
  ok(await b.evaluate(() => [...document.querySelectorAll('#camwin .camtile')].some((t) => t.querySelector('.camlbl').textContent === 'Kamera meja' && t.querySelector('video'))), 'kamera browser: video getUserMedia diputar di petaknya');
  const tilesB = await b.evaluate(() => [...document.querySelectorAll('#camwin .camtile')].map((t) => t.querySelector('.camlbl').textContent));
  ok(tilesB.length === 6 && tilesB.includes('Kamera meja'), 'kamera browser: tampil bersama kamera lain dalam satu grid');
  await b.locator('#camwin .camtile', { hasText: 'Kamera meja' }).hover();
  await b.locator('#camwin .camtile', { hasText: 'Kamera meja' }).locator('.camfs1').click();
  await b.waitForFunction(() => { const v = document.querySelector('#camfs .camtile video'); return v && v.videoWidth > 0; }, null, { timeout: 15000 });
  ok(true, 'kamera browser: layar penuh satu kamera memakai aliran kamera yang sama');
  await b.keyboard.press('Escape');
  await b.screenshot({ path: SHOTS + '/cam-board-browser.png' });
  // Izin ditolak: pesan jelas
  const ctxN = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const n = await ctxN.newPage(); watch(n, 'kamera-ditolak');
  await n.addInitScript(() => { navigator.mediaDevices.getUserMedia = () => Promise.reject(Object.assign(new Error('x'), { name: 'NotAllowedError' })); });
  await n.goto(B + '/layar/ruang-b?sound=on');
  await n.waitForFunction(() => [...document.querySelectorAll('#camwin .camoff')].some((e) => /Izin kamera ditolak/.test(e.textContent)), null, { timeout: 10000 });
  ok(true, 'kamera browser: izin ditolak menampilkan pesan yang jelas');

  // Kamera dihapus: petak hilang
  await call('delete', '/api/admin/cameras/' + bid);
  await b.waitForFunction(() => ![...document.querySelectorAll('#camwin .camlbl')].some((e) => e.textContent === 'Kamera meja'), null, { timeout: 8000 });
  ok(true, 'kamera dihapus: petaknya hilang dari papan tanpa muat ulang');
  void only;

  await browser.close();
  for (const r of conns) r.destroy();
  cam.close();
  ok(errs.length === 0, 'tanpa error konsol atau pelanggaran CSP' + (errs.length ? ': ' + errs.slice(0, 3).join(' | ') : ''));
  console.log(`\nGagal: ${fails}`);
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error('E2E GAGAL:', e.message); process.exit(1); });
