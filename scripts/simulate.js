// Load + race test: BASE=https://your-app node scripts/simulate.js
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
const BASE = process.env.BASE || 'http://localhost:3000', N = +(process.env.ORDERS || 300), R = +(process.env.RIDERS || 100);
const SECRET = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test', near = { lat: 24.58, lng: 73.68 };
const sleep = ms => new Promise(r => setTimeout(r, ms));
// at most CONCURRENCY requests in flight
let running = 0; const queue = [];
const slot = async () => { if (running >= +(process.env.CONCURRENCY || 20)) await new Promise(r => queue.push(r)); else running++; };
const release = () => { const next = queue.shift(); if (next) next(); else running--; };
const api = async (path, { token, body, raw, headers = {}, method } = {}) => {
  for (let attempt = 1; ; attempt++) {
    await slot();
    let r, text;
    try {
      r = await fetch(BASE + path, { method: method || (body || raw ? 'POST' : 'GET'), body: raw ?? (body && JSON.stringify(body)),
        headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }), ...headers } });
      text = await r.text();
    } finally { release(); }
    if (r.headers.get('content-type')?.includes('application/json')) {
      const j = JSON.parse(text);
      return { ...j, status: r.status, order_status: j.status };
    }
    console.warn(`HTTP ${r.status} (not JSON) from ${path}, attempt ${attempt}`);
    if (r.status !== 429 || attempt === 5) throw new Error(`HTTP ${r.status} from ${path}: ${text.slice(0, 200)}`);
    await sleep(2000 * attempt);
  }
};
const a = await api('/api/eval/actors', { body: { riders: R, restaurants: 1, customers: 1, near, rider_capacity: 2 } });
const [rest] = a.restaurants, [cust] = a.customers;
const ping = () => Promise.all(a.riders.map(r => api(`/api/riders/${r.id}/location`, { token: r.token,
  body: { lat: near.lat + Math.random() / 200, lng: near.lng + Math.random() / 200 } })));
await ping(); const moving = setInterval(ping, 5000);
const pay = (order_id, secret = SECRET, evt = crypto.randomUUID()) => {
  const raw = JSON.stringify({ id: evt, type: 'payment.succeeded', data: { order_id, amount: 250 } }), t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
  return api('/api/payments/webhook', { raw, headers: { 'x-signature': `t=${t},v1=${v1}` } });
};
const begin = Date.now(), SPREAD = +(process.env.SPREAD || 0) * 1000; // seconds over which orders arrive
let delivered = 0;
const mine = new Set(); // this run's orders; older waiting orders are served too, but not counted
const assigned = () => [...won.keys()].filter(id => mine.has(id)).length;
const creating = Promise.all(Array.from({ length: N }, async (_, i) => {
  await sleep(SPREAD * i / N);
  const make = () => api('/api/orders', { token: cust.token, body: { restaurant_id: rest.id, total: 250 }, headers: { 'idempotency-key': `k${i}` } });
  const o = await make();
  mine.add(o.id);
  assert.equal((await make()).id, o.id);
  if (i === 0) {
    assert.equal((await pay(o.id, 'wrong')).status, 401);
    assert.equal((await pay(o.id, SECRET, `e-${o.id}`)).status, 200);
    assert.equal((await pay(o.id, SECRET, `e-${o.id}`)).status, 409);
  } else await pay(o.id);
  for (const status of ['ACCEPTED', 'READY']) assert.equal((await api(`/api/orders/${o.id}/status`, { token: rest.token, body: { status } })).status, 200);
  return o.id;
}));
let failed; creating.catch(e => { failed = e; });
const won = new Map(), active = {}, target = N;
while (assigned() < target && Date.now() - begin < 600000) {
  if (failed) throw failed;
  await Promise.all(a.riders.map(async r => {
    for (const f of (await api(`/api/riders/${r.id}/offers`, { token: r.token })).offers) {
      const url = `/api/riders/${r.id}/offers/${f.offer_id}/accept`;
      const both = await Promise.all([api(url, { token: r.token, method: 'POST' }), api(url, { token: r.token, method: 'POST' })]);
      const ok = both.filter(x => x.status === 200).length;
      assert.ok(ok <= 1, 'accepted twice');
      if (!ok) continue;
      assert.ok(!won.has(f.order_id), 'two riders for one order'); won.set(f.order_id, r.id);
      active[r.id] = (active[r.id] || 0) + 1;
      assert.ok(active[r.id] <= 2, 'over capacity');
      setTimeout(async () => { // deliver, which frees capacity for waiting orders
        active[r.id]--;
        for (const status of ['PICKED_UP', 'DELIVERED']) {
          const res = await api(`/api/orders/${f.order_id}/status`, { token: r.token, body: { status } });
          assert.equal(res.status, 200, `${status} failed`);
        }
        if (mine.has(f.order_id)) delivered++;
      }, 5000);
    }
  }));
  await sleep(2000);
}
const orders = await creating;
while (delivered < assigned() && Date.now() - begin < 600000) await sleep(500);
clearInterval(moving);
const s = await api('/api/support/ask', { token: cust.token, body: { order_id: orders.find(id => !won.has(id)) ?? orders[0], question: 'where is my order?' } });
assert.ok(s.answer);
assert.equal(assigned(), target, 'not all orders of this run were assigned');
assert.equal(delivered, target);
console.log(`PASS assigned ${assigned()}/${target}, older orders also served ${won.size - assigned()}, delivered ${delivered}, end to end ${(Date.now() - begin) / 1000}s`);
process.exit(0);