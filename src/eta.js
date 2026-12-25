import { q, redis } from './db.js';
const km = (a, b) => 111 * Math.hypot(a.lat - b.lat, (a.lng - b.lng) * Math.cos(a.lat * Math.PI / 180));
// live rider position and ETA; used by both tracking and support
export async function track(o) {
  if (!o.rider_id || ['DELIVERED', 'CANCELLED'].includes(o.status)) return { rider: null, eta_seconds: null };
  const [pos] = await redis.geopos('riders', o.rider_id);
  if (!pos || !(await redis.exists(`alive:${o.rider_id}`))) return { rider: null, eta_seconds: null };
  const rider = { lng: +pos[0], lat: +pos[1] };
  const [r] = await q('SELECT lat,lng FROM users WHERE id=$1', [o.restaurant_id]);
  const dist = o.status === 'PICKED_UP' ? km(rider, o) : km(rider, r) + km(r, o);
  return { rider, eta_seconds: Math.round(dist / 20 * 3600) };
}
