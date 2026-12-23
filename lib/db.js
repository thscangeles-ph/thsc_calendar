import supabaseCa from './supabase-ca.js';

// The tables live in their own schema because Supabase publishes the "public" one through its web API.
const SCHEMA = `
  CREATE SCHEMA IF NOT EXISTS calendar;
  CREATE TABLE IF NOT EXISTS calendar.users (
    id SERIAL PRIMARY KEY,
    username TEXT NOT NULL,
    name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('staff','doctor','admin')),
    password TEXT NOT NULL,
    must_change BOOLEAN NOT NULL DEFAULT true,
    active BOOLEAN NOT NULL DEFAULT true
  );
  CREATE UNIQUE INDEX IF NOT EXISTS users_username ON calendar.users (lower(username));
  -- Moments in time are milliseconds since 1970.
  CREATE TABLE IF NOT EXISTS calendar.sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES calendar.users(id) ON DELETE CASCADE,
    expires_at DOUBLE PRECISION NOT NULL
  );
  CREATE TABLE IF NOT EXISTS calendar.login_attempts (
    key TEXT PRIMARY KEY,
    count INTEGER NOT NULL,
    until DOUBLE PRECISION NOT NULL
  );
  -- Dates and times are the clinic's wall-clock values, so no time zone conversion applies.
  CREATE TABLE IF NOT EXISTS calendar.events (
    id SERIAL PRIMARY KEY,
    title TEXT NOT NULL,
    category TEXT NOT NULL,
    start_date TEXT NOT NULL,
    end_date TEXT NOT NULL,
    start_time TEXT,
    end_time TEXT,
    location TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    created_by INTEGER NOT NULL REFERENCES calendar.users(id),
    updated_by INTEGER NOT NULL REFERENCES calendar.users(id),
    updated_at DOUBLE PRECISION NOT NULL,
    version INTEGER NOT NULL DEFAULT 1
  );
  CREATE INDEX IF NOT EXISTS events_dates ON calendar.events (start_date, end_date);
  -- One row per reminder sent out; the unique key is what stops repeats.
  CREATE TABLE IF NOT EXISTS calendar.reminders (
    id SERIAL PRIMARY KEY,
    event_id INTEGER NOT NULL REFERENCES calendar.events(id) ON DELETE CASCADE,
    days INTEGER NOT NULL,
    due DOUBLE PRECISION NOT NULL,
    UNIQUE (event_id, days, due)
  );
  CREATE TABLE IF NOT EXISTS calendar.reminders_seen (
    user_id INTEGER PRIMARY KEY REFERENCES calendar.users(id) ON DELETE CASCADE,
    last_id INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS calendar.push_subscriptions (
    endpoint TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES calendar.users(id) ON DELETE CASCADE,
    keys JSONB NOT NULL
  );
  -- What happened, in order, so that every open screen can catch up.
  CREATE TABLE IF NOT EXISTS calendar.changes (
    id SERIAL PRIMARY KEY,
    at DOUBLE PRECISION NOT NULL,
    message JSONB NOT NULL
  );
  CREATE TABLE IF NOT EXISTS calendar.settings (key TEXT PRIMARY KEY, value JSONB NOT NULL);
`;
const LOCK = 'SELECT pg_advisory_xact_lock(7411)';

// Both kinds of database give { query(sql, params) -> rows, write(fn) }. Writes run one at a
// time, so a check made inside write() still holds when it saves, and changes are numbered in order.
export function openPostgres(url, attach = () => {}) {
  let pool;
  const ready = import('pg').then(({ default: pg }) => {
    const u = new URL(url);
    const supabase = /\.supabase\.(co|com)$/.test(u.hostname);
    if (supabase) u.searchParams.delete('sslmode'); // it would override the certificate below
    pool = new pg.Pool({
      connectionString: u.href, max: 5, idleTimeoutMillis: 5000, connectionTimeoutMillis: 10_000,
      ...(supabase && { ssl: { ca: supabaseCa, checkServerIdentity: () => undefined } }),
    });
    pool.on('error', (err) => console.error('Idle database connection failed:', err.message));
    attach(pool);
  });
  const using = (client) => async (sql, params) => (await client.query(sql, params)).rows;
  return {
    async query(sql, params) { await ready; return using(pool)(sql, params); },
    async write(fn) {
      await ready;
      const client = await pool.connect();
      let failure;
      try {
        await client.query('BEGIN');
        await client.query(LOCK);
        const result = await fn(using(client));
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch((e) => { failure = e; });
        throw err;
      } finally {
        client.release(failure); // a connection that could not roll back is thrown away
      }
    },
    async close() { await ready; await pool.end(); },
  };
}

export const migrate = (db) => db.write((q) => q(SCHEMA));
