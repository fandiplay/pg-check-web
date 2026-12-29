import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

// Synthetic static QRIS (not a real merchant payload) for tests only,
// assembled as TLV so every length field is correct by construction.
import { crc16, toDynamicQris, verifyCrc, parseTlv } from './qris.js';
const tlv = (tag, value) => tag + String(value.length).padStart(2, '0') + value;
const merchant = tlv('00', 'ID.CO.EXAMPLE.WWW') + tlv('01', '93600000000000000002') + tlv('03', 'UMI');
const STATIC = tlv('00', '01') + tlv('01', '11') + tlv('26', merchant)
  + tlv('52', '5414') + tlv('53', '360') + tlv('58', 'ID')
  + tlv('59', 'EXAMPLE') + tlv('60', 'JAKARTA') + tlv('61', '10110')
  + tlv('62', tlv('07', 'A01')) + '6304';
const staticFull = STATIC + crc16(STATIC);
assert.ok(verifyCrc(staticFull));

const dyn = toDynamicQris(staticFull, 10123);
assert.ok(verifyCrc(dyn), 'dynamic CRC must validate');
const tags = Object.fromEntries(parseTlv(dyn).map((t) => [t.tag, t.value]));
assert.equal(tags['01'], '12', 'point of initiation must become dynamic');
assert.equal(tags['54'], '10123', 'amount tag must carry the exact total');
assert.equal(tags['58'], 'ID');
console.log('qris dynamic conversion OK');

// Server flow with a stub QRIS image API + HMAC secret.
process.env.STATIC_QRIS = staticFull;
process.env.WEBHOOK_SECRET = 'test-secret';
process.env.DATA_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pg-')), 'orders.json');
process.env.QRIS_API_URL = 'http://127.0.0.1:9/unreachable'; // image best-effort
const { default: server } = await import('./server.js');
await new Promise((r) => server.listen(0, r));
const base = `http://127.0.0.1:${server.address().port}`;

const order = await (await fetch(`${base}/api/orders`, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ base_amount: 10000, order_id: 'TEST-1', product: 'Tes' }),
})).json();
assert.equal(order.status, 'pending');
assert.ok(order.total > 10000 && order.total <= 10999);
assert.ok(verifyCrc(order.qris_payload));
assert.equal(Object.fromEntries(parseTlv(order.qris_payload).map((t) => [t.tag, t.value]))['54'], String(order.total));
console.log('order total (base+unique):', order.total);

const sign = (obj) => {
  const raw = JSON.stringify(obj);
  return { raw, sig: crypto.createHmac('sha256', 'test-secret').update(raw).digest('hex') };
};
const post = async (obj, sig) => (await fetch(`${base}/api/webhook/notification`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(sig ? { 'x-signature': sig } : {}) },
  body: typeof obj === 'string' ? obj : JSON.stringify(obj),
})).json();

// No signature -> rejected.
let r = await post({ package: 'id.dana', text: `Kamu menerima Rp${order.total.toLocaleString('id-ID')}` });
assert.equal(r.error, 'bad signature');

// Wrong amount -> no match.
let s = sign({ package: 'id.dana', text: 'Kamu menerima Rp10.000 dari Budi' });
r = await post(s.raw, s.sig);
assert.equal(r.matched, false);

// Fake app with right amount -> ignored.
s = sign({ package: 'com.fake.app', text: `Kamu menerima Rp${order.total.toLocaleString('id-ID')} dari Budi` });
r = await post(s.raw, s.sig);
assert.equal(r.matched, false);

// Real wallet notification, exact total -> paid.
s = sign({ package: 'id.dana', text: `Kamu menerima Rp${order.total.toLocaleString('id-ID')} dari Budi` });
r = await post(s.raw, s.sig);
assert.deepEqual([r.matched, r.status], [true, 'paid']);

// Duplicate forward -> deduped.
r = await post(s.raw, s.sig);
assert.equal(r.matched, false);

const final = await (await fetch(`${base}/api/orders/TEST-1`)).json();
assert.equal(final.status, 'paid');
// GoBiz polling normalization: gross_amount is in sen.
const { normalizeTransactions, normalizePhone } = await import('./gobiz.js');
assert.equal(normalizePhone('0812-3456-789'), '8123456789');
assert.equal(normalizePhone('+628123456789'), '8123456789');
const txs = normalizeTransactions({ transactions: [
  { id: 'tx1', gross_amount: 1023400, transaction_time: '2026-12-29T05:00:00.000Z', status: 'SETTLEMENT', payment_type: 'QRIS' },
  { id: 'tx2', gross_amount: 0, transaction_time: '2026-12-29T05:01:00.000Z' },
]});
assert.equal(txs.length, 1);
assert.equal(txs[0].amount, 10234);
assert.equal(txs[0].id, 'tx1');

console.log('ALL TESTS PASSED');
server.close();
