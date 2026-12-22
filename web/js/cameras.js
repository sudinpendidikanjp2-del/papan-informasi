// Jendela kamera di papan: grid kamera yang dapat digeser, serta tampilan layar penuh (semua kamera atau satu kamera).
//
// Kamera server (HTTP/RTSP/USB di server) tiba dari /api/camera/<id>/...; URL dan kredensial tidak pernah sampai ke browser.
// Browser hanya mengizinkan sekitar 6 sambungan per alamat (HTTP/1.1), jadi grid dengan banyak kamera memakai gambar
// terbaru yang diambil berkala ("frame"), sedangkan satu kamera tunggal (jendela berisi 1 kamera, atau layar penuh
// satu kamera) memakai aliran MJPEG yang mulus. Kamera USB di perangkat layar (getUserMedia) dipakai bersama oleh
// semua petak yang menampilkannya, karena satu kamera sering tidak dapat dibuka dua kali.
const FRAME_GAP_MS = 700;        // jeda antar pengambilan gambar per kamera pada mode grid
const RETRY_MS = 5000;
const AUTO_PAGE_MS = 9000;       // grid yang melebihi jendela bergeser sendiri (layar TV tanpa mouse/sentuhan)
const FS_IDLE_MS = 5 * 60 * 1000; // layar penuh ditutup sendiri setelah 5 menit tanpa interaksi

export function createCameras({ P, win, fs, onFullscreen }) {
  let list = [];
  let key = '';
  let pos = 'br';
  let size = 'md';
  let tiles = [];          // petak di jendela
  let fsTiles = [];        // petak di layar penuh
  let fsState = null;      // { mode: 'all' | 'one', index }
  let fsIdle = null;
  let lastFocus = null;
  let autoTimer = null;
  let lastTouch = 0;

  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };

  // ---------- Kamera browser: satu MediaStream per kamera, dipakai bersama ----------

  const shared = new Map(); // id -> { promise, stream, users }

  function acquireBrowser(cam) {
    let s = shared.get(cam.id);
    if (!s) {
      s = { users: 0, stream: null, promise: null };
      s.promise = (async () => {
        const md = navigator.mediaDevices;
        if (!md || !md.getUserMedia) throw Object.assign(new Error('insecure'), { name: 'Insecure' });
        const video = { width: { ideal: 1280 }, height: { ideal: 720 } };
        if (cam.device) {
          // Nama kamera baru terbaca setelah izin diberikan: buka sebentar, cari yang cocok, lalu buka yang dipilih.
          const probe = await md.getUserMedia({ video: true, audio: false });
          probe.getTracks().forEach((t) => t.stop());
          const hit = (await md.enumerateDevices()).find((d) => d.kind === 'videoinput' && d.label.toLowerCase().includes(cam.device.toLowerCase()));
          if (hit) video.deviceId = { exact: hit.deviceId };
        }
        s.stream = await md.getUserMedia({ video, audio: false });
        return s.stream;
      })();
      s.promise.catch(() => { if (shared.get(cam.id) === s && !s.users) shared.delete(cam.id); });
      shared.set(cam.id, s);
    }
    s.users += 1;
    return s.promise;
  }

  function releaseBrowser(cam) {
    const s = shared.get(cam.id);
    if (!s) return;
    s.users -= 1;
    if (s.users > 0) return;
    shared.delete(cam.id);
    if (s.stream) s.stream.getTracks().forEach((t) => t.stop());
  }

  const browserMessage = (e) => {
    const n = e && e.name;
    if (n === 'Insecure') return 'Kamera browser butuh HTTPS atau localhost.';
    if (n === 'NotAllowedError') return 'Izin kamera ditolak di browser ini.';
    if (n === 'NotFoundError' || n === 'OverconstrainedError') return 'Kamera tidak ditemukan di perangkat ini.';
    return 'Kamera tidak dapat dibuka. Mencoba lagi…';
  };

  // ---------- Petak kamera ----------
  // opts.fsButton: tombol layar penuh satu kamera. mode: 'stream' (MJPEG mulus) atau 'frames' (gambar berkala).

  function makeTile(cam, mode, opts = {}) {
    const root = el('div', 'camtile');
    root.dataset.id = cam.id;
    const media = el('div', 'camframe');
    const lbl = el('span', 'camlbl', cam.name);
    const msg = el('div', 'camoff', 'Menghubungkan ke kamera…');
    root.append(media, lbl, msg);
    if (opts.fsButton) {
      const b = el('button', 'camfs1');
      b.type = 'button';
      b.setAttribute('aria-label', 'Layar penuh: ' + cam.name);
      b.title = 'Layar penuh';
      b.innerHTML = P.icon('expand');
      b.addEventListener('click', (e) => { e.stopPropagation(); opts.fsButton(cam); });
      root.append(b);
    }

    let gen = 0;
    let timer = null;
    let blobUrl = '';
    let enabled = true;
    let visible = true;
    let running = false;
    const say = (t) => { msg.textContent = t || ''; msg.classList.toggle('hidden', !t); };

    function stop() {
      gen += 1;
      running = false;
      clearTimeout(timer);
      if (cam.kind === 'browser') releaseBrowser(cam);
      if (blobUrl) { URL.revokeObjectURL(blobUrl); blobUrl = ''; }
      media.replaceChildren();
    }

    function startStream(g) {
      const open = () => {
        if (g !== gen) return;
        const img = new Image();
        img.alt = '';
        img.addEventListener('load', () => { if (g === gen) say(''); });
        img.addEventListener('error', () => {
          if (g !== gen) return;
          say('Kamera tidak dapat dimuat. Mencoba lagi…');
          timer = setTimeout(open, RETRY_MS);
        });
        img.src = '/api/camera/' + cam.id + '/stream?t=' + Date.now();
        media.replaceChildren(img);
      };
      open();
    }

    function startFrames(g) {
      const img = new Image();
      img.alt = '';
      media.replaceChildren(img);
      const next = async () => {
        if (g !== gen) return;
        let wait = FRAME_GAP_MS;
        try {
          const r = await fetch('/api/camera/' + cam.id + '/frame?t=' + Date.now(), { cache: 'no-store' });
          if (g !== gen) return;
          if (!r.ok) throw new Error('http ' + r.status);
          const url = URL.createObjectURL(await r.blob());
          if (g !== gen) { URL.revokeObjectURL(url); return; }
          const old = blobUrl;
          blobUrl = url;
          img.src = url;
          if (old) URL.revokeObjectURL(old);
          say('');
        } catch {
          if (g !== gen) return;
          say('Kamera tidak tersambung. Mencoba lagi…');
          wait = RETRY_MS;
        }
        timer = setTimeout(next, wait);
      };
      next();
    }

    async function startBrowser(g) {
      try {
        const stream = await acquireBrowser(cam);
        if (g !== gen) { releaseBrowser(cam); return; }
        const v = el('video');
        v.muted = true;
        v.autoplay = true;
        v.playsInline = true;
        v.srcObject = stream;
        media.replaceChildren(v);
        v.play().catch(() => {});
        say('');
        const track = stream.getVideoTracks()[0];
        if (track) track.addEventListener('ended', () => { if (g === gen) { stop(); say('Kamera terputus. Mencoba lagi…'); timer = setTimeout(sync, RETRY_MS); } });
      } catch (e) {
        if (g !== gen) return;
        running = false;
        say(browserMessage(e));
        timer = setTimeout(() => { if (g === gen) { stop(); sync(); } }, 10000);
      }
    }

    function sync() {
      const want = enabled && visible && !document.hidden;
      if (want === running) return;
      if (!want) { stop(); return; }
      running = true;
      say('Menghubungkan ke kamera…');
      const g = ++gen;
      if (cam.kind === 'browser') startBrowser(g);
      else if (mode === 'stream') startStream(g);
      else startFrames(g);
    }

    return {
      cam, el: root, sync,
      setEnabled(v) { enabled = v; sync(); },
      setVisible(v) { visible = v; sync(); },
      destroy() { enabled = false; stop(); root.remove(); },
    };
  }

  // Petak di grid hanya aktif selama terlihat di dalam area gulir (hemat sambungan dan CPU).
  function watchVisibility(container, tileList) {
    if (!('IntersectionObserver' in window)) return null;
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) {
        const t = tileList.find((x) => x.el === e.target);
        if (t) t.setVisible(e.isIntersecting);
      }
    }, { root: container, threshold: 0.2 });
    for (const t of tileList) { t.setVisible(false); io.observe(t.el); }
    return io;
  }

  // ---------- Jendela ----------

  let io = null;
  let head = null;
  let grid = null;

  function clearWindow() {
    if (io) { io.disconnect(); io = null; }
    clearInterval(autoTimer);
    tiles.forEach((t) => t.destroy());
    tiles = [];
    win.replaceChildren();
  }

  function buildWindow() {
    clearWindow();
    if (!list.length) { win.classList.add('hidden'); return; }
    win.classList.remove('hidden');
    const n = list.length;
    win.dataset.n = String(Math.min(n, 2));
    head = el('div', 'camhead');
    head.append(el('span', 'camttl', n > 1 ? 'Kamera · ' + n : 'Kamera'));
    if (n > 1) {
      const all = el('button', 'camall');
      all.type = 'button';
      all.setAttribute('aria-label', 'Lihat semua kamera layar penuh');
      all.title = 'Semua kamera, layar penuh';
      all.innerHTML = P.icon('expand') + '<span>Semua</span>';
      all.addEventListener('click', () => openFullscreen('all', 0));
      head.append(all);
    }
    grid = el('div', 'camgrid');
    tiles = list.map((c) => makeTile(c, n === 1 ? 'stream' : 'frames', { fsButton: (cam) => openFullscreen('one', list.findIndex((x) => x.id === cam.id)) }));
    grid.append(...tiles.map((t) => t.el));
    win.append(head, grid);
    io = watchVisibility(grid, tiles);
    if (!io) tiles.forEach((t) => t.setVisible(true));
    enableMouseDrag(grid);
    // Layar TV tanpa mouse/sentuhan: grid yang melebihi jendela berganti halaman sendiri.
    autoTimer = setInterval(() => {
      if (fsState || Date.now() - lastTouch < 20000 || grid.scrollHeight <= grid.clientHeight + 4) return;
      const atEnd = grid.scrollTop + grid.clientHeight >= grid.scrollHeight - 4;
      grid.scrollTo({ top: atEnd ? 0 : grid.scrollTop + grid.clientHeight, behavior: 'smooth' });
    }, AUTO_PAGE_MS);
  }

  // Geser dengan mouse (sentuhan dan roda mouse sudah bergulir bawaan browser).
  function enableMouseDrag(box) {
    let down = null;
    box.addEventListener('pointerdown', (e) => {
      lastTouch = Date.now();
      if (e.pointerType !== 'mouse' || e.button !== 0) return;
      down = { y: e.clientY, top: box.scrollTop, moved: false };
    });
    box.addEventListener('pointermove', (e) => {
      if (!down) return;
      const dy = e.clientY - down.y;
      if (!down.moved && Math.abs(dy) < 6) return;
      if (!down.moved) { down.moved = true; box.setPointerCapture(e.pointerId); box.classList.add('dragging'); }
      box.scrollTop = down.top - dy;
    });
    const end = () => {
      if (down && down.moved) {
        const swallow = (ev) => { ev.stopPropagation(); ev.preventDefault(); };
        box.addEventListener('click', swallow, { capture: true, once: true }); // seret tidak boleh memicu tombol layar penuh
        setTimeout(() => box.removeEventListener('click', swallow, true), 0);
      }
      down = null;
      box.classList.remove('dragging');
    };
    box.addEventListener('pointerup', end);
    box.addEventListener('pointercancel', end);
    box.addEventListener('wheel', () => { lastTouch = Date.now(); }, { passive: true });
    box.addEventListener('scroll', () => { lastTouch = Date.now(); }, { passive: true });
  }

  function place() {
    win.dataset.pos = pos;
    win.dataset.size = size;
  }

  // ---------- Layar penuh ----------

  function resetFsIdle() {
    clearTimeout(fsIdle);
    fsIdle = setTimeout(closeFullscreen, FS_IDLE_MS);
  }

  function clearFs() {
    fsTiles.forEach((t) => t.destroy());
    fsTiles = [];
    fs.replaceChildren();
  }

  function renderFullscreen() {
    clearFs();
    const n = list.length;
    const bar = el('div', 'camfs-bar');
    const title = el('div', 'camfs-title');
    const actions = el('div', 'camfs-actions');
    const btn = (icon, label, fn) => {
      const b = el('button', 'camfs-btn');
      b.type = 'button';
      b.setAttribute('aria-label', label);
      b.title = label;
      b.innerHTML = P.icon(icon);
      b.addEventListener('click', fn);
      return b;
    };
    const body = el('div', 'camfs-body');
    if (fsState.mode === 'all') {
      const cols = Math.ceil(Math.sqrt(n));
      const rows = Math.ceil(n / cols);
      body.classList.add('camfs-all');
      if (n > 16) body.classList.add('many');
      body.style.setProperty('--cols', String(n > 16 ? 4 : cols));
      body.style.setProperty('--rows', String(rows));
      title.textContent = 'Semua kamera (' + n + ')';
      fsTiles = list.map((c) => makeTile(c, 'frames', { fsButton: (cam) => { fsState = { mode: 'one', index: list.findIndex((x) => x.id === cam.id) }; renderFullscreen(); } }));
      body.append(...fsTiles.map((t) => t.el));
      const o = n > 16 ? watchVisibility(body, fsTiles) : null;
      if (!o) fsTiles.forEach((t) => t.setVisible(true));
    } else {
      const cam = list[fsState.index];
      body.classList.add('camfs-one');
      title.textContent = cam.name;
      fsTiles = [makeTile(cam, 'stream')];
      body.append(fsTiles[0].el);
      fsTiles[0].sync();
      if (n > 1) {
        actions.append(
          btn('left', 'Kamera sebelumnya', () => { fsState.index = (fsState.index + n - 1) % n; renderFullscreen(); }),
          btn('right', 'Kamera berikutnya', () => { fsState.index = (fsState.index + 1) % n; renderFullscreen(); }),
          btn('grid', 'Lihat semua kamera', () => { fsState = { mode: 'all', index: 0 }; renderFullscreen(); }),
        );
      }
    }
    actions.append(btn('x', 'Tutup layar penuh', closeFullscreen));
    bar.append(title, actions);
    fs.append(bar, body);
    const close = fs.querySelector('.camfs-actions .camfs-btn:last-child');
    if (close) close.focus({ preventScroll: true });
  }

  function openFullscreen(mode, index) {
    if (!list.length) return;
    if (!fsState) {
      lastFocus = document.activeElement;
      tiles.forEach((t) => t.setEnabled(false)); // jendela berhenti selama layar penuh: sambungan hanya dipakai satu tampilan
      fs.classList.remove('hidden');
      fs.setAttribute('aria-hidden', 'false');
    }
    fsState = { mode, index: Math.max(0, index) };
    renderFullscreen();
    resetFsIdle();
    if (onFullscreen) onFullscreen(true);
  }

  function closeFullscreen() {
    if (!fsState) return;
    fsState = null;
    clearTimeout(fsIdle);
    clearFs();
    fs.classList.add('hidden');
    fs.setAttribute('aria-hidden', 'true');
    tiles.forEach((t) => t.setEnabled(true));
    if (lastFocus && lastFocus.focus) { try { lastFocus.focus({ preventScroll: true }); } catch { /* elemen sudah hilang */ } }
    if (onFullscreen) onFullscreen(false);
  }

  for (const ev of ['pointermove', 'pointerdown', 'keydown', 'wheel', 'touchstart']) {
    fs.addEventListener(ev, () => { if (fsState) { resetFsIdle(); if (onFullscreen) onFullscreen(true); } }, { passive: true });
  }
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && fsState) closeFullscreen(); });
  document.addEventListener('visibilitychange', () => { [...tiles, ...fsTiles].forEach((t) => t.sync()); });

  return {
    // Dipanggil setiap daftar kamera atau pengaturan jendela layar berubah.
    update(cameras, windowPos, windowSize) {
      pos = windowPos || 'br';
      size = windowSize || 'md';
      const next = JSON.stringify(cameras);
      place();
      if (next === key) return;
      key = next;
      list = cameras;
      if (fsState) closeFullscreen();
      buildWindow();
    },
    isFullscreen: () => !!fsState,
  };
}
