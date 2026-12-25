import { redis, fail } from './db.js';
export const limit = (name, max) => async (req, res, next) => {
  const key = `rl:${name}:${req.user?.id ?? req.ip}:${Math.floor(Date.now() / 60000)}`;
  const [[, n]] = await redis.multi().incr(key).expire(key, 60).exec();
  if (n > max) { res.set('Retry-After', '60'); fail(429, 'RATE_LIMITED', 'Too many requests'); }
  next();
};
