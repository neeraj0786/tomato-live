// Orders: idempotent creation, a strict state machine with role rules, and events for tracking.
const crypto = require('node:crypto');
const { db, tx } = require('./db');
const { ApiError } = require('./errors');
const { redis } = require('./geo');

// Legal transitions and who may make them.
const TRANSITIONS = {
  PLACED: { ACCEPTED: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  ACCEPTED: { READY: ['restaurant', 'admin'], CANCELLED: ['restaurant', 'admin'] },
  READY: { PICKED_UP: ['rider', 'admin'], CANCELLED: ['admin'] },
  PICKED_UP: { DELIVERED: ['rider', 'admin'] },
  DELIVERED: {},
  CANCELLED: {},
};

const publish = (orderId, event) => redis.publish(`order:${orderId}`, JSON.stringify({ ...event, at: Date.now() })).catch(() => null);
const logEvent = (orderId, type, detail) => db.prepare('INSERT INTO order_events VALUES (?,?,?,?)').run(orderId, Date.now(), type, JSON.stringify(detail ?? {}));

const view = (o) => o && ({ id: o.id, status: o.status, payment_status: o.payment_status, customer_id: o.customer_id, restaurant_id: o.restaurant_id,
  rider_id: o.rider_id, items: JSON.parse(o.items), total: o.total, drop: { lat: o.drop_lat, lng: o.drop_lng },
  created_at: new Date(o.created_at).toISOString(), updated_at: new Date(o.updated_at).toISOString() });

const get = (id) => db.prepare('SELECT * FROM orders WHERE id = ?').get(id);

const canSee = (user, o) => user.role === 'admin' || o.customer_id === user.id || o.restaurant_id === user.id || o.rider_id === user.id;

// Same key + same body returns the first order; same key + a different body is a client error.
const create = (customer, body, key) => {
  if (!key || key.length > 100) throw new ApiError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header (max 100 chars)');
  const restaurant = db.prepare("SELECT * FROM users WHERE id = ? AND role = 'restaurant'").get(body.restaurant_id);
  if (!restaurant) throw new ApiError(404, 'RESTAURANT_NOT_FOUND', 'No such restaurant');
  const hash = crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex');
  return tx(() => {
    const existing = db.prepare('SELECT * FROM orders WHERE customer_id = ? AND idempotency_key = ?').get(customer.id, key);
    if (existing) {
      if (existing.request_hash !== hash) throw new ApiError(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was used with a different request');
      return { order: view(existing), created: false };
    }
    const id = `ord_${crypto.randomBytes(8).toString('hex')}`;
    const total = body.items.reduce((s, i) => s + i.price * i.qty, 0);
    const now = Date.now();
    db.prepare(`INSERT INTO orders (id, customer_id, restaurant_id, items, total, drop_lat, drop_lng, status, payment_status, idempotency_key, request_hash, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,'PLACED','PENDING',?,?,?,?)`).run(id, customer.id, restaurant.id, JSON.stringify(body.items), total, body.drop.lat, body.drop.lng, key, hash, now, now);
    logEvent(id, 'CREATED', { total });
    return { order: view(get(id)), created: true };
  });
};

// Changes status if the transition is legal for this role; returns the order and side effects to run.
const transition = (user, orderId, next) => {
  const o = get(orderId);
  if (!o) throw new ApiError(404, 'ORDER_NOT_FOUND', 'No such order');
  if (!canSee(user, o)) throw new ApiError(403, 'FORBIDDEN', 'Not your order');
  const allowed = TRANSITIONS[o.status]?.[next];
  if (!allowed) throw new ApiError(409, 'ILLEGAL_TRANSITION', `Can't go from ${o.status} to ${next}`, { from: o.status, to: next, allowed: Object.keys(TRANSITIONS[o.status] || {}) });
  if (!allowed.includes(user.role)) throw new ApiError(403, 'ROLE_NOT_ALLOWED', `${user.role} can't set ${next}`);
  if (user.role === 'rider' && o.rider_id !== user.id) throw new ApiError(403, 'NOT_ASSIGNED', 'Only the assigned rider can do that');
  if (next === 'ACCEPTED' && o.payment_status !== 'PAID') throw new ApiError(409, 'PAYMENT_PENDING', 'The order can be accepted only after payment succeeds');
  const now = Date.now();
  // Conditional on the current status, so two parallel calls can't both apply.
  const r = db.prepare(`UPDATE orders SET status = ?, updated_at = ?,
      ready_at = CASE WHEN ? = 'READY' THEN ? ELSE ready_at END,
      picked_at = CASE WHEN ? = 'PICKED_UP' THEN ? ELSE picked_at END,
      delivered_at = CASE WHEN ? = 'DELIVERED' THEN ? ELSE delivered_at END
    WHERE id = ? AND status = ?`).run(next, now, next, now, next, now, next, now, orderId, o.status);
  if (!r.changes) throw new ApiError(409, 'CONFLICT', 'The order changed; try again');
  if ((next === 'DELIVERED' || next === 'CANCELLED') && o.rider_id)
    db.prepare('UPDATE users SET active_orders = MAX(active_orders - 1, 0) WHERE id = ?').run(o.rider_id);
  logEvent(orderId, 'STATUS', { from: o.status, to: next, by: user.role });
  publish(orderId, { type: 'status', status: next });
  return view(get(orderId));
};

module.exports = { TRANSITIONS, create, transition, get, view, canSee, publish, logEvent };
