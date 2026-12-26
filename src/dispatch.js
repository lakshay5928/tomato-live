import { q, tx, redis } from './db.js';
import { surge } from './ops.js';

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

    // accepted, but the rider went silent before pickup: take the order back and offer it again
    if (o.status === 'READY' && o.rider_id) {
      if (await redis.exists(`alive:${o.rider_id}`)) { await later(15); return true; } // keep watching until pickup
      const freed = await q(`UPDATE offers SET status='revoked' WHERE order_id=$1 AND status='accepted' RETURNING rider_id`, [id]);
      for (const x of freed) await q('UPDATE users SET load=load-1 WHERE id=$1', [x.rider_id]);
      await q('UPDATE orders SET rider_id=NULL WHERE id=$1', [id]);
      await later(0);
      return true;
    }
    if (o.status !== 'READY') { await q('DELETE FROM jobs WHERE order_id=$1', [id]); return true; }
    if ((await q(`SELECT 1 FROM offers WHERE order_id=$1 AND status='pending'`, [id])).length) { await later(1); return true; }

    const [r] = await q('SELECT lat,lng FROM users WHERE id=$1', [o.restaurant_id]);
    const radius = (await surge()).surge ? 8 : 5; // surge: search wider
    const found = await redis.geosearch('riders', 'FROMLONLAT', r.lng, r.lat, 'BYRADIUS', radius, 'km', 'ASC', 'WITHDIST');
    const near = found.map(x => x[0]), dist = Object.fromEntries(found.map(([m, d]) => [m, +d]));
    if (!near.length) { parked = true; await q(`UPDATE jobs SET run_at='infinity' WHERE order_id=$1`, [id]); return true; }
    const tried = new Set((await q(`SELECT rider_id FROM offers WHERE order_id=$1 AND expires_at>now()-interval '2 minutes'`, [id])).map(x => x.rider_id));

    // one query for free riders, so full riders cost nothing while orders wait
    const free = new Set((await q('SELECT id FROM users WHERE id = ANY($1::uuid[]) AND load<capacity', [near])).map(x => x.id));
    // one MGET for all liveness keys instead of one Redis call per rider
    const alive = near.length ? await redis.mget(near.map(x => `alive:${x}`)) : [];
    const dead = near.filter((_, i) => !alive[i]);
    if (dead.length) await redis.zrem('riders', ...dead); // silent 60s = offline
    const eligible = near.filter((x, i) => alive[i] && free.has(x) && !tried.has(x));
    // batching: a rider already collecting from this restaurant for a drop within 2 km, at most 1 km farther than the nearest
    const [mate] = await q(`SELECT rider_id FROM orders WHERE restaurant_id=$1 AND status IN ('ACCEPTED','READY') AND rider_id=ANY($2::uuid[])
      AND 111*sqrt((lat-$3)^2 + ((lng-$4)*cos(radians($3)))^2) < 2 LIMIT 1`, [o.restaurant_id, eligible, o.lat, o.lng]);
    const batch = mate && dist[mate.rider_id] <= dist[eligible[0]] + 1 ? mate.rider_id : null;
    if (batch) eligible.sort((x, y) => (y === batch) - (x === batch));
    for (const rider of eligible) {
      // atomic capacity reservation; SKIP LOCKED avoids waiting on busy riders
      const got = await q(`UPDATE users SET load=load+1 WHERE id=(SELECT id FROM users
        WHERE id=$1 AND load<capacity FOR NO KEY UPDATE SKIP LOCKED) RETURNING id`, [rider]);
      if (!got.length) continue;
      await q(`INSERT INTO offers(order_id,rider_id,expires_at) VALUES($1,$2,now()+interval '30 seconds')`, [id, rider]);
      // record why this rider was chosen and why others were not
      const candidates = near.slice(0, 10).map((x, i) => ({ rider_id: x, km: dist[x],
        result: x === rider ? 'selected' : !alive[i] ? 'offline' : !free.has(x) ? 'capacity_full' : tried.has(x) ? 'already_offered' : 'not_chosen' }));
      await q('INSERT INTO dispatch_log(order_id,data) VALUES($1,$2)', [id, JSON.stringify({ selected: rider, radius_km: radius,
        reason: rider === batch ? 'batched_same_route' : 'nearest_eligible', candidates })]);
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