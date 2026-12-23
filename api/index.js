// Every /api/ request on Vercel arrives here (see the rewrite in vercel.json).
import { attachDatabasePool, waitUntil } from '@vercel/functions';
import { createHandler } from '../lib/app.js';
import { openPostgres } from '../lib/db.js';
import { minuteTimer } from '../lib/timer.js';

const env = process.env;
const databaseUrl = env.POSTGRES_URL || env.DATABASE_URL;
const url = env.SUPABASE_URL || env.NEXT_PUBLIC_SUPABASE_URL;
const key = env.SUPABASE_PUBLISHABLE_KEY || env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY
  || env.SUPABASE_ANON_KEY || env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
const host = env.VERCEL_ENV === 'production' && env.VERCEL_PROJECT_PRODUCTION_URL;

function notConnected(req, res) {
  res.writeHead(503, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'No database is connected yet. Add Supabase under Storage in the Vercel project, then redeploy.' }));
}

export default databaseUrl
  ? createHandler(openPostgres(databaseUrl, attachDatabasePool), {
    timeZone: env.TIME_ZONE || undefined,
    adminUsername: env.ADMIN_USERNAME || undefined,
    adminPassword: env.ADMIN_PASSWORD,
    pushContact: env.PUSH_CONTACT || undefined,
    realtime: url && key ? { url: url.replace(/\/$/, ''), key } : undefined,
    background: waitUntil,
    setup: url && host ? minuteTimer(host) : undefined,
  })
  : notConnected;
