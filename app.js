import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { checkPassword, hashPassword, hashToken, newToken, tempPassword } from './auth.js';
import { sender, validSubscription, vapidKeys } from './push.js';
import { message, schedule, wallDate, wallNow } from './reminders.js';

const ROLES = ['staff', 'doctor', 'admin'];
const CATEGORIES = ['meeting', 'duty', 'leave', 'training', 'holiday', 'other'];
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX = 10;
const HEARTBEAT_MS = 25_000;
const DAY_MS = 24 * 60 * 60 * 1000;

const asset = (file, type) => ({ type, body: readFileSync(new URL(`./public/${file}`, import.meta.url)) });
const ASSETS = {
  '/': asset('index.html', 'text/html; charset=utf-8'),
  '/style.css': asset('style.css', 'text/css; charset=utf-8'),
  '/client.js': asset('client.js', 'text/javascript; charset=utf-8'),
  '/sw.js': asset('sw.js', 'text/javascript; charset=utf-8'),
  '/manifest.json': asset('manifest.json', 'application/manifest+json'),
  '/icon-192.png': asset('icon-192.png', 'image/png'),
  '/icon-512.png': asset('icon-512.png', 'image/png'),
  '/icon.svg': asset('icon.svg', 'image/svg+xml'),
  '/font.woff2': asset('font.woff2', 'font/woff2'),
};

class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

function text(value, label, max, required = true) {
  if (value == null) value = '';
  if (typeof value !== 'string') throw new HttpError(400, `${label} must be text.`);
  value = value.trim();
  if (required && !value) throw new HttpError(400, `${label} is required.`);
  if (value.length > max) throw new HttpError(400, `${label} must be ${max} characters or fewer.`);
  return value;
}

function date(value, label) {
  const ok = typeof value === 'string' && /^\d{4}-\d\d-\d\d$/.test(value);
  const d = ok && new Date(`${value}T00:00:00Z`);
  if (!ok || Number.isNaN(+d) || d.toISOString().slice(0, 10) !== value) {
    throw new HttpError(400, `${label} is not a valid date.`);
  }
  return value;
}

function parseEvent(b) {
  const e = {
    title: text(b.title, 'Title', 120),
    category: b.category,
    start_date: date(b.start_date, 'Start date'),
    end_date: date(b.end_date || b.start_date, 'End date'),
    start_time: b.start_time || null,
    end_time: b.end_time || null,
    location: text(b.location, 'Location', 120, false),
    notes: text(b.notes, 'Notes', 2000, false),
  };
  if (!CATEGORIES.includes(e.category)) throw new HttpError(400, 'Choose a category.');
  if (e.end_date < e.start_date) throw new HttpError(400, 'The end date is before the start date.');
  for (const t of [e.start_time, e.end_time]) {
    if (t !== null && !/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) throw new HttpError(400, 'Enter a valid time.');
  }
  if (!e.start_time !== !e.end_time) throw new HttpError(400, 'Enter both a start and an end time, or mark it all day.');
  if (e.start_time && e.start_date === e.end_date && e.end_time <= e.start_time) {
    throw new HttpError(400, 'The end time must be after the start time. For an overnight event, set the end date to the next day.');
  }
  return e;
}

function newPassword(value) {
  if (typeof value !== 'string' || value.length < 8) throw new HttpError(400, 'Use at least 8 characters for the password.');
  if (value.length > 200) throw new HttpError(400, 'That password is too long.');
  return value;
}

async function readJson(req) {
  if (!/^application\/json\b/.test(req.headers['content-type'] || '')) throw new HttpError(415, 'Send JSON.');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 20_000) throw new HttpError(413, 'That is too much data.');
    chunks.push(chunk);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString()); } catch { /* handled below */ }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Invalid request.');
  return body;
}

export async function ensureAdmin(db, username = 'admin', password) {
  if (db.prepare('SELECT 1 FROM users LIMIT 1').get()) return null;
  const initial = password ? newPassword(password) : tempPassword();
  db.prepare("INSERT INTO users (username, name, role, password) VALUES (?, 'Administrator', 'admin', ?)")
    .run(username, await hashPassword(initial));
  return { username, password: initial };
}

export function createApp(db, { timeZone = 'Asia/Manila', now = () => wallNow(timeZone), pushContact, sendPush } = {}) {
  const vapid = vapidKeys(db);
  sendPush ??= sender(vapid, pushContact);
  const streams = new Set();
  const attempts = new Map();
  // Checked for unknown usernames too, so response time does not reveal who has an account.
  const dummyHash = hashPassword(newToken());

  const EVENT_SQL = `SELECT e.*, c.name AS created_name, u.name AS updated_name FROM events e
    JOIN users c ON c.id = e.created_by JOIN users u ON u.id = e.updated_by`;
  const getEvent = (id) => db.prepare(`${EVENT_SQL} WHERE e.id = ?`).get(id);
  const getUser = (id) => db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  const publicUser = (u) => ({
    id: u.id, username: u.username, name: u.name, role: u.role, active: !!u.active, must_change: !!u.must_change,
  });

  const sessionUser = (hash) => db.prepare(`SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ? AND s.expires_at > ? AND u.active = 1`).get(hash, Date.now());

  function broadcast(message) {
    for (const s of streams) s.res.write(`data: ${JSON.stringify(message)}\n\n`);
  }
  function endSessions(userId, exceptHash = '') {
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?').run(userId, exceptHash);
    dropDeadStreams();
  }
  function dropDeadStreams() {
    for (const s of streams) {
      if (sessionUser(s.hash)) continue;
      streams.delete(s); // before end(): a later write to an ended stream would crash the server
      s.res.end();
    }
  }
  const heartbeat = setInterval(() => {
    dropDeadStreams();
    for (const s of streams) s.res.write(': ping\n\n');
    sendReminders();
    for (const [key, a] of attempts) if (a.until < Date.now()) attempts.delete(key);
    db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now());
  }, HEARTBEAT_MS);
  heartbeat.unref();

  const cookie = (req, value, maxAge) =>
    `sid=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}`;

  async function login({ req, res, body }) {
    const username = text(body.username, 'Username', 60);
    const password = typeof body.password === 'string' ? body.password.slice(0, 200) : '';
    const key = `${req.socket.remoteAddress}|${username.toLowerCase()}`;
    let a = attempts.get(key);
    if (!a || a.until < Date.now()) attempts.set(key, a = { count: 0, until: Date.now() + LOGIN_WINDOW_MS });
    // Counted before the slow hash so parallel guesses cannot slip past the limit.
    if (++a.count > LOGIN_MAX) throw new HttpError(429, 'Too many attempts. Wait 15 minutes, then try again.');

    const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
    const ok = await checkPassword(password, user ? user.password : await dummyHash);
    if (!ok || !user?.active) throw new HttpError(401, 'That username and password do not match.');
    attempts.delete(key);
    const token = newToken();
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(hashToken(token), user.id, Date.now() + SESSION_MS);
    res.setHeader('Set-Cookie', cookie(req, token, SESSION_MS / 1000));
    return publicUser(user);
  }

  function logout({ req, res, hash, user, body }) {
    pushOff({ user, body });
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hash);
    dropDeadStreams();
    res.setHeader('Set-Cookie', cookie(req, '', 0));
    return {};
  }

  async function changePassword({ user, hash, body }) {
    const next = newPassword(body.next);
    if (typeof body.current !== 'string' || !(await checkPassword(body.current, user.password))) {
      throw new HttpError(400, 'The current password is not right.');
    }
    if (next === body.current) throw new HttpError(400, 'Choose a password different from the current one.');
    db.prepare('UPDATE users SET password = ?, must_change = 0 WHERE id = ?').run(await hashPassword(next), user.id);
    endSessions(user.id, hash);
    return publicUser(getUser(user.id));
  }

  function stream({ req, res, hash }) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' });
    res.write('retry: 2000\n\n');
    const s = { res, hash };
    streams.add(s);
    res.on('close', () => streams.delete(s));
  }

  function listEvents({ url }) {
    const from = date(url.searchParams.get('from'), 'From');
    const to = date(url.searchParams.get('to'), 'To');
    return db.prepare(`${EVENT_SQL} WHERE e.start_date <= ? AND e.end_date >= ?
      ORDER BY e.start_date, e.start_time IS NOT NULL, e.start_time, e.id`).all(to, from);
  }

  function announce(action, e, user) {
    broadcast({ type: 'event', action, id: e.id, title: e.title, date: e.start_date, by: user.name, byId: user.id });
  }

  function createEvent({ user, body }) {
    const e = parseEvent(body);
    const { lastInsertRowid } = db.prepare(`INSERT INTO events
      (title, category, start_date, end_date, start_time, end_time, location, notes, created_by, updated_by, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(...Object.values(e), user.id, user.id, Date.now());
    const saved = getEvent(lastInsertRowid);
    announce('added', saved, user);
    sendReminders();
    return saved;
  }

  // Everyone may change what they added; admins may change anything. The version
  // the editor started from must still be current, so nobody silently overwrites a colleague.
  function editable(user, id, version) {
    const e = getEvent(id);
    if (!e) throw new HttpError(404, 'This event was already removed.');
    if (user.role !== 'admin' && e.created_by !== user.id) {
      throw new HttpError(403, 'Only the person who added this event, or an admin, can change it.');
    }
    if (e.version !== version) {
      throw new HttpError(409, `${e.updated_name} changed this event while you had it open.`, { current: e });
    }
    return e;
  }

  function updateEvent({ user, id, body }) {
    editable(user, id, body.version);
    db.prepare(`UPDATE events SET title = ?, category = ?, start_date = ?, end_date = ?, start_time = ?, end_time = ?,
      location = ?, notes = ?, updated_by = ?, updated_at = ?, version = version + 1 WHERE id = ?`)
      .run(...Object.values(parseEvent(body)), user.id, Date.now(), id);
    const saved = getEvent(id);
    // A moved event starts its reminders afresh; those for the old date no longer hold.
    for (const { days, due } of schedule(saved)) {
      db.prepare('DELETE FROM reminders WHERE event_id = ? AND days = ? AND due <> ?').run(id, days, due);
    }
    announce('updated', saved, user);
    sendReminders();
    return saved;
  }

  function deleteEvent({ user, id, body }) {
    const e = editable(user, id, body.version);
    db.prepare('DELETE FROM events WHERE id = ?').run(id);
    announce('removed', e, user);
    return {};
  }

  function sendReminders() {
    const t = now();
    const soon = db.prepare(`${EVENT_SQL} WHERE e.start_date BETWEEN ? AND ?`).all(wallDate(t - DAY_MS), wallDate(t + 3 * DAY_MS));
    for (const e of soon) {
      for (const { days, due, until } of schedule(e)) {
        if (t < due || t >= until) continue;
        // Recorded before sending: a crash may lose a reminder but never repeats one.
        if (!db.prepare('INSERT OR IGNORE INTO reminders (event_id, days, due) VALUES (?, ?, ?)').run(e.id, days, due).changes) continue;
        const m = message(e, days);
        broadcast({ type: 'reminder', ...m });
        pushToAll(m, Math.max(60, Math.round((until - t) / 1000)));
      }
    }
  }

  function pushToAll(m, ttl) {
    const subs = db.prepare(`SELECT p.* FROM push_subscriptions p JOIN users u ON u.id = p.user_id WHERE u.active = 1`).all();
    for (const s of subs) {
      sendPush({ endpoint: s.endpoint, keys: JSON.parse(s.keys) }, m, ttl).catch((err) => {
        if (err.statusCode === 404 || err.statusCode === 410) { // the browser unsubscribed
          db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(s.endpoint);
        } else console.error('Push notification failed:', err.statusCode || err.message);
      });
    }
  }

  // The latest reminder for each event that is not over yet.
  function listReminders({ user }) {
    const items = db.prepare(`SELECT MAX(r.id) AS id, e.id AS event_id, e.title, e.category, e.start_date, e.end_date,
        e.start_time, e.end_time, e.location
      FROM reminders r JOIN events e ON e.id = r.event_id WHERE e.end_date >= ?
      GROUP BY e.id ORDER BY e.start_date, e.start_time`).all(wallDate(now()));
    const seen = db.prepare('SELECT last_id FROM reminders_seen WHERE user_id = ?').get(user.id)?.last_id ?? 0;
    return { items: items.map((r) => ({ ...r, unread: r.id > seen })), vapidKey: vapid.publicKey };
  }

  function seeReminders({ user, body }) {
    if (!Number.isSafeInteger(body.id)) throw new HttpError(400, 'Invalid request.');
    db.prepare(`INSERT INTO reminders_seen VALUES (?, ?)
      ON CONFLICT (user_id) DO UPDATE SET last_id = MAX(last_id, excluded.last_id)`).run(user.id, body.id);
    return {};
  }

  function pushOn({ user, body }) {
    if (!validSubscription(body)) throw new HttpError(400, 'This browser’s notification service is not supported.');
    db.prepare(`INSERT INTO push_subscriptions VALUES (?, ?, ?)
      ON CONFLICT (endpoint) DO UPDATE SET user_id = excluded.user_id, keys = excluded.keys`)
      .run(body.endpoint, user.id, JSON.stringify({ p256dh: body.keys.p256dh, auth: body.keys.auth }));
    return {};
  }

  function pushOff({ user, body }) {
    if (typeof body.endpoint === 'string') {
      db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?').run(body.endpoint, user.id);
    }
    return {};
  }

  const listUsers = () => db.prepare('SELECT * FROM users ORDER BY active DESC, name COLLATE NOCASE').all().map(publicUser);

  function role(value) {
    if (!ROLES.includes(value)) throw new HttpError(400, 'Choose staff, doctor or admin.');
    return value;
  }

  async function createUser({ body }) {
    const username = text(body.username, 'Username', 60);
    if (!/^[\w.@-]+$/.test(username)) throw new HttpError(400, 'Usernames can use letters, numbers, dots, dashes, underscores and @.');
    const name = text(body.name, 'Name', 80);
    const r = role(body.role);
    const password = tempPassword();
    const hashed = await hashPassword(password);
    if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) throw new HttpError(409, 'That username is taken.');
    const { lastInsertRowid } = db.prepare('INSERT INTO users (username, name, role, password) VALUES (?, ?, ?, ?)')
      .run(username, name, r, hashed);
    broadcast({ type: 'people' });
    return { user: publicUser(getUser(lastInsertRowid)), password };
  }

  function updateUser({ id, body }) {
    const u = getUser(id);
    if (!u) throw new HttpError(404, 'That account does not exist.');
    const name = body.name === undefined ? u.name : text(body.name, 'Name', 80);
    const r = body.role === undefined ? u.role : role(body.role);
    const active = body.active === undefined ? u.active : Number(!!body.active);
    if (u.role === 'admin' && u.active && (r !== 'admin' || !active)
      && !db.prepare("SELECT 1 FROM users WHERE role = 'admin' AND active = 1 AND id <> ?").get(id)) {
      throw new HttpError(400, 'This is the only admin. Make someone else an admin first.');
    }
    db.prepare('UPDATE users SET name = ?, role = ?, active = ? WHERE id = ?').run(name, r, active, id);
    if (!active) endSessions(id);
    broadcast({ type: 'people' });
    return publicUser(getUser(id));
  }

  async function resetPassword({ user, id }) {
    if (id === user.id) throw new HttpError(400, 'Use “Change password” for your own account.');
    if (!getUser(id)) throw new HttpError(404, 'That account does not exist.');
    const password = tempPassword();
    db.prepare('UPDATE users SET password = ?, must_change = 1 WHERE id = ?').run(await hashPassword(password), id);
    db.prepare('DELETE FROM push_subscriptions WHERE user_id = ?').run(id);
    endSessions(id);
    return { password };
  }

  // access: open = no login, any = logged in (even with a temporary password), user, admin
  const ROUTES = {
    'POST /api/login': [login, 'open'],
    'POST /api/logout': [logout, 'any'],
    'GET /api/me': [({ user }) => publicUser(user), 'any'],
    'POST /api/password': [changePassword, 'any'],
    'GET /api/stream': [stream, 'user'],
    'GET /api/events': [listEvents, 'user'],
    'POST /api/events': [createEvent, 'user'],
    'PUT /api/events/:id': [updateEvent, 'user'],
    'DELETE /api/events/:id': [deleteEvent, 'user'],
    'GET /api/reminders': [listReminders, 'user'],
    'POST /api/reminders/seen': [seeReminders, 'user'],
    'POST /api/push': [pushOn, 'user'],
    'DELETE /api/push': [pushOff, 'user'],
    'GET /api/users': [listUsers, 'admin'],
    'POST /api/users': [createUser, 'admin'],
    'PUT /api/users/:id': [updateUser, 'admin'],
    'POST /api/users/:id/reset': [resetPassword, 'admin'],
  };

  async function handle(req, res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && Object.hasOwn(ASSETS, url.pathname)) {
      const { type, body } = ASSETS[url.pathname];
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
      return res.end(body);
    }

    let id;
    const path = url.pathname.replace(/\/(\d{1,15})(?=\/|$)/, (_, n) => { id = Number(n); return '/:id'; });
    const routeKey = `${req.method} ${path}`;
    if (!Object.hasOwn(ROUTES, routeKey)) throw new HttpError(404, 'Not found.');
    const [action, access] = ROUTES[routeKey];
    const ctx = { req, res, url, id };

    if (req.method !== 'GET') {
      const site = req.headers['sec-fetch-site'];
      if (site && site !== 'same-origin') throw new HttpError(403, 'Cross-site requests are not allowed.');
      ctx.body = await readJson(req);
    }
    if (access !== 'open') {
      const token = /(?:^|;\s*)sid=([\w-]+)/.exec(req.headers.cookie || '')?.[1];
      ctx.hash = token ? hashToken(token) : '';
      ctx.user = sessionUser(ctx.hash);
      if (!ctx.user) throw new HttpError(401, 'Please sign in.');
      if (access !== 'any' && ctx.user.must_change) throw new HttpError(403, 'Choose your own password first.');
      if (access === 'admin' && ctx.user.role !== 'admin') throw new HttpError(403, 'Only admins can do that.');
    }
    const result = await action(ctx);
    if (action === stream) return;
    res.setHeader('Cache-Control', 'no-store');
    sendJson(res, 200, result);
  }

  function sendJson(res, status, data) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((err) => {
      if (!(err instanceof HttpError)) console.error(err);
      if (res.headersSent) return res.end();
      const known = err instanceof HttpError;
      sendJson(res, known ? err.status : 500, { error: known ? err.message : 'Something went wrong on the server.', ...err.extra });
    });
  });
  server.on('close', () => clearInterval(heartbeat));
  sendReminders(); // catch up on any that came due while the server was off
  return server;
}
