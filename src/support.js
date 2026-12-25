import { q, fail } from './db.js';
import { track } from './eta.js';

export function delayReason(o) {
  if (['DELIVERED', 'CANCELLED'].includes(o.status)) return 'NONE';
  const mins = (Date.now() - new Date(o.created_at)) / 60000;
  if (!o.paid) return 'PAYMENT_PENDING';
  if (o.status === 'READY' && !o.rider_id) return 'NO_RIDER_AVAILABLE';
  if (['PLACED', 'ACCEPTED'].includes(o.status) && mins > 20) return 'RESTAURANT_DELAY';
  if (mins > 45) return 'DELIVERY_DELAY';
  return 'NONE';
}

const tools = [{ type: 'function', function: { name: 'get_order_status',
  description: 'Real status, delay reason and ETA of the customer order', parameters: { type: 'object', properties: {} } } }];

export async function ask(userId, { order_id, question }) {
  if (typeof question !== 'string' || question.length > 500) fail(400, 'VALIDATION', 'question required (max 500)');
  // ownership is enforced here, never decided by the model
  const [o] = await q(`SELECT * FROM orders WHERE customer_id=$1 AND ($2::uuid IS NULL OR id=$2)
    ORDER BY created_at DESC LIMIT 1`, [userId, order_id ?? null]);
  if (!o) fail(404, 'NOT_FOUND', 'Order not found');
  const data = { order_id: o.id, status: o.status, delay_reason: delayReason(o), rider_assigned: !!o.rider_id, ...(await track(o)) };
  const fallback = `Your order is ${data.status}. Rider assigned: ${data.rider_assigned ? 'yes' : 'no'}. Delay reason: ${data.delay_reason}.${data.eta_seconds === null ? '' : ` ETA about ${Math.ceil(data.eta_seconds / 60)} min.`}`;
  let answer = fallback, used = 'template';
  if (process.env.GROQ_API_KEY) {
    try {
      const call = async (messages, tool_choice) => {
        const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
          method: 'POST', signal: AbortSignal.timeout(10000),
          headers: { authorization: `Bearer ${process.env.GROQ_API_KEY}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: process.env.LLM_MODEL || 'openai/gpt-oss-120b', max_completion_tokens: 800,
            reasoning_effort: 'low', tools, tool_choice, messages })
        });
        if (!r.ok) throw new Error(`Groq ${r.status}`); // includes free-tier rate limits
        return (await r.json()).choices[0].message;
      };
      const messages = [{ role: 'system', content: 'You are food delivery support. State only facts from the tool result. Never invent a status or time.' },
        { role: 'user', content: question }];
      const first = await call(messages, { type: 'function', function: { name: 'get_order_status' } });
      messages.push({ role: 'assistant', content: first.content ?? '', tool_calls: first.tool_calls },
        { role: 'tool', tool_call_id: first.tool_calls[0].id, content: JSON.stringify(data) });
      const text = (await call(messages, 'none')).content;
      if (text) { answer = text; used = 'llm'; }
    } catch (e) { console.error('support', e.message); }
  }
  return { ...data, answer, source: used };
}
