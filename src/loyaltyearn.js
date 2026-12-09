// RR Durbar: send paid website orders to Reelo (Capture Bill) so the customer earns points. Runs in the 10-minute cron.
// OFF unless LOYALTY_PROVIDER=reelo AND LOYALTY_EARN_LIVE=true. Switch on only after confirming Rista does not already send bills to Reelo.
//  - Only online (PayU) orders that Rista accepted (CONFIRMED) in the last 24 hours. Pay-at-pickup earns nothing (contract v1.1).
//  - One loyalty_events row per order (UNIQUE), claimed before sending; the order id is Reelo's transaction id, so a retry cannot double credit.
//  - Reelo down: tried again after 10, 20, 40, 80 minutes (5 tries). Refused: FAILED at once. Failures are logged for the owner.
//  - NOT handled: a refund after CONFIRMED. Reverse those points by hand (Reelo dashboard or revertPoints).
import { createReelo, reeloTime } from './reelo.js';
import { reeloConfig } from './loyalty.js';

export const MAX_EARN_TRIES = 5;
const truthy = (v) => /^(1|true|yes|on)$/i.test(String(v ?? '').trim());
const rupees = (paise) => paise / 100;

export function earnEnabled(env) {
  if (String(env.LOYALTY_PROVIDER || '').toLowerCase() !== 'reelo' || !truthy(env.LOYALTY_EARN_LIVE)) return false;
  // Staff test orders ("DO NOT PREPARE") must never earn real points.
  return !truthy(env.RISTA_PUSH_TEST) || /\/\/(capture-dev|dev\.api)\.reelo\.io/.test(String(env.REELO_DOMAIN || ''));
}

export function buildBill(o, items) {
  return {
    customer: { mobile: o.phone, name: o.name || 'Guest' },
    transaction: {
      id: o.id, number: o.id, type: 'take_away', payment_type: 'Online', order_from: 'own_website',
      order_time: reeloTime(Date.parse(o.confirmed_at)),
      gross_amount: rupees(o.subtotal_paise), net_amount: rupees(o.total_paise), amount: rupees(o.total_paise),
      taxes: o.tax_paise ? [{ name: 'GST', amount: rupees(o.tax_paise) }] : [],
      charges: o.charges_paise ? [{ name: 'Charges', amount: rupees(o.charges_paise) }] : [],
      items: items.map((i) => ({ id: i.rista_item_id, name: i.name, rate: rupees(i.unit_paise), quantity: i.qty, subtotal: rupees(i.line_paise) })),
    },
  };
}

export async function runLoyaltyEarn(env, { fetchImpl, now = new Date(), batch = 20 } = {}) {
  const out = { sent: 0, retry: 0, failed: 0 };
  if (!env.DB || !earnEnabled(env)) return out;
  const db = env.DB, cfg = reeloConfig(env), outlets = Object.keys(cfg.branches);
  if (!cfg.domain || !cfg.vendorId || !outlets.length) return out;     // not set up: queue nothing, lose nothing
  const reelo = createReelo({ ...cfg, ...(fetchImpl ? { fetchImpl } : {}) });
  const marks = outlets.map(() => '?').join(',');

  await db.prepare(`INSERT OR IGNORE INTO loyalty_events (order_id, customer_id, kind, points)
    SELECT id, customer_id, 'earn', 0 FROM orders
    WHERE method = 'payu' AND state = 'CONFIRMED' AND confirmed_at >= ? AND branch IN (${marks})`)
    .bind(new Date(now.getTime() - 24 * 3600e3).toISOString(), ...outlets).run();

  const due = (await db.prepare(`SELECT e.id AS event_id, e.attempts, o.id, o.branch, o.confirmed_at, o.subtotal_paise, o.tax_paise, o.charges_paise, o.total_paise, c.name, c.phone
    FROM loyalty_events e JOIN orders o ON o.id = e.order_id JOIN customers c ON c.id = e.customer_id
    WHERE e.kind = 'earn' AND e.status = 'PENDING' AND o.state = 'CONFIRMED' AND (e.next_attempt_at IS NULL OR e.next_attempt_at <= ?)
    ORDER BY e.id LIMIT ?`).bind(now.toISOString(), batch).all()).results || [];

  for (const o of due) {
    const attempt = o.attempts + 1;
    const next = new Date(now.getTime() + 10 * 2 ** (attempt - 1) * 60000).toISOString();
    const claim = await db.prepare("UPDATE loyalty_events SET attempts = ?, next_attempt_at = ? WHERE id = ? AND attempts = ? AND status = 'PENDING'")
      .bind(attempt, next, o.event_id, o.attempts).run();
    if (claim.meta.changes !== 1) continue;                            // another run has it
    try {
      const items = (await db.prepare('SELECT rista_item_id, name, qty, unit_paise, line_paise FROM order_items WHERE order_id = ? ORDER BY rowid').bind(o.id).all()).results || [];
      await reelo.captureBill(o.branch, buildBill(o, items));
      await db.prepare("UPDATE loyalty_events SET status = 'SENT', sent_at = ?, provider_ref = ?, last_error = NULL WHERE id = ?").bind(now.toISOString(), o.id, o.event_id).run();
      out.sent++;
    } catch (e) {
      const code = (e && e.code) || 'error';                           // code only, never provider text
      const final = ['rejected', 'bad_request', 'bad_phone'].includes(code) || attempt >= MAX_EARN_TRIES;
      await db.prepare('UPDATE loyalty_events SET status = ?, last_error = ? WHERE id = ?').bind(final ? 'FAILED' : 'PENDING', code, o.event_id).run();
      if (final) { out.failed++; console.error('OWNER ALERT loyalty_not_credited', o.id, code); } else out.retry++;
    }
  }
  return out;
}
