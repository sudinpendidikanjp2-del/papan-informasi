import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { startServer, client, adminClient } from './helpers.js';

// Data awal: kategori A (id 1) dengan Meja 1 dan 2, kategori B (id 2) dengan Meja 3.
describe('nomor dilewati, panggil kembali, dan reset paksa', () => {
  let srv, admin, pub;
  before(async () => { srv = await startServer(); admin = await adminClient(srv.base); pub = client(srv.base); });
  after(async () => { await srv.stop(); fs.rmSync(srv.dataDir, { recursive: true, force: true }); });
  const tk = async (cat = 1) => (await pub.post('/api/tickets', { categoryId: cat })).body;
  const op = (id, action, body) => admin.post(`/api/counter/${id}/${action}`, body);
  const skipped = async (id) => (await admin.get(`/api/counter/${id}/skipped`)).body;

  it('daftar dilewati per meja mencatat nomor yang dilewati', async () => {
    await tk(); await tk(); await tk();                       // A-001..A-003
    assert.equal((await op(1, 'next')).body.label, 'A-001');
    assert.equal((await op(1, 'skip')).status, 200);
    assert.equal((await op(1, 'next')).body.label, 'A-002');
    assert.equal((await op(1, 'skip')).status, 200);
    const l1 = await skipped(1);
    assert.deepEqual(l1.map((x) => x.label), ['A-002', 'A-001'], 'terbaru dulu');
    assert.ok(l1.every((x) => x.recallable && x.times === 1 && x.status === 'skipped'));
    assert.deepEqual(await skipped(2), [], 'meja lain tidak punya daftar ini');
    assert.equal((await client(srv.base).get('/api/counter/1/skipped')).status, 401);
  });

  it('nomor yang dilewati dapat dipanggil kembali, diumumkan, dan dilayani', async () => {
    const r = await op(1, 'recall-skipped', { ticketId: (await skipped(1)).find((x) => x.label === 'A-001').ticketId });
    assert.equal(r.status, 200);
    assert.equal(r.body.label, 'A-001');
    const st = (await pub.get('/api/state')).body;
    assert.equal(st.counters.find((c) => c.id === 1).current.label, 'A-001');
    // Sedang melayani: tidak boleh memanggil nomor lain
    const other = (await skipped(1)).find((x) => x.label === 'A-002');
    assert.equal((await op(1, 'recall-skipped', { ticketId: other.ticketId })).status, 409);
    // Daftar tetap mencatat A-001 (pernah dilewati) tetapi tidak dapat dipanggil lagi
    assert.equal((await skipped(1)).find((x) => x.label === 'A-001').recallable, false);
    assert.equal((await op(1, 'done')).status, 200);
    assert.equal((await op(1, 'recall-skipped', { ticketId: (await skipped(1)).find((x) => x.label === 'A-001').ticketId })).status, 409, 'sudah selesai');
    // Dilewati dua kali dihitung
    assert.equal((await op(1, 'recall-skipped', { ticketId: other.ticketId })).status, 200);
    assert.equal((await op(1, 'skip')).status, 200);
    assert.equal((await skipped(1)).find((x) => x.label === 'A-002').times, 2);
  });

  it('hanya meja yang melewatinya yang dapat memanggil kembali', async () => {
    const t = (await skipped(1)).find((x) => x.label === 'A-002');
    assert.equal((await op(2, 'recall-skipped', { ticketId: t.ticketId })).status, 404);
    assert.equal((await op(1, 'recall-skipped', { ticketId: 99999 })).status, 404);
  });

  it('admin melihat antrian dan daftar dilewati secara langsung', async () => {
    const live = (await admin.get('/api/admin/queue-live')).body;
    const a = live.categories.find((c) => c.prefix === 'A');
    assert.deepEqual(a.waiting.map((w) => w.label), ['A-003']);
    const m1 = live.counters.find((c) => c.name === 'Meja 1');
    assert.equal(m1.current, null);
    assert.ok(m1.skipped.some((x) => x.label === 'A-002' && x.recallable));
    assert.equal(live.totals.waiting, 1);
    assert.equal((await pub.get('/api/admin/queue-live')).status, 401);
  });

  it('reset paksa: nomor mulai dari 1, nomor yang dilayani ditutup, hanya admin', async () => {
    await tk(2);                                          // B-001
    assert.equal((await op(3, 'next')).body.label, 'B-001');
    const old = await tk(1);                              // A-004 (pemegang token lama)
    assert.equal((await pub.post('/api/admin/queue/reset', { confirm: true })).status, 401);
    assert.equal((await admin.post('/api/admin/queue/reset', {})).status, 400, 'wajib konfirmasi');
    const r = await admin.post('/api/admin/queue/reset', { confirm: true });
    assert.equal(r.status, 200);
    assert.ok(r.body.archived >= 5);
    const st = (await pub.get('/api/state')).body;
    assert.ok(st.counters.every((c) => !c.current), 'meja bebas');
    assert.equal((await pub.get('/api/ticket/' + old.token)).body.expired, true, 'nomor lama kedaluwarsa');
    assert.equal((await tk(1)).label, 'A-001', 'penomoran mulai lagi dari 1');
    assert.equal((await tk(2)).label, 'B-001');
    assert.deepEqual(await skipped(1), [], 'daftar dilewati ikut bersih');
    assert.equal((await admin.get('/api/admin/report')).body.categories.find((c) => c.prefix === 'A').total, 1, 'laporan hari ini mulai dari nol');
  });

  it('reset per kategori hanya memengaruhi kategori itu', async () => {
    await tk(1); // A-002
    const r = await admin.post('/api/admin/queue/reset', { confirm: true, categoryId: 2 });
    assert.equal(r.status, 200);
    assert.equal((await tk(2)).label, 'B-001', 'B mulai lagi');
    assert.equal((await tk(1)).label, 'A-003', 'A berlanjut');
    assert.equal((await admin.post('/api/admin/queue/reset', { confirm: true, categoryId: 9999 })).status, 404);
  });
});
