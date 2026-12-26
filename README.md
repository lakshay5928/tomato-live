# Architecture
One deployable Node service with separate modules.

## Diagram
```mermaid
flowchart LR
  C[Customer] -->|orders, SSE| API
  R[Restaurant] -->|status| API
  D[Rider] -->|pings, accept| API
  P[Payment mock] -->|signed webhook| API
  API[Express API] --> PG[(Postgres)]
  API -->|GEOADD| RD[(Redis)]
  W[Dispatch workers] -->|claim jobs| PG
  W -->|nearby riders| RD
  API --> LLM[Groq]
```

## Modules (`src/`)
server (routes), dispatch (workers), ops (surge, overview, copilot), support (M7), eta, limit, db, docs.

## Data model
```mermaid
erDiagram
  USERS ||--o{ ORDERS : places
  ORDERS ||--o{ OFFERS : has
  USERS ||--o{ OFFERS : receives
  ORDERS ||--o| JOBS : queued
  ORDERS ||--o{ DISPATCH_LOG : explains
```
- users(id, role, email, password hash, lat, lng, capacity, load)
- orders(id, customer_id, restaurant_id, rider_id, status, total, paid, idem_key, req_hash, lat, lng)
- offers(id, order_id, rider_id, status, expires_at)
- jobs(order_id, run_at): the dispatch queue
- webhook_events(id): replay protection
- dispatch_log(order_id, at, data): why a rider was chosen
- Redis: GEO set `riders`, `alive:<id>` (60s TTL), rate limit counters

## Order states
PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED. Cancel: customer or restaurant from PLACED or ACCEPTED, admin also from READY. ACCEPTED needs a verified payment.

## Dispatch
1. READY inserts a job in the same transaction, so a crash cannot lose it.
2. A worker claims a due job with `FOR UPDATE SKIP LOCKED`.
3. It finds riders within 5 km (8 km in surge), skips offline, full and recently offered ones.
4. It reserves capacity and creates a 30s offer. Expiry releases it and tries the next rider.
5. Batching: prefers a rider collecting from the same restaurant with a drop within 2 km, at most 1 km farther than the nearest.
6. If an accepted rider goes silent before pickup, the order is taken back and redispatched.

## No double assignment
- Order row lock, same lock order in every path
- Partial unique index: one pending or accepted offer per order
- Atomic `load < capacity` update plus a CHECK constraint
- Accept checks `status='pending'` and expiry

## Trade-offs
| Choice | Gain | Cost / next step |
|---|---|---|
| Postgres queue, not a broker | job commits with the status change | lower throughput; dedicated broker |
| SSE polling every 2s | simple, survives reconnects | load grows with viewers; Redis pub/sub |
| Straight-line ETA at 20 km/h | no paid maps | ignores roads and traffic |
| Single GEO key | simple | shard by city zone |
| Token in SSE query string | works with browser EventSource | can appear in logs; short-lived stream token |
| Rule-based batching and surge | easy to explain and test | no route optimisation |
| Free hosting | no cost | cold starts, small CPU, usage quotas |