// Needs a running server (EVAL_ENABLED=true) and DATABASE_URL
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import Redis from 'ioredis';
const BASE = process.env.BASE || 'http://localhost:3000', sleep = ms => new Promise(r => setTimeout(r, ms));
const api = async (path, token, body, headers = {}, method = body ? 'POST' : 'GET') => {
  const r = await fetch(BASE + path, { method, body: body && JSON.stringify(body),
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...headers } });
  return { code: r.status, body: await r.json() };
};

test('late accept is rejected, cancel frees capacity', async t => {
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect(); t.after(() => db.end());
  const near = { lat: 10 + Math.random() * 10, lng: 70 + Math.random() * 10 };
  const { body: a } = await api('/api/eval/actors', '', { riders: 1, restaurants: 1, customers: 1, near, rider_capacity: 1 });
  const [rider] = a.riders, [rest] = a.restaurants, [cust] = a.customers;
  await api(`/api/riders/${rider.id}/location`, rider.token, near);
  const { body: o } = await api('/api/orders', cust.token, { restaurant_id: rest.id, total: 100 }, { 'idempotency-key': crypto.randomUUID() });
  const move = status => api(`/api/orders/${o.id}/status`, rest.token, { status });
  assert.equal((await move('READY')).code, 409, 'illegal transition');
  assert.equal((await move('ACCEPTED')).body.error.code, 'NOT_PAID');
  await db.query('UPDATE orders SET paid=true WHERE id=$1', [o.id]);
  await move('ACCEPTED'); await move('READY');
  let offer;
  for (let i = 0; i < 20 && !offer; i++) { await sleep(250); offer = (await api(`/api/riders/${rider.id}/offers`, rider.token)).body.offers[0]; }
  assert.ok(offer, 'offer created');
  await db.query(`UPDATE offers SET expires_at=now()-interval '1 second' WHERE id=$1`, [offer.offer_id]);
  assert.equal((await api(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, rider.token, undefined, { 'content-type': 'text/plain' }, 'POST')).code, 409);
  assert.equal((await move('CANCELLED')).code, 409, 'restaurant cannot cancel a READY order');
  await db.query(`UPDATE orders SET status='ACCEPTED' WHERE id=$1`, [o.id]);
  assert.equal((await move('CANCELLED')).code, 200);
  const { rows } = await db.query('SELECT load FROM users WHERE id=$1', [rider.id]);
  assert.equal(rows[0].load, 0, 'capacity released');
});

test('tracking stream sends order status; reused key with new body is rejected', async () => {
  const near = { lat: 25, lng: 75 };
  const { body: a } = await api('/api/eval/actors', '', { restaurants: 1, customers: 1, near });
  const [rest] = a.restaurants, [cust] = a.customers, key = { 'idempotency-key': crypto.randomUUID() };
  const { body: o } = await api('/api/orders', cust.token, { restaurant_id: rest.id, total: 100 }, key);
  assert.equal((await api('/api/orders', cust.token, { restaurant_id: rest.id, total: 999 }, key)).code, 409);
  const stream = await fetch(`${BASE}/api/orders/${o.id}/track?token=${cust.token}`);
  const reader = stream.body.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /PLACED/);
  await reader.cancel();
});

test('rider going offline before pickup releases the order and capacity', async t => {
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
  const redis = new Redis(process.env.REDIS_URL); t.after(async () => { await db.end(); redis.disconnect(); });
  const near = { lat: -20 - Math.random() * 10, lng: 30 + Math.random() * 10 };
  const { body: a } = await api('/api/eval/actors', '', { riders: 1, restaurants: 1, customers: 1, near });
  const [rider] = a.riders, [rest] = a.restaurants, [cust] = a.customers;
  await api(`/api/riders/${rider.id}/location`, rider.token, near);
  const { body: o } = await api('/api/orders', cust.token, { restaurant_id: rest.id, total: 100 }, { 'idempotency-key': crypto.randomUUID() });
  await db.query('UPDATE orders SET paid=true WHERE id=$1', [o.id]);
  for (const status of ['ACCEPTED', 'READY']) await api(`/api/orders/${o.id}/status`, rest.token, { status });
  let offer;
  for (let i = 0; i < 40 && !offer; i++) { await sleep(250); offer = (await api(`/api/riders/${rider.id}/offers`, rider.token)).body.offers[0]; }
  const accept = await fetch(`${BASE}/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { method: 'POST', headers: { authorization: `Bearer ${rider.token}` } });
  assert.equal(accept.status, 200);
  await redis.del(`alive:${rider.id}`); // same effect as 60s of silence
  await db.query('UPDATE jobs SET run_at=now() WHERE order_id=$1', [o.id]);
  let row;
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    row = (await db.query('SELECT o.rider_id, u.load FROM orders o, users u WHERE o.id=$1 AND u.id=$2', [o.id, rider.id])).rows[0];
    if (!row.rider_id) break;
  }
  assert.equal(row.rider_id, null);
  assert.equal(row.load, 0);
});
