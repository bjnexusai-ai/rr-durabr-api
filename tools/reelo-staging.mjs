// Manual Reelo STAGING test. Run from the repo root:  node tools/reelo-staging.mjs <step>
// Steps: lookup | capture | otp <points> | redeem <points> <otp> | revert <transactionId>
// Env: REELO_VENDOR_ID, REELO_MERCHANT_ID, TEST_MOBILE (your own phone). Optional: REELO_CUSTOMER_KEY, REELO_DOMAIN, REELO_BILL_PHONE=91
import { createReelo, reeloTime } from '../src/reelo.js';

const e = process.env, [step, a, b] = process.argv.slice(2);
const domain = e.REELO_DOMAIN || 'https://capture-dev.reelo.io';
if (!/^https:\/\/(capture-dev|dev\.api)\.reelo\.io\/?$/.test(domain)) throw new Error('Staging hosts only.');
for (const k of ['REELO_VENDOR_ID', 'REELO_MERCHANT_ID', 'TEST_MOBILE']) if (!e[k]) throw new Error(`Set ${k}`);

const reelo = createReelo({
  domain, vendorId: e.REELO_VENDOR_ID, billPhoneFormat: e.REELO_BILL_PHONE || 'plain',
  branches: { test: { merchantId: e.REELO_MERCHANT_ID, customerKey: e.REELO_CUSTOMER_KEY || 'rr-durbar-main' } },
  fetchImpl: async (url, opts) => {            // print exactly what Reelo answered
    const res = await fetch(url, opts), text = await res.text();
    console.log(`${opts.method} ${new URL(url).pathname.split('/').slice(5).join('/')} -> HTTP ${res.status}\n${text}`);
    return { ok: res.ok, status: res.status, text: async () => text };
  }
});
const m = e.TEST_MOBILE, id = `RR-${Date.now()}`;          // same shape as a website order id
const steps = {
  lookup: () => reelo.lookup('test', m),
  capture: () => reelo.captureBill('test', { customer: { mobile: m, name: 'Test' }, transaction: {
    id, number: id.slice(-6), type: 'take_away', payment_type: 'UPI', gross_amount: 500, net_amount: 525, amount: 525,
    order_time: reeloTime(Date.now()), order_from: 'own_website', items: [] } }).then((r) => ({ ...r, transactionId: id })),
  otp: () => reelo.sendRedeemOtp('test', m, { points: Number(a) }),
  redeem: () => reelo.redeemPoints('test', m, Number(a), b),
  revert: () => reelo.revertPoints('test', a)
};
if (!steps[step]) throw new Error('Steps: ' + Object.keys(steps).join(' | '));
try { console.log('RESULT', JSON.stringify(await steps[step](), null, 2)); }
catch (err) { console.log('FAILED', err.code, err.status, err.message, err.correlationId || ''); process.exitCode = 1; }
