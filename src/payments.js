// Mock payment provider + webhook. Signature: X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>.
// Events older than 5 minutes are rejected (replay window); each event id is processed once.
const crypto = require('node:crypto');
const { db } = require('./db');
const orders = require('./orders');
const { ApiError } = require('./errors');

const SECRET = process.env.PAYMENT_WEBHOOK_SECRET;
const TOLERANCE_S = 300;
const sign = (raw, t = Math.floor(Date.now() / 1000)) => `t=${t},v1=${crypto.createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex')}`;

const verify = (raw, header) => {
  const parts = Object.fromEntries(String(header || '').split(',').map((p) => p.trim().split('=')));
  const t = Number(parts.t);
  if (!t || !parts.v1) throw new ApiError(401, 'BAD_SIGNATURE', 'Missing or malformed X-Signature');
  const expected = crypto.createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex');
  const ok = parts.v1.length === expected.length && crypto.timingSafeEqual(Buffer.from(parts.v1), Buffer.from(expected));
  if (!ok) throw new ApiError(401, 'BAD_SIGNATURE', 'Signature does not match');
  if (Math.abs(Date.now() / 1000 - t) > TOLERANCE_S) throw new ApiError(401, 'STALE_EVENT', 'Event timestamp outside the 5 minute window');
};

// Returns { processed, duplicate }.
const handleWebhook = (raw, header) => {
  verify(raw, header);
  let event; try { event = JSON.parse(raw); } catch { throw new ApiError(400, 'BAD_JSON', 'Body is not JSON'); }
  if (!event.id || !event.type || !event.data?.order_id) throw new ApiError(400, 'BAD_EVENT', 'Event needs id, type and data.order_id');
  const inserted = db.prepare('INSERT OR IGNORE INTO payment_events VALUES (?,?,?,?)').run(event.id, event.data.order_id, event.type, Date.now());
  if (!inserted.changes) return { processed: false, duplicate: true };
  const o = orders.get(event.data.order_id);
  if (!o) throw new ApiError(404, 'ORDER_NOT_FOUND', 'No such order');
  if (event.type === 'payment.succeeded' && o.payment_status !== 'PAID') {
    if (Number(event.data.amount) !== o.total) throw new ApiError(422, 'AMOUNT_MISMATCH', 'Paid amount does not match the order total');
    db.prepare("UPDATE orders SET payment_status = 'PAID', updated_at = ? WHERE id = ?").run(Date.now(), o.id);
    orders.logEvent(o.id, 'PAID', { event_id: event.id });
    orders.publish(o.id, { type: 'payment', payment_status: 'PAID' });
  } else if (event.type === 'payment.failed') {
    db.prepare("UPDATE orders SET payment_status = 'FAILED', updated_at = ? WHERE id = ?").run(Date.now(), o.id);
    orders.logEvent(o.id, 'PAYMENT_FAILED', { event_id: event.id });
  }
  return { processed: true, duplicate: false };
};

// The mock provider: charges and calls our own webhook like a real PSP would, signed.
const mockCharge = async (baseUrl, order, outcome = 'succeeded') => {
  const body = JSON.stringify({ id: `evt_${crypto.randomBytes(8).toString('hex')}`, type: `payment.${outcome}`, data: { order_id: order.id, amount: order.total } });
  setTimeout(() => {
    fetch(`${baseUrl}/api/payments/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': sign(body) }, body })
      .catch((e) => console.error('[mock-psp]', e.message));
  }, 300);
  return { status: 'processing', provider: 'mockpay' };
};

module.exports = { handleWebhook, mockCharge, sign };
