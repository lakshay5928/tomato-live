# Architecture
```mermaid
flowchart LR
  C[Clients] --> API[Express API]
  API --> PG[(Postgres)]
  API -- pings --> R[(Redis GEO)]
  W[Dispatch workers] -- jobs, SKIP LOCKED --> PG
  W --> R
  API -- SSE --> C
```
## Data model
- users(id, role, email, password, lat, lng, capacity, load)
- orders(id, customer_id, restaurant_id, rider_id, status, total, paid, idem_key unique per customer, req_hash)
- offers(id, order_id, rider_id, status, expires_at), one pending or accepted offer per order
- jobs(order_id, run_at): the dispatch queue
- webhook_events(id): replay protection
- Redis: GEO set `riders`, `alive:<id>` keys with 60s TTL, rate limit counters

## Double assignment
Order row lock, partial unique index (one live offer per order), atomic capacity update, expiry checked on accept.
## Trade-offs
- Postgres queue: a job commits together with the status change. Lower throughput than a dedicated broker.
- SSE polls every 2s: simple, but load grows with viewers. Next: Redis pub/sub.
- ETA is straight-line distance at 20 km/h, not road routing.
- Single Redis GEO key: shard by city or zone to scale.