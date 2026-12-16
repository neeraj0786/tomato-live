// Simulator: N moving riders and M orders against a deployment, then checks for double assignment.
// usage: BASE_URL=https://... node sim/run.js [riders=100] [orders=200]
const crypto = require('node:crypto');
const BASE = process.env.BASE_URL || 'http://localhost:8080';
const SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const [R, N] = [Number(process.argv[2] || 100), Number(process.argv[3] || 200)];
const call = async (method, p, body, token, headers = {}) => {
  const raw = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
  const r = await fetch(BASE + p, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: raw });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const sign = (raw) => { const t = Math.floor(Date.now() / 1000); return `t=${t},v1=${crypto.createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex')}`; };
const pool = async (items, n, fn) => { let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) await fn(items[i++]); })); };
(async () => {
  const near = { lat: 12.9716, lng: 77.5946 };
  const { body: a } = await call('POST', '/api/eval/actors', { riders: R, restaurants: 3, customers: 20, near });
  const jitter = () => ({ lat: near.lat + (Math.random() - 0.5) * 0.04, lng: near.lng + (Math.random() - 0.5) * 0.04 });
  let stop = false;
  const pings = a.riders.map(async (r) => { while (!stop) { await call('POST', `/api/riders/${r.id}/location`, jitter(), r.token); await new Promise((s) => setTimeout(s, 5000)); } });
  await new Promise((s) => setTimeout(s, 1500));
  const accepted = new Map();
  const pollers = a.riders.map(async (r) => {
    while (!stop) {
      const { body } = await call('GET', `/api/riders/${r.id}/offers`, undefined, r.token);
      for (const o of body.offers || []) {
        // Two parallel accepts per offer, to prove only one can win.
        const res = await Promise.all([1, 2].map(() => call('POST', `/api/riders/${r.id}/offers/${o.offer_id}/accept`, {}, r.token)));
        for (const x of res) if (x.status < 300) accepted.set(o.order_id, [...(accepted.get(o.order_id) || []), r.id]);
        if (res.some((x) => x.status < 300)) setTimeout(async () => { await call('POST', `/api/orders/${o.order_id}/status`, { status: 'PICKED_UP' }, r.token); await call('POST', `/api/orders/${o.order_id}/status`, { status: 'DELIVERED' }, r.token); }, 3000);
      }
      await new Promise((s) => setTimeout(s, 2000));
    }
  });
  const ids = [];
  await pool(Array.from({ length: N }, (_, i) => i), 15, async (i) => {
    const c = a.customers[i % a.customers.length]; const rest = a.restaurants[i % a.restaurants.length];
    const { body: o } = await call('POST', '/api/orders', { restaurant_id: rest.id, items: [{ name: 'Thali', qty: 1, price: 250 }], drop: jitter() }, c.token, { 'idempotency-key': `sim-${i}-${crypto.randomUUID()}` });
    const raw = JSON.stringify({ id: `evt_${crypto.randomUUID()}`, type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
    await call('POST', '/api/payments/webhook', raw, null, { 'x-signature': sign(raw) });
    await call('POST', `/api/orders/${o.id}/status`, { status: 'ACCEPTED' }, rest.token);
    await call('POST', `/api/orders/${o.id}/status`, { status: 'READY' }, rest.token);
    ids.push(o.id);
  });
  await new Promise((s) => setTimeout(s, Number(process.env.WAIT_MS || 60000)));
  stop = true;
  const doubles = [...accepted.values()].filter((v) => v.length > 1).length;
  console.log(JSON.stringify({ orders: ids.length, assigned: accepted.size, double_assignments: doubles }, null, 1));
  process.exit(0);
})();
