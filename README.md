# Tomato Live
Order dispatch and live tracking backend for a food delivery service.

Node, Express, Postgres (Neon), Redis GEO (Upstash), SSE, Groq, hosted on Render.

| | |
|---|---|
| Live API | https://tomato-live-ezpy.onrender.com |
| API docs | https://tomato-live-ezpy.onrender.com/docs |
| Demo (full order flow) | https://tomato-live-ezpy.onrender.com/demo |
| Ops dashboard (admin) | https://tomato-live-ezpy.onrender.com/dashboard |

Free instance: the first request after an idle period can take about a minute.

## Setup
Needs Node 20.11+, Postgres and Redis.
```
npm install
cp .env.example .env    # fill in the values (Windows: copy)
node --env-file=.env src/server.js
```
Tables are created on first start.

## Environment (`.env.example`)
| Variable | Use |
|---|---|
| DATABASE_URL, REDIS_URL | Postgres and Redis |
| JWT_SECRET | signs login tokens |
| WEBHOOK_SECRET | payment signature (`whsec_aiopen_r2_test` for evaluation) |
| EVAL_ENABLED | `true` enables `POST /api/eval/actors` |
| ADMIN_EMAIL, ADMIN_PASSWORD | admin account created on start |
| GROQ_API_KEY | optional, without it support answers use a template |

## Test logins (`POST /api/auth/login`)
Password for all: `Demo@12345`
- demo.customer@example.com
- demo.restaurant@example.com
- demo.rider@example.com

## Order flow
1. `POST /api/orders` with `Idempotency-Key`; body `{restaurant_id, total, drop:{lat,lng}}`
2. `POST /api/payments/webhook` (signed)
3. Restaurant: `POST /api/orders/:id/status` ACCEPTED, then READY
4. Rider: location pings, `GET .../offers`, `POST .../offers/:offerId/accept` within 30s
5. Rider: PICKED_UP, then DELIVERED

## Live tracking
`GET /api/orders/:id/track` (SSE), customer token in `Authorization: Bearer` or `?token=`. Every 2s: `{order_id, status, rider, eta_seconds}`.

## Feature status
- M1 auth and roles, one error format: done
- M2 state machine and idempotent creation: done
- M3 Redis GEO locations, offline after 60s: done
- M4 queued dispatch, 30s offers, no double assignment, capacity limit: done
- M5 SSE tracking with ETA: done (straight-line estimate)
- M6 signed, replay-safe payment webhook: done
- M7 support with `get_order_status` tool call, delay reasons for ops: done
- G1 integration tests, G2 simulator: done
- Bonus: rate limiting (register, login, support, ops ask), batching, surge-aware radius
- Extras: offline rider recovery, dispatch explanation, ops copilot, dashboard, demo

## Tests
- `node --env-file=.env --test test/race.test.js` (server running, EVAL_ENABLED=true): late accept, cancel frees capacity, idempotency conflict, tracking stream, offline rider recovery.
- `node scripts/simulate.js` with `BASE`, `ORDERS`, `RIDERS`, `SPREAD`: checks one rider per order, capacity, delivery of every order.
- Live run on an earlier build: 300 orders over 100s, 100 riders, all delivered in about 109s.

## AI usage log
- Claude: wrote the code (schema, API, dispatch, support, ops, pages, simulator, tests, docs) and helped debug.
- Me: deployment (GitHub, Render, Neon, Upstash, Groq), local and live testing, reporting failures.