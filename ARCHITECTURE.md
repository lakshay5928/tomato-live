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
users, orders, offers, jobs (queue), webhook_events.
## Double assignment
Order row lock, partial unique index (one live offer per order), atomic capacity update, expiry checked on accept.
## Trade-offs
- Postgres queue: a job commits together with the status change. Lower throughput than a dedicated broker.
- SSE polls every 2s: simple, but load grows with viewers. Next: Redis pub/sub.
- ETA is straight-line distance at 20 km/h, not road routing.
- Single Redis GEO key: shard by city or zone to scale.
