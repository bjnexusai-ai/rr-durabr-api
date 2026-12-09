// RR Durbar: Reelo POS integration adapter (server side only; runs in the API Worker, NEVER in the browser).
// All 10 endpoints of Reelo's POS Integration reference (read 9 Dec 2026). Amounts are in RUPEES (orders table is paise: convert first).
// Bill methods are NOT called by checkout: confirm first that Rista does not already send bills to Reelo (double points).
// No automatic retries here. Retrying captureBill with the SAME transaction id is safe (duplicate = already captured).
//
// config = { domain, vendorId, branches: { <branchCode>: { merchantId, customerKey } }, timeoutMs?, fetchImpl?, authPhoneField?,
//            billPhoneFormat? ('plain' default, confirmed on staging 9 Dec: a '91' bill returned 200 but added no points), paymentAuthKey? (payment types only) }
// Secrets (merchantId, customerKey) come from Worker secrets or env, never from source or the browser.

export class ReeloError extends Error {
  constructor(code, message, status) { super(message); this.name = 'ReeloError'; this.code = code; this.status = status || 0; this.correlationId = ''; }
}
// code: 'not_configured' | 'bad_phone' | 'down' | 'rejected' | 'bad_response' | 'bad_request'
// 'down' and 'bad_response' = show "Rewards unavailable, you can still order". 'rejected' = Reelo said no (wrong OTP, reward used, etc).

export function normalizePhone(input) {
  let d = String(input == null ? '' : input).replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  if (!/^[6-9]\d{9}$/.test(d)) throw new ReeloError('bad_phone', 'Enter a valid 10-digit mobile number.');
  return d;   // valid mobile number without any country code prefix (Reelo docs)
}

// Reelo order_time: 'YYYY-MM-DD HH:MM:SS' in India time.
export function reeloTime(ms) { return new Date(ms + 19800000).toISOString().slice(0, 19).replace('T', ' '); }

const need = (obj, keys, what) => {
  for (const k of keys) if (!obj || obj[k] === undefined || obj[k] === null || obj[k] === '') throw new ReeloError('bad_request', `${what}.${k} is required.`);
};

export function createReelo(config) {
  const cfg = Object.assign({ timeoutMs: 8000, authPhoneField: 'customer_mobile', billPhoneFormat: 'plain' }, config || {});
  const doFetch = cfg.fetchImpl || ((...a) => fetch(...a));

  function branch(code) {
    const b = cfg.branches && cfg.branches[code];
    if (!cfg.domain || !cfg.vendorId || !b || !b.merchantId || !b.customerKey)
      throw new ReeloError('not_configured', 'Rewards are not set up for this outlet.');
    return b;
  }
  const url = (path) => `${String(cfg.domain).replace(/\/+$/, '')}/v1/pos/integrations/${encodeURIComponent(cfg.vendorId)}${path}`;

  async function call(path, body, method = 'POST', headers = {}) {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), cfg.timeoutMs);
    let res, text;
    try {
      res = await doFetch(url(path), { method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body), signal: ctl.signal });
      text = await res.text();
    } catch (e) {
      throw new ReeloError('down', 'Reelo did not respond.');               // no URL, no body: nothing sensitive in the message
    } finally { clearTimeout(t); }
    let json = null;
    if (text && text.trim()) { try { json = JSON.parse(text); } catch (e) { if (res.ok) throw new ReeloError('bad_response', 'Reelo sent an unreadable answer.', res.status); } }
    // Reelo puts the reason in different places: response.message, message, response.points_value (not enough points), error (bad JSON).
    const inner = json && json.response;
    const why = (inner && (inner.message || (typeof inner.points_value === 'string' && inner.points_value))) || (json && (json.message || json.error)) || 'Reelo refused the request.';
    const fail = (code, message, status) => { const e = new ReeloError(code, message, status); e.correlationId = String((json && (json.correlationId || (inner && inner.correlationId))) || ''); return e; };
    if (res.status >= 500) throw fail('down', 'Reelo is having trouble.', res.status);
    if (!res.ok) throw fail('rejected', why, res.status);
    // Reelo wraps results as { status_code, response }. A 200 HTTP with another status_code inside is a refusal.
    if (json && json.status_code && Number(json.status_code) !== 200)
      throw fail(Number(json.status_code) >= 500 ? 'down' : 'rejected', Number(json.status_code) >= 500 ? 'Reelo is having trouble.' : why, Number(json.status_code));
    return json;   // may be null (Redeem Points returns no body)
  }

  const ids = (outlet) => { const b = branch(outlet); return { b, base: { customer_key: b.customerKey, merchant_id: b.merchantId } }; };
  const idFields = (outlet, phone) => {
    const b = branch(outlet), p = normalizePhone(phone);
    return { b, p, base: { customer_key: b.customerKey, merchant_id: b.merchantId } };
  };
  const phoneFields = (p) => cfg.authPhoneField === 'both' ? { customer_mobile: p, phone: p } : { [cfg.authPhoneField]: p };

  return {
    // POST /rewards/customer
    async lookup(outlet, phone, extra) {
      const { p, base } = idFields(outlet, phone);
      const body = Object.assign({}, base, { customer_mobile: Number(p) });
      if (extra && extra.tableNumber) body.table_number = String(extra.tableNumber);
      if (extra && extra.people) body.number_of_people = String(extra.people);
      const j = await call('/rewards/customer', body);
      const r = j && j.response;
      if (!r || typeof r !== 'object') throw new ReeloError('bad_response', 'Reelo sent an unexpected answer.');
      return normalizeLoyalty(r);
    },
    // POST /points/authenticate  (Reelo texts an OTP to the customer). Give a couponCode (tier based) or points (cashback) or walletCredits (membership).
    async sendRedeemOtp(outlet, phone, what) {
      const { p, base } = idFields(outlet, phone);
      const w = what || {};
      if (!w.couponCode && !w.points && !w.walletCredits) throw new ReeloError('rejected', 'Choose a reward or points to redeem.');
      const body = Object.assign({}, base, phoneFields(p));
      if (w.couponCode) body.coupon_code = String(w.couponCode);
      if (w.points) body.points = Number(w.points);
      if (w.walletCredits) body.wallet_credits = String(w.walletCredits);
      const j = await call('/points/authenticate', body);
      return { sent: true, pointsValue: j && j.response ? Number(j.response.points_value || 0) : 0 };
    },
    // POST /redeem/coupon. Consumes the reward immediately on success.
    async redeemCoupon(outlet, phone, couponCode, otp) {
      const { p, base } = idFields(outlet, phone);
      if (!couponCode || !/^\d{3,8}$/.test(String(otp || ''))) throw new ReeloError('rejected', 'Enter the code Reelo sent.');
      const j = await call('/redeem/coupon', Object.assign({}, base, { customer_mobile: p, coupon_code: String(couponCode), otp: String(otp) }));
      return { redeemed: true, message: (j && j.response && j.response.message) || 'Coupon redeemed.' };
    },
    // POST /redeem/points. Reelo returns NO body: success means a 2xx and nothing else, so always re-run lookup() to confirm the new balance.
    async redeemPoints(outlet, phone, points, otp, walletCredits) {
      const { p, base } = idFields(outlet, phone);
      if (!(Number(points) > 0) || !/^\d{3,8}$/.test(String(otp || ''))) throw new ReeloError('rejected', 'Enter points and the code Reelo sent.');
      const body = Object.assign({}, base, { customer_mobile: p, points: Number(points), otp: String(otp) });
      if (walletCredits) body.wallet_credits = String(walletCredits);
      await call('/redeem/points', body);
      return { redeemed: true, confirmWithLookup: true };
    },
    // POST /bill/customer. Awards points. bill = { customer: { mobile, name?, email?, dob?, anniversary_date? }, transaction: {...} }
    async captureBill(outlet, bill) {
      const c = (bill && bill.customer) || {}, t = bill && bill.transaction;
      const { p, base } = idFields(outlet, c.mobile);
      need(t, ['id', 'number', 'type', 'payment_type', 'gross_amount', 'net_amount', 'amount', 'order_time', 'order_from'], 'transaction');
      const r = t.redemption;
      if (r && r.reward_id && r.redeemed_amount) throw new ReeloError('bad_request', 'A bill takes a coupon or cashback, not both.');
      const mobile = cfg.billPhoneFormat === '91' ? `91${p}` : p;
      try {
        await call('/bill/customer', Object.assign({}, base, { customer: { ...c, mobile }, transaction: t }));
      } catch (e) {
        if (e.code === 'rejected' && /transaction already exists/i.test(e.message)) return { captured: true, duplicate: true };
        throw e;
      }
      return { captured: true, duplicate: false };
    },
    // PATCH /update-bill. transaction.id must be the one sent to captureBill.
    async editBill(outlet, transaction) {
      const { base } = ids(outlet);
      need(transaction, ['id', 'type', 'payment_type', 'gross_amount', 'net_amount', 'order_time'], 'transaction');
      await call('/update-bill', Object.assign({}, base, { transaction }), 'PATCH');
      return { updated: true };
    },
    // POST /revert-points. Cancels the whole bill and its points.
    async revertPoints(outlet, transactionId) {
      const { base } = ids(outlet);
      need({ transaction_id: transactionId }, ['transaction_id'], 'bill');
      await call('/revert-points', Object.assign({ transaction_id: String(transactionId) }, base));
      return { reverted: true };
    },
    // POST /sale-return (refund). The docs list no customer_key for this one.
    async saleReturn(outlet, phone, transaction) {
      const { p, base } = idFields(outlet, phone);
      need(transaction, ['id', 'reference_transaction_id', 'refund_type', 'gross_amount', 'net_amount', 'amount', 'order_time'], 'transaction');
      await call('/sale-return', { customer_mobile: p, merchant_id: base.merchant_id, transaction: { ...transaction, order_type: 'sale_return' } });
      return { returned: true };
    },
    // POST /menu. Send the FULL menu: Reelo replaces what it has.
    async pushMenu(outlet, items) {
      const { base } = ids(outlet);
      if (!Array.isArray(items) || !items.length) throw new ReeloError('bad_request', 'Send the full menu, never an empty list.');
      const seen = new Set();
      const list = items.map((i) => {
        need(i, ['id', 'name'], 'item');
        const id = String(i.id), price = Number(i.price || 0);
        if (seen.has(id) || !Number.isFinite(price) || price < 0) throw new ReeloError('bad_request', 'Menu has a repeated id or a bad price.');
        seen.add(id);
        return { id, name: String(i.name), category_id: String(i.category_id || ''), category: String(i.category || ''), price: price.toFixed(4) };
      });
      await call('/menu', Object.assign({}, base, { items: list }));
      return { pushed: list.length };
    },
    // PATCH /payment-types. Needs the extra auth-key Reelo gives at onboarding.
    async pushPaymentTypes(outlet, paymentTypes) {
      const { base } = ids(outlet);
      if (!cfg.paymentAuthKey) throw new ReeloError('not_configured', 'Reelo auth-key is not set.');
      if (!Array.isArray(paymentTypes) || !paymentTypes.length) throw new ReeloError('bad_request', 'paymentTypes is required.');
      await call('/payment-types', Object.assign({}, base, { payment_types: paymentTypes }), 'PATCH', { 'auth-key': cfg.paymentAuthKey });
      return { pushed: paymentTypes.length };
    }
  };
}

// Reelo response -> one stable shape for the checkout. Unknown fields are ignored, missing ones get safe defaults.
export function normalizeLoyalty(r) {
  const num = (v) => (v === '' || v == null || isNaN(Number(v))) ? 0 : Number(v);
  const m = r.membership || {};
  const cb = r.cashback_redemption || {};
  return {
    balance: num(r.loyalty_points),
    allowRedemptionToday: r.allow_redemption_today === true || r.allow_redemption_today === 'true',
    cashback: { active: cb.active === true || cb.active === 'true', percentage: num(cb.percentage), fixed: num(cb.fixed),
                minBill: num(r.min_bill_for_redemption), redeemablePoints: num(r.total_redeemable_points), capPercentOfBill: num(r.redemption_cap_on_max_bill_percentage) },
    membership: { active: m.active === true || m.active === 'true', type: m.type || '', walletCredits: num(m.wallet_credits),
                  minBill: num(m.min_bill_for_redemption_membership), redeemablePoints: num(m.total_redeemable_points_membership), capPercentOfBill: num(m.redemption_cap_on_max_bill_percentage_membership) },
    coupons: (Array.isArray(r.coupons) ? r.coupons : []).map((c) => {
      const extra = {}; (c.extra_fields || []).forEach((f) => { if (f && f.name) extra[f.name] = f.value; });
      return { code: String(c.coupon_code || ''), name: String(c.coupon_name || ''), on: c.discount_on === 'item' ? 'item' : 'bill',
               type: c.discount_type === 'fixed' ? 'fixed' : 'percentage', value: num(c.discount_value), maxDiscount: num(c.max_discount),
               minBill: num(c.min_bill_amount_for_redemption), special: c.special_offer === true, pointsCost: num(extra['Points Value']),
               rewardType: extra['Reward Type'] || '', products: (c.products || []).map((p) => ({ id: String(p._id), qty: num(p.quantity) || 1 })) };
    }).filter((c) => c.code)
  };
}
