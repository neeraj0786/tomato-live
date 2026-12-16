# Tomato Live

Order dispatch and live tracking backend. India AI Open Round 2, Software Engineer (Backend), Build.

- **API base URL:** https://d1gn7x7lxs845i.cloudfront.net/api
- **OpenAPI docs:** https://d1gn7x7lxs845i.cloudfront.net/docs (spec at https://d1gn7x7lxs845i.cloudfront.net/openapi.json)
- **Tracking:** `GET /api/orders/:id/track` (Server-Sent Events: `snapshot`, `status`, `assigned`, `location` with `eta_minutes`, `payment`)

## Test logins

| Role | Email | Password |
|---|---|---|
| Customer | customer@tomato.dev | TomatoCustomer#2026 |
| Restaurant | restaurant@tomato.dev | TomatoKitchen#2026 |
| Rider | rider@tomato.dev | TomatoRider#2026 |
| Admin | admin@tomato.dev | set by `ADMIN_PASSWORD` |

`POST /api/eval/actors` (on when `EVAL_MODE=true`) creates riders, restaurants and customers with tokens for load and race tests.

## Order flow

1. Customer: `POST /api/orders` with `Idempotency-Key` (same key and body returns the same order; same key with a different body is a 422).
2. Customer: `POST /api/payments/mock/charge` (mock provider), which sends a signed webhook to `POST /api/payments/webhook`.
3. Restaurant: `ACCEPTED` (only once paid), then `READY`. READY puts a dispatch job on the queue.
4. Dispatch worker offers the order to the nearest online rider with spare capacity (Redis GEO, 6 km). 30 s to accept, then the next rider.
5. Rider: `GET /api/riders/:id/offers`, `POST .../offers/:offerId/accept`, then `PICKED_UP`, `DELIVERED`.

Payment webhook signature: `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(PAYMENT_WEBHOOK_SECRET, "<t>.<raw body>")>`. Events older than 5 minutes are rejected; each event id is processed once.

## Run locally

```bash
docker run -d -p 6379:6379 redis:7-alpine
npm install
JWT_SECRET=dev PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test EVAL_MODE=true node src/server.js
npm test                                   # dispatch race and capacity tests (needs Redis)
BASE_URL=http://localhost:8080 npm run sim -- 100 200   # 100 moving riders, 200 orders
```

## Status

| Requirement | Status |
|---|---|
| M1 Auth, roles, validation, one error format | Done |
| M2 State machine, idempotent creation | Done |
| M3 Rider locations in Redis GEO, offline after 60 s | Done |
| M4 Dispatch with 30 s offers, safe under parallel accepts | Done |
| M5 Live tracking with ETA (SSE) | Done |
| M6 Signed, idempotent payment webhook | Done |
| M7 AI support, delay classification | Done |
| G1 Race tests, G2 simulator | Done |
| Batching, surge, rate limiting | Not done |

## AI usage log

Claude Code drafted the dispatch worker and the OpenAPI spec. I checked the race safety with a test that fires 20 parallel accepts at one order (exactly one wins) and with the simulator (two parallel accepts per offer). One AI mistake: its first accept read the order, then updated it, which lets two riders win between the read and the write; I changed it to one conditional UPDATE per row inside a transaction.
