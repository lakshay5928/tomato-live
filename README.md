# Tomato Live
Order dispatch and live tracking backend (Node, Express, Postgres, Redis).

## Setup
`npm install`, copy `.env.example` to `.env`, then `node --env-file=.env src/server.js`

## Status
M1-M7, /docs, ops delay view (`GET /api/ops/delays`, admin), rate limiting on auth and support. Tests: `npm test`. Race and load test: `node scripts/simulate.js` (server needs EVAL_ENABLED=true). Test logins: create with /api/auth/register.

## AI usage log
- Claude: first version of schema, API and dispatch worker, support, docs, simulator.
