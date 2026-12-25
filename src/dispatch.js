import { q, tx, redis } from './db.js';

// Idle = no DB queries, so a free serverless Postgres can sleep
let version = 0, waiters = [], parked = true;
export function wake() { version++; waiters.splice(0).forEach(r => r()); }
export async function unpark() { // a rider pinged: retry orders that had nobody online
  if (!parked) return;
  parked = false;
  await q(`UPDATE jobs SET run_at=now() WHERE run_at='infinity'`);
  wake();
}

async function runOne() {
  return tx(async q => {
    // SKIP LOCKED: parallel workers never take the same job
    const [job] = await q('SELECT order_id FROM jobs WHERE run_at<=now() ORDER BY run_at LIMIT 1 FOR UPDATE SKIP LOCKED');
    if (!job) return false;
    const id = job.order_id;
    const [o] = await q('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [id]);
    const later = s => q(`UPDATE jobs SET run_at=now()+make_interval(secs=>$2) WHERE order_id=$1`, [id, s]);

    for (const x of await q(`UPDATE offers SET status='expired' WHERE order_id=$1 AND status='pending' AND expires_at<=now() RETURNING rider_id`, [id]))
      await q('UPDATE users SET load=load-1 WHERE id=$1', [x.rider_id]);

    if (o.status !== 'READY' || o.rider_id) { await q('DELETE FROM jobs WHERE order_id=$1', [id]); return true; }
    if ((await q(`SELECT 1 FROM offers WHERE order_id=$1 AND status='pending'`, [id])).length) { await later(1); return true; }

    const [r] = await q('SELECT lat,lng FROM users WHERE id=$1', [o.restaurant_id]);
    const near = await redis.geosearch('riders', 'FROMLONLAT', r.lng, r.lat, 'BYRADIUS', 5, 'km', 'ASC');
    if (!near.length) { parked = true; await q(`UPDATE jobs SET run_at='infinity' WHERE order_id=$1`, [id]); return true; }
    const tried = new Set((await q(`SELECT rider_id FROM offers WHERE order_id=$1 AND expires_at>now()-interval '2 minutes'`, [id])).map(x => x.rider_id));

    // one query for free riders, so full riders cost nothing while orders wait
    const free = new Set((await q('SELECT id FROM users WHERE id = ANY($1::uuid[]) AND load<capacity', [near])).map(x => x.id));
    // one MGET for all liveness keys instead of one Redis call per rider
    const alive = near.length ? await redis.mget(near.map(x => `alive:${x}`)) : [];
    const dead = near.filter((_, i) => !alive[i]);
    if (dead.length) await redis.zrem('riders', ...dead); // silent 60s = offline
    for (const rider of near.filter((x, i) => alive[i] && free.has(x))) {
      if (tried.has(rider)) continue;
      // atomic capacity reservation; SKIP LOCKED avoids waiting on busy riders
      const got = await q(`UPDATE users SET load=load+1 WHERE id=(SELECT id FROM users
        WHERE id=$1 AND load<capacity FOR NO KEY UPDATE SKIP LOCKED) RETURNING id`, [rider]);
      if (!got.length) continue;
      await q(`INSERT INTO offers(order_id,rider_id,expires_at) VALUES($1,$2,now()+interval '30 seconds')`, [id, rider]);
      await later(30);
      return true;
    }
    await later(3);
    return true;
  });
}

export function startWorkers(n = 5) {
  const loop = async () => {
    let delay = 1000;
    try {
      const seen = version;
      if (await runOne()) delay = 0;
      else {
        const [{ next }] = await q(`SELECT min(run_at) AS next FROM jobs WHERE run_at<'infinity'`);
        if (next) delay = Math.min(1000, Math.max(200, new Date(next) - Date.now()));
        else { if (seen === version) await new Promise(r => waiters.push(r)); delay = 0; }
      }
    } catch (e) { console.error('dispatch', e.message); }
    setTimeout(loop, delay);
  };
  for (let i = 0; i < n; i++) loop();
}