// Tomato Live API: auth and roles, orders, rider locations, dispatch offers, payments webhook,
// live tracking (SSE), AI support, OpenAPI docs.
const express = require('express');
const crypto = require('node:crypto');
const path = require('node:path');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { z } = require('zod');
const { db } = require('./db');
const { ApiError, send, route } = require('./errors');
const geo = require('./geo');
const orders = require('./orders');
const dispatch = require('./dispatch');
const payments = require('./payments');
const support = require('./support');

for (const k of ['JWT_SECRET', 'PAYMENT_WEBHOOK_SECRET']) if (!process.env[k]) { console.error(`${k} is required`); process.exit(1); }
const ROLES = ['customer', 'restaurant', 'rider', 'admin'];
const PORT = Number(process.env.PORT || 8080);
const SELF_URL = process.env.SELF_URL || `http://localhost:${PORT}`;
const app = express();
app.set('trust proxy', true);
// Raw body for the webhook signature; JSON for everything else.
app.post('/api/payments/webhook', express.raw({ type: '*/*', limit: '64kb' }), route((req) => payments.handleWebhook(req.body.toString('utf8'), req.headers['x-signature'])));
app.use(express.json({ limit: '64kb' }));
app.use((err, _req, res, next) => (err?.type === 'entity.parse.failed' ? send(res, new ApiError(400, 'BAD_JSON', 'Body is not valid JSON')) : next(err)));
app.use(express.static(path.join(__dirname, '..', 'public')));

const newId = (role) => `${role.slice(0, 3)}_${crypto.randomBytes(6).toString('hex')}`;
const token = (u) => jwt.sign({ sub: u.id, role: u.role }, process.env.JWT_SECRET, { expiresIn: '12h' });
const auth = (...roles) => (req, res, next) => {
  const m = (req.headers.authorization || '').match(/^Bearer (.+)$/);
  let p = null; try { p = m && jwt.verify(m[1], process.env.JWT_SECRET); } catch {}
  const user = p && db.prepare('SELECT * FROM users WHERE id = ?').get(p.sub);
  if (!user) return send(res, new ApiError(401, 'UNAUTHENTICATED', 'Send Authorization: Bearer <token>'));
  if (roles.length && !roles.includes(user.role)) return send(res, new ApiError(403, 'ROLE_NOT_ALLOWED', `Needs role: ${roles.join(' or ')}`));
  req.user = user; next();
};
const createUser = ({ email, password, role, name, lat, lng, capacity }) => {
  const id = newId(role);
  db.prepare('INSERT INTO users (id, email, password_hash, role, name, lat, lng, capacity, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(id, email, bcrypt.hashSync(password, 8), role, name ?? null, lat ?? null, lng ?? null, capacity ?? 2, Date.now());
  return db.prepare('SELECT * FROM users WHERE id = ?').get(id);
};
const pub = (u) => ({ id: u.id, email: u.email, role: u.role, name: u.name, ...(u.role === 'rider' ? { capacity: u.capacity, active_orders: u.active_orders } : {}), ...(u.role === 'restaurant' ? { lat: u.lat, lng: u.lng } : {}) });
const point = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) });

app.get('/api/health', (_q, res) => res.json({ status: 'ok' }));
app.post('/api/auth/register', route((req) => {
  const b = z.object({ email: z.string().email(), password: z.string().min(8), role: z.enum(['customer', 'restaurant', 'rider']), name: z.string().max(80).optional(),
    lat: z.number().optional(), lng: z.number().optional(), capacity: z.number().int().min(1).max(4).optional() }).parse(req.body);
  if (b.role === 'restaurant' && (b.lat == null || b.lng == null)) throw new ApiError(400, 'VALIDATION', 'Restaurants need lat and lng');
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(b.email.toLowerCase())) throw new ApiError(409, 'EMAIL_TAKEN', 'Email already registered');
  const u = createUser({ ...b, email: b.email.toLowerCase() });
  return { __status: 201, __body: { token: token(u), user: pub(u) } };
}));
app.post('/api/auth/login', route((req) => {
  const b = z.object({ email: z.string(), password: z.string() }).parse(req.body);
  const u = db.prepare('SELECT * FROM users WHERE email = ?').get(b.email.toLowerCase());
  if (!u || !bcrypt.compareSync(b.password, u.password_hash)) throw new ApiError(401, 'BAD_CREDENTIALS', 'Wrong email or password');
  return { token: token(u), user: pub(u) };
}));
// Test contract (EVAL_MODE=true): mint actors for load and race tests.
app.post('/api/eval/actors', route((req) => {
  if (process.env.EVAL_MODE !== 'true') throw new ApiError(404, 'NOT_FOUND', 'Not available');
  const b = z.object({ riders: z.number().int().min(0).max(300).default(0), restaurants: z.number().int().min(0).max(20).default(0), customers: z.number().int().min(0).max(100).default(0),
    near: point.default({ lat: 12.9716, lng: 77.5946 }), rider_capacity: z.number().int().min(1).max(4).default(2) }).parse(req.body ?? {});
  const run = crypto.randomBytes(3).toString('hex');
  const make = (role, n, extra = () => ({})) => Array.from({ length: n }, (_, i) => {
    const u = createUser({ email: `eval-${run}-${role}${i}@tomato.test`, password: crypto.randomBytes(12).toString('hex'), role, name: `${role} ${i}`, ...extra(i) });
    return { ...pub(u), token: token(u) };
  });
  return { __status: 201, __body: {
    restaurants: make('restaurant', b.restaurants, () => ({ lat: b.near.lat + (Math.random() - 0.5) * 0.03, lng: b.near.lng + (Math.random() - 0.5) * 0.03 })),
    riders: make('rider', b.riders, () => ({ capacity: b.rider_capacity })),
    customers: make('customer', b.customers),
  } };
}));

app.post('/api/orders', auth('customer'), route((req) => {
  const b = z.object({ restaurant_id: z.string(), items: z.array(z.object({ name: z.string().min(1).max(80), qty: z.number().int().min(1).max(20), price: z.number().int().min(1).max(5000) })).min(1).max(30), drop: point }).parse(req.body);
  const { order, created } = orders.create(req.user, b, req.headers['idempotency-key']);
  return { __status: created ? 201 : 200, __body: order };
}));
app.get('/api/orders/:id', auth(), route((req) => {
  const o = orders.get(req.params.id);
  if (!o) throw new ApiError(404, 'ORDER_NOT_FOUND', 'No such order');
  if (!orders.canSee(req.user, o)) throw new ApiError(403, 'FORBIDDEN', 'Not your order');
  return orders.view(o);
}));
app.post('/api/orders/:id/status', auth(), route(async (req) => {
  const { status } = z.object({ status: z.enum(['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']) }).parse(req.body);
  const o = orders.transition(req.user, req.params.id, status);
  if (status === 'READY') await dispatch.enqueue(o.id);
  return o;
}));
app.post('/api/payments/mock/charge', auth('customer'), route(async (req) => {
  const { order_id, outcome } = z.object({ order_id: z.string(), outcome: z.enum(['succeeded', 'failed']).default('succeeded') }).parse(req.body);
  const o = orders.get(order_id);
  if (!o || o.customer_id !== req.user.id) throw new ApiError(404, 'ORDER_NOT_FOUND', 'No such order');
  return { __status: 202, __body: await payments.mockCharge(SELF_URL, o, outcome) };
}));

const self = (req) => { if (req.user.role !== 'admin' && req.user.id !== req.params.id) throw new ApiError(403, 'FORBIDDEN', 'Only the rider can do this'); };
app.post('/api/riders/:id/location', auth('rider', 'admin'), route(async (req) => {
  self(req);
  const p = point.parse(req.body);
  await geo.ping(req.params.id, p.lat, p.lng);
  // Customers tracking this rider's orders get the move with a fresh ETA.
  for (const o of db.prepare("SELECT * FROM orders WHERE rider_id = ? AND status IN ('READY','PICKED_UP')").all(req.params.id))
    orders.publish(o.id, { type: 'location', lat: p.lat, lng: p.lng, eta_minutes: await support.eta(o) });
  return { ok: true };
}));
app.get('/api/riders/:id/offers', auth('rider', 'admin'), route((req) => { self(req); return { offers: dispatch.pendingOffers(req.params.id) }; }));
app.post('/api/riders/:id/offers/:offerId/accept', auth('rider'), route((req) => { self(req); return dispatch.accept(req.params.id, req.params.offerId); }));
app.post('/api/riders/:id/offers/:offerId/reject', auth('rider'), route((req) => { self(req); return dispatch.reject(req.params.id, req.params.offerId); }));

// Live tracking over SSE: status, rider location and ETA. Redis pub/sub so it works across replicas.
app.get('/api/orders/:id/track', auth(), async (req, res) => {
  const o = orders.get(req.params.id);
  if (!o) return send(res, new ApiError(404, 'ORDER_NOT_FOUND', 'No such order'));
  if (!orders.canSee(req.user, o)) return send(res, new ApiError(403, 'FORBIDDEN', 'Not your order'));
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
  const write = (e) => res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  const pos = o.rider_id ? await geo.position(o.rider_id) : null;
  write({ type: 'snapshot', status: o.status, payment_status: o.payment_status, rider_id: o.rider_id, location: pos, eta_minutes: await support.eta(o) });
  const sub = geo.redis.duplicate();
  await sub.subscribe(`order:${o.id}`);
  sub.on('message', (_c, msg) => { try { write(JSON.parse(msg)); } catch {} });
  const beat = setInterval(() => res.write(': ping\n\n'), 15000);
  req.on('close', () => { clearInterval(beat); sub.quit().catch(() => null); });
});

app.post('/api/support/ask', auth(), route(async (req) => {
  const b = z.object({ order_id: z.string(), question: z.string().min(2).max(500) }).parse(req.body);
  return support.ask(req.user, b.order_id, b.question);
}));
app.get('/api/admin/delays', auth('admin'), route(() => ({ delays: support.delays() })));
app.get('/openapi.json', (_q, res) => res.sendFile(path.join(__dirname, 'openapi.json')));
app.get('/docs', (_q, res) => res.sendFile(path.join(__dirname, '..', 'public', 'docs.html')));
app.use((_q, res) => send(res, new ApiError(404, 'NOT_FOUND', 'No such route')));

// Riders silent for 60 s go offline.
setInterval(() => geo.sweepOffline().catch((e) => console.error('[sweep]', e.message)), 10000).unref();
// Admin and demo logins from the README.
for (const [email, role, pw, extra] of [['admin@tomato.dev', 'admin', process.env.ADMIN_PASSWORD || 'TomatoAdmin#2026', {}], ['customer@tomato.dev', 'customer', 'TomatoCustomer#2026', {}],
  ['restaurant@tomato.dev', 'restaurant', 'TomatoKitchen#2026', { lat: 12.9716, lng: 77.5946, name: 'Demo Kitchen' }], ['rider@tomato.dev', 'rider', 'TomatoRider#2026', { capacity: 2 }]])
  if (!db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) createUser({ email, password: pw, role, ...extra });

app.listen(PORT, () => console.log(`Tomato Live on :${PORT}`));
