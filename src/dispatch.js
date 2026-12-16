// Dispatch runs in a BullMQ worker, never inside an HTTP request. A READY order is offered to the
// nearest online rider with spare capacity; the offer lasts 30 s, then the next rider gets it.
// Assignment is one conditional UPDATE per row: an order can only get one rider, and a rider can
// never pass capacity, even with many workers or replicas.
const crypto = require('node:crypto');
const { Queue, Worker } = require('bullmq');
const { db, tx } = require('./db');
const geo = require('./geo');
const orders = require('./orders');
const { ApiError } = require('./errors');

const OFFER_TTL_MS = Number(process.env.OFFER_TTL_MS || 30_000);
const RADIUS_KM = Number(process.env.DISPATCH_RADIUS_KM || 6);
const RETRY_NO_RIDER_MS = 5_000;
const connection = geo.redis;
const queue = new Queue('dispatch', { connection });

const enqueue = (orderId, delay = 0) => queue.add('dispatch', { orderId }, { delay, removeOnComplete: 1000, removeOnFail: 1000, jobId: `d:${orderId}:${Date.now()}` });

const offerNext = async (orderId) => {
  const o = orders.get(orderId);
  if (!o || o.status !== 'READY' || o.rider_id) return 'not-needed';
  if (db.prepare("SELECT 1 FROM offers WHERE order_id = ? AND status = 'PENDING' AND expires_at > ?").get(orderId, Date.now())) return 'offer-open';
  const restaurant = db.prepare('SELECT lat, lng FROM users WHERE id = ?').get(o.restaurant_id);
  const tried = new Set(db.prepare('SELECT rider_id FROM offers WHERE order_id = ?').all(orderId).map((r) => r.rider_id));
  for (const { riderId, distanceKm } of await geo.nearby(restaurant.lat, restaurant.lng, RADIUS_KM, 30)) {
    if (tried.has(riderId)) continue;
    const rider = db.prepare("SELECT capacity, active_orders FROM users WHERE id = ? AND role = 'rider'").get(riderId);
    if (!rider || rider.active_orders >= rider.capacity) continue;
    const id = `off_${crypto.randomBytes(8).toString('hex')}`;
    const now = Date.now();
    db.prepare("INSERT INTO offers VALUES (?,?,?,'PENDING',?,?)").run(id, orderId, riderId, now, now + OFFER_TTL_MS);
    db.prepare('UPDATE orders SET dispatch_attempts = dispatch_attempts + 1 WHERE id = ?').run(orderId);
    orders.logEvent(orderId, 'OFFERED', { rider_id: riderId, distance_km: distanceKm });
    await queue.add('expire', { offerId: id, orderId }, { delay: OFFER_TTL_MS + 200, removeOnComplete: 1000, removeOnFail: 1000 });
    return 'offered';
  }
  await enqueue(orderId, RETRY_NO_RIDER_MS);
  orders.logEvent(orderId, 'NO_RIDER', { radius_km: RADIUS_KM });
  return 'no-rider';
};

const worker = new Worker('dispatch', async (job) => {
  if (job.name === 'expire') {
    const r = db.prepare("UPDATE offers SET status = 'EXPIRED' WHERE id = ? AND status = 'PENDING'").run(job.data.offerId);
    if (r.changes) orders.logEvent(job.data.orderId, 'OFFER_EXPIRED', { offer_id: job.data.offerId });
    return offerNext(job.data.orderId);
  }
  return offerNext(job.data.orderId);
}, { connection, concurrency: 20 });
worker.on('failed', (job, e) => console.error('[dispatch]', job?.id, e.message));

const pendingOffers = (riderId) => db.prepare("SELECT o.id, o.order_id, o.expires_at FROM offers o WHERE o.rider_id = ? AND o.status = 'PENDING' AND o.expires_at > ?")
  .all(riderId, Date.now()).map((x) => ({ offer_id: x.id, order_id: x.order_id, expires_in_ms: x.expires_at - Date.now() }));

// Accept: the offer must be pending and unexpired, the order still unassigned, and the rider under
// capacity. All three are conditional UPDATEs in one transaction.
const accept = (riderId, offerId) => tx(() => {
  const offer = db.prepare('SELECT * FROM offers WHERE id = ? AND rider_id = ?').get(offerId, riderId);
  if (!offer) throw new ApiError(404, 'OFFER_NOT_FOUND', 'No such offer for this rider');
  if (offer.status !== 'PENDING' || offer.expires_at <= Date.now()) {
    if (offer.status === 'PENDING') db.prepare("UPDATE offers SET status = 'EXPIRED' WHERE id = ?").run(offerId);
    throw new ApiError(409, 'OFFER_EXPIRED', 'This offer expired or was already answered');
  }
  const cap = db.prepare("UPDATE users SET active_orders = active_orders + 1 WHERE id = ? AND role = 'rider' AND active_orders < capacity").run(riderId);
  if (!cap.changes) throw new ApiError(409, 'RIDER_AT_CAPACITY', 'You are carrying as many orders as you can');
  const assign = db.prepare("UPDATE orders SET rider_id = ?, updated_at = ? WHERE id = ? AND rider_id IS NULL AND status = 'READY'").run(riderId, Date.now(), offer.order_id);
  if (!assign.changes) throw new ApiError(409, 'ORDER_TAKEN', 'This order already has a rider');
  db.prepare("UPDATE offers SET status = 'ACCEPTED' WHERE id = ?").run(offerId);
  db.prepare("UPDATE offers SET status = 'CANCELLED' WHERE order_id = ? AND id <> ? AND status = 'PENDING'").run(offer.order_id, offerId);
  orders.logEvent(offer.order_id, 'ASSIGNED', { rider_id: riderId });
  orders.publish(offer.order_id, { type: 'assigned', rider_id: riderId });
  return orders.view(orders.get(offer.order_id));
});

const reject = (riderId, offerId) => {
  const r = db.prepare("UPDATE offers SET status = 'REJECTED' WHERE id = ? AND rider_id = ? AND status = 'PENDING'").run(offerId, riderId);
  if (!r.changes) throw new ApiError(409, 'OFFER_NOT_PENDING', 'This offer is not pending');
  const o = db.prepare('SELECT order_id FROM offers WHERE id = ?').get(offerId);
  enqueue(o.order_id);
  return { rejected: true };
};

module.exports = { enqueue, accept, reject, pendingOffers, queue, worker, OFFER_TTL_MS };
