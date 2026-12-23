// Runs the app with made-up accounts and events, in memory and on this computer only.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { createHandler } from './lib/app.js';
import { hashPassword } from './lib/auth.js';
import { migrate } from './lib/db.js';
import { openMemory } from './lib/memory-db.js';

const db = await openMemory();
await migrate(db);
const password = await hashPassword('demo1234');
for (const [username, name, role] of [
  ['admin', 'Ana Villanueva', 'admin'], ['doctor', 'Dr. Marco Reyes', 'doctor'], ['staff', 'Liza Santos', 'staff'],
]) await db.query('INSERT INTO calendar.users (username, name, role, password, must_change) VALUES ($1, $2, $3, $4, false)', [username, name, role, password]);

const now = new Date();
const day = (n) => {
  const d = new Date(now.getFullYear(), now.getMonth(), n);
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((x) => String(x).padStart(2, '0')).join('-');
};
const today = now.getDate();
for (const [title, category, from, to, start, end, location, notes, by] of [
  ['Department heads meeting', 'meeting', 2, 2, '09:00', '10:30', 'Conference room', 'Bring the monthly census.', 1],
  ['Pediatrics clinic', 'duty', 4, 4, '08:00', '12:00', 'Room 3', '', 2],
  ['Infection control training', 'training', 8, 9, '13:00', '16:00', 'Training hall', 'Required for all new staff.', 1],
  ['Dr. Reyes on leave', 'leave', 14, 16, null, null, '', 'Dr. Cruz covers.', 2],
  ['Supplies delivery', 'other', 11, 11, '10:00', '11:00', 'Loading bay', '', 3],
  ['Pediatrics clinic', 'duty', 18, 18, '08:00', '12:00', 'Room 3', '', 2],
  ['Morning huddle', 'meeting', today, today, '08:00', '08:20', 'Nurses’ station', '', 3],
  ['Overnight duty', 'duty', today, today + 1, '22:00', '06:00', 'Emergency room', '', 2],
  ['Fire drill', 'training', today, today, '15:00', '15:30', 'Whole building', 'Assemble at the front parking area.', 1],
  ['Medical mission planning', 'meeting', today + 2, today + 2, '10:00', '11:00', 'Conference room', '', 1],
  ['Equipment inspection', 'other', today + 3, today + 3, '13:00', '15:00', 'Laboratory', '', 3],
  ['Clinic closed', 'holiday', 25, 25, null, null, '', '', 1],
]) {
  await db.query(`INSERT INTO calendar.events
    (title, category, start_date, end_date, start_time, end_time, location, notes, created_by, updated_by, updated_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9, $10)`,
  [title, category, day(from), day(to), start, end, location, notes, by, Date.now()]);
}

// Stands in for what Vercel does: serve public/ with the headers from vercel.json, and pass /api/ on.
const { headers } = JSON.parse(await readFile(new URL('vercel.json', import.meta.url)));
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' };
const { REALTIME_URL: url, REALTIME_KEY: key } = process.env; // only for testing the live signal
const api = createHandler(db, { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, realtime: url && { url, key } });

async function serve(req, res) {
  const { pathname } = new URL(req.url, 'http://localhost');
  if (pathname.startsWith('/api/')) return api(req, res);
  const file = /^\/[\w-]+\.\w+$/.test(pathname) ? pathname.slice(1) : 'index.html';
  const body = await readFile(new URL(`public/${file}`, import.meta.url)).catch(() => null);
  for (const h of headers[0].headers) res.setHeader(h.key, h.value);
  res.writeHead(body ? 200 : 404, { 'Content-Type': TYPES[extname(file)] || 'text/plain' });
  res.end(body);
}

const port = Number(process.env.PORT) || 3000;
createServer(serve).listen(port, '127.0.0.1', () => console.log(
  `Demo running at http://localhost:${port}\nSign in as admin, doctor or staff. Password for all three: demo1234\nNothing is saved when you stop it.`));
