// Load + race test: BASE=https://your-app node scripts/simulate.js
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
const BASE = process.env.BASE || 'http://localhost:3000', N = +(process.env.ORDERS || 300), R = +(process.env.RIDERS || 100);
const SECRET = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test', near = { lat: 24.58, lng: 73.68 };
const api = async (path, { token, body, raw, headers = {}, method } = {}) => {
  const r = await fetch(BASE + path, { method: method || (body || raw ? 'POST' : 'GET'), body: raw ?? (body && JSON.stringify(body)),
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }), ...headers } });
  const j = await r.json(); return { ...j, status: r.status, order_status: j.status };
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
const orders = await Promise.all(Array.from({ length: N }, async (_, i) => {
  const make = () => api('/api/orders', { token: cust.token, body: { restaurant_id: rest.id, total: 250 }, headers: { 'idempotency-key': `k${i}` } });
  const o = await make();
  assert.equal((await make()).id, o.id);
  if (i === 0) {
    assert.equal((await pay(o.id, 'wrong')).status, 401);
    assert.equal((await pay(o.id, SECRET, `e-${o.id}`)).status, 200);
    assert.equal((await pay(o.id, SECRET, `e-${o.id}`)).status, 409);
  } else await pay(o.id);
  for (const status of ['ACCEPTED', 'READY']) assert.equal((await api(`/api/orders/${o.id}/status`, { token: rest.token, body: { status } })).status, 200);
  return o.id;
}));
const won = new Map(), active = {}, start = Date.now(), target = N;
while (won.size < target && Date.now() - start < 120000) {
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
        for (const status of ['PICKED_UP', 'DELIVERED']) await api(`/api/orders/${f.order_id}/status`, { token: r.token, body: { status } });
      }, 5000);
    }
  }));
  await new Promise(s => setTimeout(s, 500));
}
clearInterval(moving);
const s = await api('/api/support/ask', { token: cust.token, body: { order_id: orders.find(id => !won.has(id)) ?? orders[0], question: 'where is my order?' } });
assert.ok(s.answer);
console.log(`PASS assigned ${won.size}/${target} in ${(Date.now() - start) / 1000}s`);
assert.equal(won.size, target);
process.exit(0);
