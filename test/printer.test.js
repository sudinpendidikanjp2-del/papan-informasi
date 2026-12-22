import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import { startServer, client, adminClient } from './helpers.js';
import { renderTicket, normalizeTemplate, toAscii, wrap, DEFAULT_TEMPLATE } from '../server/escpos.js';

const vars = { org: 'Dinas Pendidikan', category: 'Pelayanan Umum', number: 'A-012', date: '22/12/2026', time: '14:05', ahead: 3, eta: '9 menit', priority: '', url: 'http://x/antrian/abc' };
const has = (buf, bytes) => buf.indexOf(Buffer.from(bytes)) >= 0;

describe('encoder ESC/POS', () => {
  it('menyusun tiket: init, teks, QR raster, dan potong kertas', () => {
    const b = renderTicket(DEFAULT_TEMPLATE, vars, { width: 58, cut: true });
    assert.deepEqual([...b.subarray(0, 2)], [0x1b, 0x40], 'diawali ESC @');
    assert.ok(b.includes('A-012') && b.includes('Dinas Pendidikan') && b.includes('Pelayanan Umum'));
    assert.ok(has(b, [0x1d, 0x76, 0x30, 0x00]), 'bitmap QR (GS v 0)');
    assert.ok(has(b, [0x1d, 0x56, 66, 3]), 'potong sebagian');
    assert.ok(has(b, [0x1d, 0x21, 0x55]), 'nomor berukuran 6x');
    assert.ok(!b.includes('PRIORITAS'), 'blok {priority} kosong dilewati');
    assert.ok(renderTicket(DEFAULT_TEMPLATE, { ...vars, priority: 'PRIORITAS' }, {}).includes('PRIORITAS'));
  });

  it('tanpa potong: hanya maju kertas; QR bawaan printer memakai GS ( k', () => {
    const b = renderTicket([{ type: 'qr', text: '{url}', size: 5, mode: 'native', align: 'center' }], vars, { cut: false });
    assert.ok(!has(b, [0x1d, 0x56]));
    assert.ok(has(b, [0x1d, 0x28, 0x6b, 3, 0, 49, 81, 48]) && b.includes('http://x/antrian/abc'));
  });

  it('lebar kertas: QR raster tidak melebihi titik kertas dan teks dipatahkan sesuai kolom', () => {
    const big = renderTicket([{ type: 'qr', text: 'x'.repeat(120), size: 10, mode: 'raster', align: 'left' }], vars, { width: 58 });
    const i = big.indexOf(Buffer.from([0x1d, 0x76, 0x30, 0x00]));
    assert.ok(big[i + 4] + big[i + 5] * 256 <= 384 / 8, 'bytes per baris <= 48');
    assert.deepEqual(wrap('satu dua tiga empat lima', 10), ['satu dua', 'tiga empat', 'lima']);
    assert.deepEqual(wrap('abcdefghijklmnop', 6), ['abcdef', 'ghijkl', 'mnop']);
  });

  it('teks non-ASCII diubah aman; template tidak valid ditolak', () => {
    assert.equal(toAscii('Café “Ünïcode” — 日本'), 'Cafe "Unicode" - ??');
    assert.throws(() => normalizeTemplate('x'), /daftar/);
    assert.throws(() => normalizeTemplate([{ type: 'gambar' }]), /tidak dikenal/);
    assert.throws(() => normalizeTemplate(Array.from({ length: 41 }, () => ({ type: 'feed' }))), /maksimal/);
    const t = normalizeTemplate([{ type: 'text', text: 'a', size: 99, align: 'xx' }, { type: 'feed', lines: 99 }, { type: 'line', char: 'z' }]);
    assert.deepEqual(t, [{ type: 'text', text: 'a', size: 6, bold: false, align: 'center' }, { type: 'feed', lines: 10 }, { type: 'line', char: '-' }]);
  });
});

// Printer jaringan palsu: menampung byte yang diterima.
function fakePrinter() {
  const got = [];
  const srv = net.createServer((s) => { const c = []; s.on('data', (d) => c.push(d)); s.on('end', () => got.push(Buffer.concat(c))); s.on('error', () => {}); });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ got, port: srv.address().port, close: () => srv.close() })));
}

describe('API printer', () => {
  let srv, admin, fp;
  before(async () => { srv = await startServer(); admin = await adminClient(srv.base); fp = await fakePrinter(); });
  after(async () => { fp.close(); await srv.stop(); fs.rmSync(srv.dataDir, { recursive: true, force: true }); });
  const mk = (b) => admin.post('/api/admin/printers', b);
  let netId, webId;

  it('hanya admin yang mengelola printer; validasi koneksi', async () => {
    assert.equal((await client(srv.base).get('/api/admin/printers')).status, 401);
    assert.equal((await mk({ name: '', kind: 'network', host: '1.2.3.4' })).status, 400);
    assert.equal((await mk({ name: 'x', kind: 'wifi' })).status, 400);
    assert.equal((await mk({ name: 'x', kind: 'network', host: 'bukan host!' })).status, 400);
    assert.equal((await mk({ name: 'x', kind: 'network', host: '1.2.3.4', port: 70000 })).status, 400);
    assert.equal((await mk({ name: 'x', kind: 'usb', device: '/etc/passwd' })).status, 400);
    assert.equal((await mk({ name: 'x', kind: 'usb', device: '/dev/usb/lp0; id' })).status, 400);
    assert.equal((await mk({ name: 'USB', kind: 'usb', device: '/dev/usb/lp9', active: false })).status, 201);
    const r = await mk({ name: 'Kiosk LAN', kind: 'network', host: '127.0.0.1', port: fp.port, width: 80, isDefault: true });
    assert.equal(r.status, 201);
    netId = r.body.id;
    webId = (await mk({ name: 'Kiosk USB browser', kind: 'webusb' })).body.id;
  });

  it('daftar publik tidak membocorkan alamat; printer nonaktif tidak ditawarkan', async () => {
    const pub = (await client(srv.base).get('/api/printers')).body;
    assert.equal(pub.defaultId, netId);
    assert.deepEqual(pub.printers.map((p) => p.name).sort(), ['Kiosk LAN', 'Kiosk USB browser']);
    assert.ok(!JSON.stringify(pub).includes('127.0.0.1'));
    assert.ok(!('print_template' in (await client(srv.base).get('/api/settings')).body));
  });

  it('kiosk mengambil nomor: server mengirim ESC/POS ke printer jaringan', async () => {
    const r = await client(srv.base).post('/api/tickets', { categoryId: 1, printerId: netId });
    assert.equal(r.status, 201);
    assert.deepEqual({ ok: r.body.print.ok, mode: r.body.print.mode }, { ok: true, mode: 'server' });
    assert.equal(fp.got.length, 1);
    const b = fp.got[0];
    assert.ok(b.includes(r.body.label), 'label ' + r.body.label + ' tercetak');
    assert.ok(has(b, [0x1d, 0x76, 0x30, 0x00]) && has(b, [0x1d, 0x56, 66, 3]));
    assert.ok(b.length > 500, 'QR raster ikut terkirim (' + b.length + ' byte)');
  });

  it('printer mati: nomor tetap terbit, galat dilaporkan; tanpa printerId tidak mencetak', async () => {
    const dead = (await mk({ name: 'Mati', kind: 'network', host: '127.0.0.1', port: 1 })).body.id;
    const r = await client(srv.base).post('/api/tickets', { categoryId: 1, printerId: dead });
    assert.equal(r.status, 201);
    assert.ok(r.body.label && r.body.token);
    assert.equal(r.body.print.ok, false);
    assert.match(r.body.print.error, /menolak|terjangkau|timeout/i);
    const n = fp.got.length;
    const plain = await client(srv.base).post('/api/tickets', { categoryId: 1 });
    assert.equal(plain.body.print, undefined);
    assert.equal(fp.got.length, n);
    const ghost = await client(srv.base).post('/api/tickets', { categoryId: 1, printerId: 9999 });
    assert.equal(ghost.status, 201);
    assert.equal(ghost.body.print.ok, false);
  });

  it('printer browser: server mengembalikan byte base64 untuk dikirim kiosk', async () => {
    const r = await client(srv.base).post('/api/tickets', { categoryId: 1, printerId: webId });
    assert.equal(r.body.print.mode, 'browser');
    assert.equal(r.body.print.kind, 'webusb');
    const b = Buffer.from(r.body.print.data, 'base64');
    assert.ok(b.includes(r.body.label) && b[0] === 0x1b && b[1] === 0x40);
  });

  it('cetak ulang lewat token, uji cetak admin, dan template yang dapat diubah', async () => {
    const t = (await client(srv.base).post('/api/tickets', { categoryId: 1 })).body;
    const n = fp.got.length;
    const re = await client(srv.base).post(`/api/ticket/${t.token}/print`, { printerId: netId });
    assert.equal(re.body.ok, true);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(fp.got.length, n + 1);
    assert.ok(fp.got.at(-1).includes(t.label));
    assert.equal((await client(srv.base).post('/api/ticket/' + 'f'.repeat(24) + '/print', { printerId: netId })).status, 404);

    const test = await admin.post(`/api/admin/printers/${netId}/test`);
    assert.equal(test.body.ok, true);
    assert.ok(fp.got.at(-1).includes('A-001'));

    const put = await admin.put('/api/admin/print/template', { template: [{ type: 'text', text: 'NOMOR {number} / {category}', size: 3, bold: true, align: 'left' }] });
    assert.equal(put.status, 200);
    const t2 = (await client(srv.base).post('/api/tickets', { categoryId: 1, printerId: netId })).body;
    assert.ok(fp.got.at(-1).includes('NOMOR ' + t2.label), 'template baru dipakai');
    assert.ok(!fp.got.at(-1).includes(Buffer.from([0x1d, 0x76, 0x30])), 'tanpa QR bila tidak ada di template');
    assert.equal((await admin.put('/api/admin/print/template', { template: [{ type: 'x' }] })).status, 400);
    assert.equal((await admin.get('/api/admin/print/template')).body.template.length, 1);
    await admin.del('/api/admin/print/template');
    assert.equal((await admin.get('/api/admin/print/template')).body.template.length, DEFAULT_TEMPLATE.length);
  });

  it('printer nonaktif/dihapus: tidak mencetak; default berpindah', async () => {
    await admin.put('/api/admin/printers/' + netId, { name: 'Kiosk LAN', kind: 'network', host: '127.0.0.1', port: fp.port, active: false });
    const r = await client(srv.base).post('/api/tickets', { categoryId: 1, printerId: netId });
    assert.equal(r.body.print.ok, false);
    assert.equal((await client(srv.base).get('/api/printers')).body.defaultId, webId, 'default beralih ke printer aktif pertama');
    assert.equal((await admin.del('/api/admin/printers/' + netId)).status, 200);
  });
});
