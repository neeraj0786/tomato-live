// SQLite for orders, users, offers and payments. Writes that must not race (assignment,
// rider capacity) are single conditional UPDATEs, so they stay correct under parallel dispatch.
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.env.DB_PATH || 'tomato.db');
db.exec(`
PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;
CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT UNIQUE, password_hash TEXT, role TEXT NOT NULL, name TEXT,
  lat REAL, lng REAL, capacity INTEGER DEFAULT 2, active_orders INTEGER DEFAULT 0, created_at INTEGER);
CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, customer_id TEXT, restaurant_id TEXT, items TEXT, total INTEGER,
  drop_lat REAL, drop_lng REAL, status TEXT, payment_status TEXT, rider_id TEXT, idempotency_key TEXT, request_hash TEXT,
  created_at INTEGER, updated_at INTEGER, ready_at INTEGER, picked_at INTEGER, delivered_at INTEGER, dispatch_attempts INTEGER DEFAULT 0,
  UNIQUE (customer_id, idempotency_key));
CREATE TABLE IF NOT EXISTS order_events (order_id TEXT, at INTEGER, type TEXT, detail TEXT);
CREATE TABLE IF NOT EXISTS offers (id TEXT PRIMARY KEY, order_id TEXT, rider_id TEXT, status TEXT, created_at INTEGER, expires_at INTEGER);
CREATE INDEX IF NOT EXISTS offers_rider ON offers (rider_id, status);
CREATE INDEX IF NOT EXISTS offers_order ON offers (order_id);
CREATE TABLE IF NOT EXISTS payment_events (event_id TEXT PRIMARY KEY, order_id TEXT, type TEXT, received_at INTEGER);
`);
const tx = (fn) => { db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };
module.exports = { db, tx };
