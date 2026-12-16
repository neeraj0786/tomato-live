// Race test (needs Redis): many parallel accepts for one order; exactly one wins.
const test = require('node:test');
const assert = require('node:assert');
process.env.DB_PATH = ':memory:';
const { db } = require('../src/db');
const dispatch = require('../src/dispatch');
test('only one rider can win an order', async () => {
  const now = Date.now();
  db.prepare("INSERT INTO users (id, role, capacity, active_orders) VALUES ('rest1','restaurant',2,0)").run();
  db.prepare("INSERT INTO orders (id, customer_id, restaurant_id, items, total, status, payment_status, created_at, updated_at) VALUES ('o1','c','rest1','[]',100,'READY','PAID',?,?)").run(now, now);
  for (let i = 0; i < 20; i++) {
    db.prepare("INSERT INTO users (id, role, capacity, active_orders) VALUES (?, 'rider', 2, 0)").run(`r${i}`);
    db.prepare("INSERT INTO offers VALUES (?, 'o1', ?, 'PENDING', ?, ?)").run(`f${i}`, `r${i}`, now, now + 30000);
  }
  const results = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => Promise.resolve().then(() => dispatch.accept(`r${i}`, `f${i}`))));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM users WHERE role='rider' AND active_orders > 0").get().n, 1);
  await dispatch.worker.close(); await dispatch.queue.close(); require('../src/geo').redis.disconnect();
});
test('a rider never passes capacity', async () => {
  const now = Date.now();
  db.prepare("INSERT INTO users (id, role, capacity, active_orders) VALUES ('cap', 'rider', 1, 0)").run();
  for (const o of ['o2', 'o3']) {
    db.prepare("INSERT INTO orders (id, customer_id, restaurant_id, items, total, status, payment_status, created_at, updated_at) VALUES (?, 'c','rest1','[]',100,'READY','PAID',?,?)").run(o, now, now);
    db.prepare("INSERT INTO offers VALUES (?, ?, 'cap', 'PENDING', ?, ?)").run(`f-${o}`, o, now, now + 30000);
  }
  dispatch.accept('cap', 'f-o2');
  assert.throws(() => dispatch.accept('cap', 'f-o3'), /capacity/i);
});
