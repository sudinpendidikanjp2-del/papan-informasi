// Nomor dilewati dapat dipanggil kembali (daftar per meja di panel operator) dan halaman Pantau admin
// (antrian langsung, daftar dilewati, kamera, reset paksa).
const http = require('node:http');
const SHOTS = process.env.E2E_SHOTS;
const { chromium, request } = require('playwright');
const B = process.env.E2E_BASE;
const errs = [];
let fails = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const watch = (p, tag) => {
  p.on('pageerror', (e) => errs.push(`[${tag}] pageerror: ${e.message}`));
  p.on('console', (m) => { if (m.type() === 'error' && !/status of (400|401|404|409|403|502|503)|Failed to load resource|ERR_/.test(m.text())) errs.push(`[${tag}] console: ${m.text().slice(0, 160)}`); });
};

(async () => {
  const browser = await chromium.launch();
  const api = await request.newContext({ baseURL: B });
  const call = async (m, u, d) => { const r = await api[m](u, d ? { data: d } : undefined); return { s: r.status(), b: await r.json().catch(() => null) }; };
  await call('post', '/api/auth/login', { username: 'admin', password: 'rahasia123' });

  // Kamera IP palsu: satu JPEG berwarna untuk bidikan tunggal.
  const fp = await (await browser.newContext({ viewport: { width: 320, height: 180 } })).newPage();
  await fp.setContent('<body style="margin:0;background:#2f6df0;font:700 40px sans-serif;color:#fff;display:grid;place-items:center">CCTV</body>');
  const jpg = await fp.screenshot({ type: 'jpeg', quality: 70 });
  const cam = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': jpg.length }); res.end(jpg);
  });
  await new Promise((r) => cam.listen(0, '127.0.0.1', r));
  await call('post', '/api/admin/cameras', { name: 'Gerbang', kind: 'http', url: `http://127.0.0.1:${cam.address().port}/snap.jpg` });

  for (let i = 0; i < 3; i++) await call('post', '/api/tickets', { categoryId: 1 });

  // ---------- Operator ----------
  const ctxO = await browser.newContext({ viewport: { width: 420, height: 860 }, hasTouch: true, isMobile: true });
  const o = await ctxO.newPage(); watch(o, 'operator');
  await o.goto(B + '/operator');
  await o.waitForSelector('#loginForm:visible');
  await o.fill('#u', 'admin'); await o.fill('#p', 'rahasia123'); await o.click('#loginForm button');
  await o.waitForSelector('#pickList button, #panelView:not(.hidden)');
  if (await o.isVisible('#pickView')) { await o.locator('#pickList button:not([disabled])').first().click(); }
  await o.waitForSelector('#panelView:not(.hidden)');
  await o.tap('#next'); await o.waitForFunction(() => document.getElementById('cur').textContent.trim() === 'A-001');
  await o.tap('#skip'); await o.waitForFunction(() => document.getElementById('cur').textContent.trim() === '—');
  await o.tap('#next'); await o.waitForFunction(() => document.getElementById('cur').textContent.trim() === 'A-002');
  await o.tap('#skip'); await o.waitForFunction(() => document.getElementById('cur').textContent.trim() === '—');
  await o.waitForFunction(() => document.getElementById('skipBadge') && document.getElementById('skipBadge').textContent === '2');
  ok(true, 'operator: lencana tab Dilewati menunjukkan 2');
  await o.tap('#nav-skip');
  await o.waitForSelector('#skipList [data-recall]');
  const items = await o.locator('#skipList .lb').allTextContents();
  ok(items.length === 2 && items[0].trim() === 'A-002' && items[1].trim() === 'A-001', `operator: daftar dilewati terbaru dulu (${items.join(', ')})`);
  await o.screenshot({ path: SHOTS + '/skip-operator.png' });
  await o.locator('#skipList [data-recall]').last().tap();   // A-001
  await o.waitForFunction(() => document.getElementById('cur').textContent.trim() === 'A-001');
  ok(true, 'operator: A-001 dipanggil kembali dari daftar dilewati');
  await o.tap('#nav-skip');
  await o.waitForSelector('#skipList');
  ok(await o.locator('#skipList [data-recall][disabled]').count() === 1, 'operator: tombol Panggil nonaktif saat meja sedang melayani');
  ok((await o.textContent('#skipList')).includes('Sedang dilayani'), 'operator: A-001 ditandai sedang dilayani di daftar');

  // ---------- Admin: Pantau ----------
  const ctxA = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const a = await ctxA.newPage(); watch(a, 'admin');
  await a.goto(B + '/admin#live');
  await a.waitForSelector('#loginForm:visible');
  await a.fill('#u', 'admin'); await a.fill('#p', 'rahasia123'); await a.click('#loginForm button');
  await a.waitForSelector('#page-live.on');
  await a.waitForSelector('#liveCounters .live-ctr');
  const ctrTxt = await a.textContent('#liveCounters');
  ok(ctrTxt.includes('A-001') && ctrTxt.includes('A-002'), 'pantau: meja menampilkan nomor yang dilayani dan daftar dilewati');
  ok((await a.textContent('#liveCats')).includes('A-003'), 'pantau: antrian menunggu per kategori tampil');
  await a.waitForSelector('#liveCams img[data-cam]');
  await a.waitForFunction(() => { const i = document.querySelector('#liveCams img'); return i && i.complete && i.naturalWidth > 0; }, null, { timeout: 15000 });
  ok(true, 'pantau: kamera tampil di halaman admin');
  await a.screenshot({ path: SHOTS + '/pantau-admin.png' });
  // Realtime: nomor baru muncul tanpa muat ulang
  await call('post', '/api/tickets', { categoryId: 1 });
  await a.waitForFunction(() => document.getElementById('liveCats').textContent.includes('A-004'), null, { timeout: 12000 });
  ok(true, 'pantau: nomor baru muncul otomatis');

  // Reset paksa
  a.on('dialog', (d) => d.accept('SEMUA'));
  await a.click('#resetQueue');
  await a.waitForFunction(() => !document.getElementById('liveCats').textContent.includes('A-003'), null, { timeout: 12000 });
  ok(true, 'pantau: reset paksa mengosongkan antrian');
  const t = (await call('post', '/api/tickets', { categoryId: 1 })).b;
  ok(t.label === 'A-001', 'penomoran mulai lagi dari A-001 setelah reset');
  await o.reload();
  await o.waitForSelector('#panelView:not(.hidden)');
  ok((await o.textContent('#cur')).trim() === '—', 'operator: meja bebas setelah reset');

  await browser.close(); cam.close();
  if (errs.length) { console.log(errs.join('\n')); fails++; }
  console.log(fails ? `Gagal: ${fails}` : 'Gagal: 0');
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
