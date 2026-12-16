# Architecture

```
 customer / restaurant / rider apps
        │  REST (JWT, roles)                     SSE /api/orders/:id/track
        ▼                                                ▲
 ┌──────────────── Tomato Live (Node, one deployable) ───┴──────────┐
 │ API: auth, orders (state machine), payments webhook, support    │
 │        │ READY                      ▲ publish order:<id>          │
 │        ▼                            │                             │
 │ BullMQ "dispatch" queue ──► dispatch worker (concurrency 20)      │
 │        offers (30 s) ──► expire jobs ──► next rider               │
 └───────────┬───────────────────────────┬─────────────────────────┘
             ▼                           ▼
        SQLite (WAL)                  Redis
  users, orders, offers,      riders:geo (GEO), riders:seen (ZSET),
  order_events, payment_events   BullMQ, pub/sub for tracking
```

## Data model
`orders` (status, payment_status, rider_id, idempotency key and request hash, timestamps per stage) · `offers` (order, rider, status, expires_at) · `order_events` (audit log used by support and ops) · `payment_events` (event id primary key: each webhook processed once) · `users` (role, capacity, active_orders).

## Key decisions
- **No double assignment by construction.** Accept is three conditional UPDATEs in one transaction: offer still pending and unexpired, rider `active_orders < capacity`, order `rider_id IS NULL`. Any failure rolls back.
- **Dispatch never in the request.** READY enqueues a job; the worker offers to the nearest rider; a delayed job expires the offer and moves on.
- **Locations in Redis GEO.** Pings are two O(log n) writes; nearest-rider search is one GEOSEARCH. A sweep drops riders silent for 60 s.
- **Webhook security.** HMAC over timestamp and raw body, constant-time compare, 5 minute window, event id deduplication.
- **AI support is grounded.** The model must call `get_order_status` and answer only from it; delay reasons come from rules over the event log.

## Failure modes
Redis down: pings and dispatch stop, orders and webhooks still work; the queue resumes when Redis returns. A rider accepting after the timeout gets 409 OFFER_EXPIRED. SQLite is single-node: for more than one replica, move orders to Postgres and keep the same conditional updates.

## With 2 more weeks
Postgres, batching two orders per rider on one route, surge-aware assignment, rate limits, and a load test at 50,000 orders a day.
