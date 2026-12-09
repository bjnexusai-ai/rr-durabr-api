// Real migrations through testlib/d1shim.mjs; Reelo is faked.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { makeD1, SKIP } from './_db.mjs';
import { createOrder, newStatusToken } from '../src/orderstore.js';
import { markPaid } from '../src/orderstate.js';
import { makeRistaPusher } from '../src/ristapush.js';
import { runLoyaltyEarn, earnEnabled, MAX_EARN_TRIES } from '../src/loyaltyearn.js';

async function order(db, { method = 'payu', confirm = true, phone = '9876543210' } = {}) {
  const t = await newStatusToken();
  const r = await createOrder(db, { branch: 'moghalrajpuram', slotAt: new Date(Date.now() + 3600e3).toISOString(), method, items: [{ ristaItemId: 'r1', name: 'Biryani', qty: 2, unitPaise: 25000 }],
    subtotalPaise: 50000, taxPaise: 2500, totalPaise: 52500, phone, name: 'Asha', statusTokenHash: t.hash, consents: [{ kind: 'terms', granted: true, wordingVersion: 'v1' }], maxOpen: 99, codMaxPaise: 100000 });
  assert.equal(r.ok, true, JSON.stringify(r));
  if (method === 'payu') await markPaid(db, { orderId: r.orderId, txnid: r.orderId, payuRef: 'p', amountPaise: 52500, actor: 'payu_callback' });
  if (confirm) await makeRistaPusher({ sendSale: async () => ({ ok: true }) }).pushToRista({ DB: db }, { orderId: r.orderId });
  return r.orderId;
}
const ENV = (db, extra) => ({ DB: db, LOYALTY_PROVIDER: 'reelo', LOYALTY_EARN_LIVE: 'true', REELO_DOMAIN: 'https://reelo.test', REELO_VENDOR_ID: 'v', REELO_MR_MERCHANT_ID: 'm', REELO_MR_CUSTOMER_KEY: 'k', ...extra });
const reelo = (status, body) => { const calls = []; const f = async (u, o) => { calls.push({ u, body: JSON.parse(o.body) }); return { ok: status < 300, status, text: async () => JSON.stringify(body) }; }; f.calls = calls; return f; };
const row = (db, id) => db.prepare('SELECT status, attempts, last_error FROM loyalty_events WHERE order_id = ?').bind(id).first();
const later = (min) => new Date(Date.now() + min * 60000);

test('off by default, and test orders never earn on a live host', () => {
  assert.equal(earnEnabled({}), false);
  assert.equal(earnEnabled({ LOYALTY_PROVIDER: 'reelo' }), false);
  assert.equal(earnEnabled(ENV(null)), true);
  assert.equal(earnEnabled(ENV(null, { RISTA_PUSH_TEST: 'true', REELO_DOMAIN: 'https://capture.reelo.io' })), false);
  assert.equal(earnEnabled(ENV(null, { RISTA_PUSH_TEST: 'true', REELO_DOMAIN: 'https://capture-dev.reelo.io' })), true);
});

describe('earning on the real migrations', { skip: SKIP }, () => {
  test('a confirmed paid order is sent once, in rupees, with a plain mobile', async () => {
    const db = makeD1(), id = await order(db), f = reelo(200, { status_code: 200 });
    assert.deepEqual(await runLoyaltyEarn(ENV(db), { fetchImpl: f }), { sent: 1, retry: 0, failed: 0 });
    assert.deepEqual(await runLoyaltyEarn(ENV(db), { fetchImpl: f, now: later(60) }), { sent: 0, retry: 0, failed: 0 });
    assert.equal(f.calls.length, 1);
    const b = f.calls[0].body;
    assert.equal(b.customer.mobile, '9876543210'); assert.equal(b.transaction.id, id);
    assert.equal(b.transaction.amount, 525); assert.equal(b.transaction.gross_amount, 500);
    assert.deepEqual(b.transaction.items, [{ id: 'r1', name: 'Biryani', rate: 250, quantity: 2, subtotal: 500 }]);
    assert.equal((await row(db, id)).status, 'SENT');
  });
  test('pay-at-pickup, unconfirmed and switched-off runs send nothing', async () => {
    const db = makeD1(), f = reelo(200, {});
    await order(db, { method: 'cod' }); await order(db, { confirm: false, phone: '9876543211' });
    await runLoyaltyEarn(ENV(db), { fetchImpl: f });
    await order(db, { phone: '9876543212' }); await runLoyaltyEarn(ENV(db, { LOYALTY_EARN_LIVE: 'false' }), { fetchImpl: f });
    assert.equal(f.calls.length, 0);
  });
  test('Reelo down: waits, retries, gives up after 5 tries', async () => {
    const db = makeD1(), id = await order(db), f = reelo(503, {});
    assert.equal((await runLoyaltyEarn(ENV(db), { fetchImpl: f })).retry, 1);
    await runLoyaltyEarn(ENV(db), { fetchImpl: f, now: later(5) });
    assert.equal(f.calls.length, 1);
    for (const m of [11, 40, 100, 200]) await runLoyaltyEarn(ENV(db), { fetchImpl: f, now: later(m) });
    assert.equal(f.calls.length, MAX_EARN_TRIES);
    assert.deepEqual(await row(db, id), { status: 'FAILED', attempts: 5, last_error: 'down' });
  });
  test('a refusal fails at once; "already exists" counts as sent', async () => {
    let db = makeD1(), id = await order(db);
    await runLoyaltyEarn(ENV(db), { fetchImpl: reelo(400, { message: 'Invalid mobile number' }) });
    assert.deepEqual(await row(db, id), { status: 'FAILED', attempts: 1, last_error: 'rejected' });
    db = makeD1(); id = await order(db);
    await runLoyaltyEarn(ENV(db), { fetchImpl: reelo(400, { message: 'Transaction already exists' }) });
    assert.equal((await row(db, id)).status, 'SENT');
  });
});
