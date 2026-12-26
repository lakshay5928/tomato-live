import express from 'express';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { pool, q, tx, redis, fail } from './db.js';
import { startWorkers, wake, unpark } from './dispatch.js';
import { ask } from './support.js';
import { spec, page } from './docs.js';
import { track } from './eta.js';
import { limit } from './limit.js';
import { overview, copilot, surge } from './ops.js';
import { delayReason } from './support.js';

const { JWT_SECRET, WEBHOOK_SECRET } = process.env;
if (!JWT_SECRET || !WEBHOOK_SECRET) throw new Error('JWT_SECRET and WEBHOOK_SECRET are required');
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ verify: (req, _res, buf) => { req.raw = buf; } }));

const sign = u => jwt.sign({ id: u.id, role: u.role }, JWT_SECRET, { expiresIn: '7d' });
const auth = (...roles) => (req, _res, next) => {
  const t = req.headers.authorization?.replace('Bearer ', '') || req.query.token;
  try { req.user = jwt.verify(t, JWT_SECRET); } catch { fail(401, 'UNAUTHORIZED', 'Valid token required'); }
  if (roles.length && !roles.includes(req.user.role)) fail(403, 'FORBIDDEN', 'Role not allowed');
  next();
};
const isPoint = p => Number.isFinite(p?.lat) && Number.isFinite(p?.lng) && Math.abs(p.lat) <= 85 && Math.abs(p.lng) <= 180;
const own = (req) => { if (req.params.id !== req.user.id) fail(403, 'FORBIDDEN', 'Not your account'); };
const view = o => ({ id: o.id, status: o.status, total: Number(o.total), paid: o.paid, rider_id: o.rider_id, restaurant_id: o.restaurant_id });

app.post('/api/auth/register', limit('register', 30), async (req, res) => {
  const { email, password, role, location } = req.body ?? {};
  if (typeof email !== 'string' || typeof password !== 'string' || password.length < 8 || !['customer', 'restaurant', 'rider'].includes(role))
    fail(400, 'VALIDATION', 'email, password (8+) and role required');
  if (role === 'restaurant' && !isPoint(location)) fail(400, 'VALIDATION', 'location {lat,lng} required');
  const [u] = await q('INSERT INTO users(role,email,password,lat,lng) VALUES($1,$2,$3,$4,$5) RETURNING id,role',
    [role, email, await bcrypt.hash(password, 10), location?.lat, location?.lng]);
  res.status(201).json({ id: u.id, token: sign(u) });
});
app.post('/api/auth/login', limit('login', 30), async (req, res) => {
  const [u] = await q('SELECT * FROM users WHERE email=$1', [req.body?.email]);
  if (!u || !(await bcrypt.compare(String(req.body.password), u.password))) fail(401, 'UNAUTHORIZED', 'Wrong credentials');
  res.json({ id: u.id, token: sign(u) });
});

app.post('/api/eval/actors', async (req, res) => {
  if (process.env.EVAL_ENABLED !== 'true') fail(404, 'NOT_FOUND', 'Not found');
  const { riders = 0, restaurants = 0, customers = 0, near, rider_capacity = 2 } = req.body ?? {};
  if (!isPoint(near)) fail(400, 'VALIDATION', 'near {lat,lng} required');
  const make = (n, role) => Promise.all(Array.from({ length: n }, async () => {
    const [u] = await q('INSERT INTO users(role,lat,lng,capacity) VALUES($1,$2,$3,$4) RETURNING id,role,capacity',
      [role, near.lat, near.lng, rider_capacity]);
    return { id: u.id, token: sign(u), ...(role === 'rider' && { capacity: u.capacity }) };
  }));
  res.json({ riders: await make(riders, 'rider'), restaurants: await make(restaurants, 'restaurant'), customers: await make(customers, 'customer') });
});

app.post('/api/orders', auth('customer'), async (req, res) => {
  const key = req.headers['idempotency-key'];
  const { restaurant_id, items, drop } = req.body ?? {};
  const total = req.body?.total ?? items?.reduce?.((s, i) => s + i.price * (i.qty ?? 1), 0);
  if (!key || !restaurant_id || !(total > 0) || (drop && !isPoint(drop)))
    fail(400, 'VALIDATION', 'Idempotency-Key, restaurant_id and total or items required');
  const [r] = await q(`SELECT lat,lng FROM users WHERE id=$1 AND role='restaurant'`, [restaurant_id]);
  if (!r) fail(404, 'NOT_FOUND', 'Restaurant not found');
  const hash = crypto.createHash('sha256').update(JSON.stringify([restaurant_id, total, drop?.lat, drop?.lng])).digest('hex');
  const [made] = await q(`INSERT INTO orders(customer_id,restaurant_id,total,lat,lng,idem_key,req_hash) VALUES($1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT(customer_id,idem_key) DO NOTHING RETURNING *`, [req.user.id, restaurant_id, total, drop?.lat ?? r.lat, drop?.lng ?? r.lng, key, hash]);
  const o = made ?? (await q('SELECT * FROM orders WHERE customer_id=$1 AND idem_key=$2', [req.user.id, key]))[0];
  if (!made && o.req_hash !== hash) fail(409, 'IDEMPOTENCY_CONFLICT', 'Key already used with a different request');
  res.status(made ? 201 : 200).json(view(o));
});

// target status: [allowed current statuses, allowed roles]
const RULES = {
  ACCEPTED: [['PLACED'], ['restaurant']],
  READY: [['ACCEPTED'], ['restaurant']],
  PICKED_UP: [['READY'], ['rider']],
  DELIVERED: [['PICKED_UP'], ['rider']],
  CANCELLED: [['PLACED', 'ACCEPTED', 'READY'], ['customer', 'restaurant', 'admin']]
};
const mine = (o, u) => u.role === 'admin' || o[`${u.role}_id`] === u.id;

app.post('/api/orders/:id/status', auth(), async (req, res) => {
  const to = req.body?.status;
  if (!Object.hasOwn(RULES, to)) fail(400, 'VALIDATION', 'Unknown status');
  const [from, roles] = RULES[to];
  const out = await tx(async q => {
    const [o] = await q('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [req.params.id]);
    if (!o) fail(404, 'NOT_FOUND', 'Order not found');
    if (!roles.includes(req.user.role) || !mine(o, req.user)) fail(403, 'FORBIDDEN', 'Not allowed');
    if (!from.includes(o.status) || (to === 'CANCELLED' && o.status === 'READY' && req.user.role !== 'admin'))
      fail(409, 'ILLEGAL_TRANSITION', `${o.status} -> ${to}`);
    if (to === 'ACCEPTED' && !o.paid) fail(409, 'NOT_PAID', 'Payment pending');
    if (to === 'DELIVERED' || to === 'CANCELLED') {
      const freed = await q(`UPDATE offers SET status='closed' WHERE order_id=$1 AND status IN ('pending','accepted') RETURNING rider_id`, [o.id]);
      for (const f of freed) await q('UPDATE users SET load=load-1 WHERE id=$1', [f.rider_id]);
    }
    if (to === 'READY') await q('INSERT INTO jobs(order_id) VALUES($1) ON CONFLICT DO NOTHING', [o.id]);
    const [n] = await q(`UPDATE orders SET status=$2, ready_at=CASE WHEN $2='READY' THEN now() ELSE ready_at END WHERE id=$1 RETURNING *`, [o.id, to]);
    return n;
  });
  if (to === 'READY') wake();
  res.json(view(out));
});

app.get('/api/orders/:id', auth(), async (req, res) => {
  const [o] = await q('SELECT * FROM orders WHERE id=$1', [req.params.id]);
  if (!o || !mine(o, req.user)) fail(404, 'NOT_FOUND', 'Order not found');
  res.json(view(o));
});

app.post('/api/riders/:id/location', auth('rider'), async (req, res) => {
  own(req);
  if (!isPoint(req.body)) fail(400, 'VALIDATION', 'lat and lng required');
  await redis.multi().geoadd('riders', req.body.lng, req.body.lat, req.user.id).set(`alive:${req.user.id}`, 1, 'EX', 60).exec();
  await unpark();
  res.json({ ok: true });
});
app.get('/api/riders/:id/offers', auth('rider'), async (req, res) => {
  own(req);
  res.json({ offers: await q(`SELECT id AS offer_id, order_id FROM offers WHERE rider_id=$1 AND status='pending' AND expires_at>now()`, [req.user.id]) });
});
app.post('/api/riders/:id/offers/:offerId/accept', auth('rider'), async (req, res) => {
  own(req);
  await tx(async q => {
    const [f] = await q('SELECT order_id FROM offers WHERE id=$1 AND rider_id=$2', [req.params.offerId, req.user.id]);
    if (!f) fail(404, 'NOT_FOUND', 'Offer not found');
    await q('SELECT 1 FROM orders WHERE id=$1 FOR UPDATE', [f.order_id]); // same lock order everywhere
    const ok = await q(`UPDATE offers SET status='accepted' WHERE id=$1 AND status='pending' AND expires_at>clock_timestamp() RETURNING id`, [req.params.offerId]);
    if (!ok.length) fail(409, 'OFFER_EXPIRED', 'Offer no longer available');
    await q('UPDATE orders SET rider_id=$2 WHERE id=$1', [f.order_id, req.user.id]);
  });
  res.json({ ok: true });
});

app.post('/api/payments/webhook', async (req, res) => {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(req.headers['x-signature'] ?? '');
  if (!m || !req.raw || Math.abs(Date.now() / 1000 - m[1]) > 300) fail(401, 'BAD_SIGNATURE', 'Invalid signature');
  const good = crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${m[1]}.`).update(req.raw).digest();
  if (!crypto.timingSafeEqual(good, Buffer.from(m[2], 'hex'))) fail(401, 'BAD_SIGNATURE', 'Invalid signature');
  const { id, type, data } = req.body ?? {};
  if (!id || type !== 'payment.succeeded' || !data?.order_id) fail(400, 'VALIDATION', 'Bad event');
  await tx(async q => {
    if (!(await q('INSERT INTO webhook_events VALUES($1) ON CONFLICT DO NOTHING RETURNING id', [id])).length)
      fail(409, 'DUPLICATE_EVENT', 'Already processed');
    const paid = await q('UPDATE orders SET paid=true WHERE id=$1 AND total=$2 RETURNING id', [data.order_id, data.amount]);
    if (!paid.length) fail(400, 'MISMATCH', 'Order or amount mismatch');
  });
  res.json({ ok: true });
});

app.get('/api/orders/:id/track', auth('customer'), async (req, res) => {
  const load = async () => (await q('SELECT * FROM orders WHERE id=$1 AND customer_id=$2', [req.params.id, req.user.id]))[0];
  if (!(await load())) fail(404, 'NOT_FOUND', 'Order not found');
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' }).flushHeaders();
  const push = async () => {
    const o = await load();
    res.write(`data: ${JSON.stringify({ order_id: o.id, status: o.status, ...(await track(o)) })}\n\n`);
  };
  const safe = () => push().catch(e => console.error('sse', e.message));
  await safe();
  const timer = setInterval(safe, 2000);
  req.on('close', () => clearInterval(timer));
});

app.post('/api/support/ask', auth('customer'), limit('support', 20), async (req, res) => res.json(await ask(req.user.id, req.body ?? {})));
app.get('/api/ops/delays', auth('admin'), async (_req, res) => {
  const open = await q(`SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') ORDER BY created_at LIMIT 500`);
  const delayed = open.map(o => ({ order_id: o.id, status: o.status, delay_reason: delayReason(o) })).filter(x => x.delay_reason !== 'NONE');
  const counts = {};
  for (const d of delayed) counts[d.delay_reason] = (counts[d.delay_reason] || 0) + 1;
  res.json({ counts, orders: delayed });
});
app.get('/api/ops/overview', auth('admin'), async (_req, res) => res.json(await overview()));
app.get('/api/ops/surge', auth('admin'), async (_req, res) => res.json(await surge()));
app.get('/api/ops/orders/:id/explanation', auth('admin'), async (req, res) =>
  res.json({ decisions: await q('SELECT at, data FROM dispatch_log WHERE order_id=$1 ORDER BY id', [req.params.id]) }));
app.post('/api/ops/ask', auth('admin'), limit('ops', 10), async (req, res) => {
  const { question } = req.body ?? {};
  if (typeof question !== 'string' || !question || question.length > 500) fail(400, 'VALIDATION', 'question required (max 500)');
  res.json(await copilot(question));
});
app.use(express.static(import.meta.dirname + '/../public', { extensions: ['html'] }));
app.get('/health', (_req, res) => res.json({ ok: true })); // no DB call
app.get('/openapi.json', (_req, res) => res.json(spec));
app.get('/docs', (_req, res) => res.type('html').send(page));

app.use(() => fail(404, 'NOT_FOUND', 'Route not found'));
app.use((e, _req, res, _next) => {
  const map = { '22P02': [400, 'VALIDATION'], '23505': [409, 'CONFLICT'] };
  const [status, code] = map[e.code] ?? [e.status ?? 500, e.status ? (e.code ?? 'BAD_REQUEST') : 'INTERNAL'];
  if (status === 500) console.error(e);
  res.status(status).json({ error: { code, message: status === 500 ? 'Something went wrong' : e.message } });
});

// Schema changes lock tables, so run them only when needed: during a deploy the old instance is still working
async function migrate() {
  const ready = await q(`SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='orders' AND column_name='req_hash'`);
  if (ready.length && (await q(`SELECT to_regclass('dispatch_log') AS t`))[0].t) return;
  for (let attempt = 1; ; attempt++) {
    try { return await pool.query(fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8')); }
    catch (e) {
      if (e.code !== '40P01' || attempt === 5) throw e; // 40P01 = deadlock
      await new Promise(r => setTimeout(r, 1000 * attempt));
    }
  }
}
await migrate();
const { ADMIN_EMAIL, ADMIN_PASSWORD } = process.env;
if (ADMIN_EMAIL && ADMIN_PASSWORD) await q(`INSERT INTO users(role,email,password) VALUES('admin',$1,$2) ON CONFLICT DO NOTHING`, [ADMIN_EMAIL, await bcrypt.hash(ADMIN_PASSWORD, 10)]);
startWorkers();
app.listen(process.env.PORT || 3000, () => console.log('up'));