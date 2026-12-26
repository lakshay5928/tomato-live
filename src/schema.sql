CREATE TABLE IF NOT EXISTS users(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), role text NOT NULL,
  email text UNIQUE, password text, lat float8, lng float8,
  capacity int NOT NULL DEFAULT 2, load int NOT NULL DEFAULT 0,
  CHECK (load >= 0 AND load <= capacity));
CREATE TABLE IF NOT EXISTS orders(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES users, restaurant_id uuid NOT NULL REFERENCES users,
  rider_id uuid REFERENCES users, status text NOT NULL DEFAULT 'PLACED',
  total numeric NOT NULL, lat float8, lng float8, paid bool NOT NULL DEFAULT false,
  idem_key text NOT NULL, ready_at timestamptz, created_at timestamptz DEFAULT now(),
  UNIQUE(customer_id, idem_key));
CREATE TABLE IF NOT EXISTS offers(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), order_id uuid NOT NULL REFERENCES orders,
  rider_id uuid NOT NULL REFERENCES users, status text NOT NULL DEFAULT 'pending',
  expires_at timestamptz NOT NULL);
-- DB guarantee: one live offer per order
CREATE UNIQUE INDEX IF NOT EXISTS one_live_offer ON offers(order_id) WHERE status IN ('pending','accepted');
CREATE TABLE IF NOT EXISTS jobs(order_id uuid PRIMARY KEY REFERENCES orders, run_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS webhook_events(id text PRIMARY KEY);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS req_hash text;
CREATE TABLE IF NOT EXISTS dispatch_log(id bigserial PRIMARY KEY, order_id uuid NOT NULL, at timestamptz DEFAULT now(), data jsonb NOT NULL);
