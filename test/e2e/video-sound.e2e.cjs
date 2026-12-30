// Suara video per layar: bawaan hening; bila dinyalakan admin dan browser mengizinkan audio, video konten dan
// screensaver berbunyi; suara dihentikan sementara saat ada panggilan nomor.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { chromium, request } = require('playwright');
const B = process.env.E2E_BASE;
let fails = 0;
const errs = [];
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-'));
  const clip = path.join(dir, 'clip.mp4');
  const gen = spawnSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=duration=20:size=320x180:rate=15', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=20', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', clip]);
  if (gen.status !== 0) { console.log('SKIP ffmpeg tidak tersedia'); process.exit(0); }

  const api = await request.newContext({ baseURL: B });
  const call = async (m, u, d) => { const r = await api[m](u, d ? { data: d } : undefined); return { s: r.status(), b: await r.json().catch(() => null) }; };
  await call('post', '/api/auth/login', { username: 'admin', password: 'rahasia123' });
  const seed = (await call('get', '/api/admin/content')).b;
  if (seed.length) await call('post', '/api/admin/content/bulk', { ids: seed.map((c) => c.id), action: 'delete' });

  const up = await api.post('/api/admin/upload', { data: fs.readFileSync(clip), headers: { 'x-filename': 'clip.mp4' } });
  const file = (await up.json()).file;
  for (let i = 0; i < 100; i++) { const st = (await call('get', '/api/admin/upload/' + file + '/status')).b; if (st && st.status !== 'processing') break; await new Promise((r) => setTimeout(r, 200)); }
  await call('post', '/api/admin/content', { type: 'video', title: 'Klip', file, duration: 0 });
  await call('post', '/api/admin/content', { type: 'video', title: 'Saver', file, duration: 0, screensaver: true });
  await call('put', '/api/admin/settings', { idle_minutes: '1' });
  await call('post', '/api/admin/screens', { name: 'Hening', slug: 'hening' });
  await call('post', '/api/admin/screens', { name: 'Bersuara', slug: 'bersuara', videoSound: true, saverSound: true });

  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const muted = (p, sel) => p.evaluate((s) => { const v = document.querySelector(s); return v ? v.muted : null; }, sel);

  // Layar hening (bawaan)
  const c1 = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const h = await c1.newPage(); h.on('pageerror', (e) => errs.push(e.message));
  await h.clock.install();
  await h.goto(B + '/layar/hening?sound=on');
  await h.waitForSelector('#slide video');
  ok(await muted(h, '#slide video') === true, 'layar bawaan: video konten hening');

  // Layar bersuara
  const c2 = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const p = await c2.newPage(); p.on('pageerror', (e) => errs.push(e.message));
  await p.clock.install();
  await p.goto(B + '/layar/bersuara?sound=on');
  await p.waitForSelector('#slide video');
  await p.waitForFunction(() => { const v = document.querySelector('#slide video'); return v && !v.paused; }, null, { timeout: 15000 });
  ok(await muted(p, '#slide video') === false, 'layar bersuara: video konten berbunyi dan berputar');

  // Panggilan nomor: suara video dihentikan sementara, lalu pulih
  await call('post', '/api/tickets', { categoryId: 1 });
  const login = await call('post', '/api/auth/login', { username: 'admin', password: 'rahasia123' });
  const counters = (await call('get', '/api/admin/counters')).b || [];
  const cid = (counters[0] || { id: 1 }).id;
  await call('post', `/api/counter/${cid}/next`, {});
  await p.waitForFunction(() => document.querySelector('#slide video').muted === true, null, { timeout: 5000 });
  ok(true, 'panggilan nomor: video diredam agar bel dan suara pemanggilan terdengar');
  await p.waitForFunction(() => document.querySelector('#slide video').muted === false, null, { timeout: 15000 });
  ok(true, 'suara video pulih setelah pengumuman selesai');

  // Tanpa izin audio (tanpa ?sound=on dan tanpa interaksi): tetap hening agar tidak macet
  const c3 = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const q = await c3.newPage();
  // Pastikan tidak ada aktivasi pengguna (Playwright kadang memberinya saat navigasi)
  await q.addInitScript(() => { Object.defineProperty(navigator, 'userActivation', { value: { hasBeenActive: false, isActive: false } }); });
  await q.goto(B + '/layar/bersuara');
  await q.waitForSelector('#slide video');
  ok(await muted(q, '#slide video') === true, 'belum ada izin audio (overlay Aktifkan): video tetap hening');
  await q.click('#unlockBtn');
  await q.waitForFunction(() => document.querySelector('#slide video').muted === false, null, { timeout: 5000 });
  ok(true, 'setelah Aktifkan diketuk: video berbunyi');

  // Screensaver bersuara
  await p.clock.fastForward(90 * 1000);
  await p.waitForSelector('#saver:not(.hidden) video', { timeout: 12000 });
  ok(await muted(p, '#saver video') === false, 'screensaver: video berbunyi di layar bersuara');
  await h.clock.fastForward(90 * 1000);
  await h.waitForSelector('#saver:not(.hidden) video', { timeout: 12000 });
  ok(await muted(h, '#saver video') === true, 'screensaver: video hening di layar bawaan');

  await browser.close();
  fs.rmSync(dir, { recursive: true, force: true });
  if (errs.length) { console.log(errs.join('\n')); fails++; }
  console.log(fails ? `Gagal: ${fails}` : 'Gagal: 0');
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
