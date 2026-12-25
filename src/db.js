import pg from 'pg';
import Redis from 'ioredis';
export const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 20 });
export const redis = new Redis(process.env.REDIS_URL);
// free hosts drop idle connections; log instead of crashing
pool.on('error', e => console.error('pg', e.message));
redis.on('error', e => console.error('redis', e.message));
export const q = async (sql, p) => (await pool.query(sql, p)).rows;

// run fn inside one transaction
export async function tx(fn) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const out = await fn(async (sql, p) => (await c.query(sql, p)).rows);
    await c.query('COMMIT');
    return out;
  } catch (e) { await c.query('ROLLBACK'); throw e; }
  finally { c.release(); }
}

export class AppError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
export const fail = (s, c, m) => { throw new AppError(s, c, m); };
