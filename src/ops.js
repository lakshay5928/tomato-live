import { q, redis } from './db.js';
import { delayReason } from './support.js';

let cache = { at: 0 };
// surge = more waiting orders than free carrying slots among online riders
export async function surge() {
  if (Date.now() - cache.at < 5000) return cache;
  const ids = await redis.zrange('riders', 0, -1);
  const alive = ids.length ? await redis.mget(ids.map(x => `alive:${x}`)) : [];
  const online = ids.filter((_, i) => alive[i]);
  const [s] = await q(`SELECT (SELECT count(*)::int FROM orders WHERE status='READY' AND rider_id IS NULL) AS waiting,
    (SELECT coalesce(sum(capacity-load),0)::int FROM users WHERE id=ANY($1::uuid[])) AS slots`, [online]);
  return (cache = { at: Date.now(), waiting: s.waiting, online_riders: online.length, free_slots: s.slots, surge: s.waiting > s.slots });
}

export async function overview() {
  const orders = await q('SELECT status, count(*)::int AS n FROM orders GROUP BY status');
  const open = await q(`SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') ORDER BY created_at DESC LIMIT 500`);
  const delays = {};
  for (const o of open) { const r = delayReason(o); if (r !== 'NONE') delays[r] = (delays[r] || 0) + 1; }
  const recent = await q('SELECT order_id, data->>\'selected\' AS rider_id, data->>\'reason\' AS reason FROM dispatch_log ORDER BY id DESC LIMIT 10');
  const { at, ...load } = await surge();
  return { orders: Object.fromEntries(orders.map(x => [x.status, x.n])), delays, ...load, recent };
}

export async function copilot(question) {
  const data = await overview();
  let answer = `Waiting orders: ${data.waiting}. Online riders: ${data.online_riders}. Free slots: ${data.free_slots}. Surge: ${data.surge ? 'yes' : 'no'}.`;
  let source = 'template';
  if (process.env.GROQ_API_KEY) {
    try {
      const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST', signal: AbortSignal.timeout(10000),
        headers: { authorization: `Bearer ${process.env.GROQ_API_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: process.env.LLM_MODEL || 'openai/gpt-oss-120b', max_completion_tokens: 800, reasoning_effort: 'low',
          messages: [{ role: 'system', content: `You help food delivery operations. Use only this live data, never invent numbers. Suggestions are advice only.\n${JSON.stringify(data)}` },
            { role: 'user', content: question }] })
      });
      const text = r.ok && (await r.json()).choices[0].message.content;
      if (text) { answer = text; source = 'llm'; }
    } catch (e) { console.error('copilot', e.message); }
  }
  return { answer, source };
}
