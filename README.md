# Tomato Live
Order dispatch and live tracking backend: Node, Express, Postgres (Neon), Redis GEO (Upstash), Groq, hosted on Render.

- Live: https://tomato-live-ezpy.onrender.com (free instance; first request after idle can take about a minute)
- API docs: https://tomato-live-ezpy.onrender.com/docs

## Setup
Needs Node 20.6+, Postgres and Redis.
```
npm install
cp .env.example .env    # fill in the values
node --env-file=.env src/server.js
```

## Test logins (`POST /api/auth/login`)
Password for all: `Demo@12345`
- demo.customer@example.com
- demo.restaurant@example.com
- demo.rider@example.com

## Live tracking
SSE: `GET /api/orders/:id/track` with the customer token (`Authorization: Bearer` or `?token=`). Sends status, rider position and `eta_seconds` every 2 seconds.

## Feature status
- Done: auth and roles, order state machine, idempotency, rider locations with 60s offline, queued dispatch with 30s offers, signed payment webhook, SSE tracking with ETA, AI support with a tool call and template fallback, ops delay view (`GET /api/ops/delays`, admin), rate limiting on register, login and support.
- Not done: order batching, surge-aware assignment, road-network ETA.

## Tests
- `npm test` (needs a running server with EVAL_ENABLED=true and DATABASE_URL): late accept, cancel releases capacity, idempotency conflict, tracking stream.
- `node scripts/simulate.js` with `BASE`, `ORDERS`, `RIDERS`, `SPREAD`. Live run: 300 orders over 100s, 100 riders, all assigned and delivered in about 109s.

## AI usage log
- Claude: wrote the code (schema, API, dispatch worker, support, simulator, tests, docs) and helped debug deployment.
- Me: deployment (GitHub, Render, Neon, Upstash, Groq), running tests locally and live, reporting failures.