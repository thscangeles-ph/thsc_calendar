import { checkPassword, hashPassword, hashToken, newToken, tempPassword } from './auth.js';
import { migrate } from './db.js';
import { newKeys, sender, validSubscription } from './push.js';
import { message, schedule, wallDate, wallNow } from './reminders.js';

const ROLES = ['staff', 'doctor', 'admin'];
const CATEGORIES = ['meeting', 'duty', 'leave', 'training', 'holiday', 'other'];
const DAY_MS = 24 * 60 * 60 * 1000;
const SESSION_MS = 7 * DAY_MS;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX = 10;
const REMINDER_CHECK_MS = 30_000;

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
  value = value.replaceAll('\0', '').trim();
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

function role(value) {
  if (!ROLES.includes(value)) throw new HttpError(400, 'Choose staff, doctor or admin.');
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

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(data));
}

const EVENT_SQL = `SELECT e.*, c.name AS created_name, u.name AS updated_name FROM calendar.events e
  JOIN calendar.users c ON c.id = e.created_by JOIN calendar.users u ON u.id = e.updated_by`;
const getEvent = async (q, id) => (await q(`${EVENT_SQL} WHERE e.id = $1`, [id]))[0];
const getUser = async (q, id) => (await q('SELECT * FROM calendar.users WHERE id = $1', [id]))[0];
const publicUser = ({ id, username, name, role, active, must_change }) => ({ id, username, name, role, active, must_change });

/**
 * The API as one (req, res) function that keeps nothing important in memory, so any number of
 * short-lived copies can run side by side.
 *   realtime: { url, key } of the Supabase project that carries the "something changed" signal
 *   background: keeps work running after the response has gone out
 *   setup: extra one-off steps once the tables exist
 */
export function createHandler(db, {
  timeZone = 'Asia/Manila', now = () => wallNow(timeZone), adminUsername = 'admin', adminPassword,
  pushContact, sendPush, realtime, background = () => {}, setup = async () => {},
} = {}) {
  let config; // { vapid, channel }, once the database is ready
  let starting;
  let remindersChecked = 0;
  // Checked for unknown usernames too, so response time does not reveal who has an account.
  const dummyHash = hashPassword(newToken());

  function ready() {
    starting ??= start().catch((err) => { starting = null; throw err; });
    return starting;
  }

  async function start() {
    await migrate(db);
    const hashed = adminPassword ? await hashPassword(newPassword(adminPassword)) : null;
    config = await db.write(async (q) => {
      if (hashed && !(await q('SELECT 1 FROM calendar.users LIMIT 1', [])).length) {
        await q("INSERT INTO calendar.users (username, name, role, password) VALUES ($1, 'Administrator', 'admin', $2)", [adminUsername, hashed]);
      }
      const [saved] = await q("SELECT value FROM calendar.settings WHERE key = 'config'", []);
      if (saved) return saved.value;
      const value = { vapid: newKeys(), channel: `calendar-${newToken()}` };
      await q("INSERT INTO calendar.settings VALUES ('config', $1)", [JSON.stringify(value)]);
      return value;
    });
    sendPush ??= sender(config.vapid, pushContact);
    await setup(db).catch((err) => console.error('Optional setup failed:', err.message));
  }

  /* ---------- telling every screen ---------- */

  const log = (q, m) => q('INSERT INTO calendar.changes (at, message) VALUES ($1, $2)', [Date.now(), JSON.stringify(m)]);
  const logEvent = (q, action, e, user) =>
    log(q, { type: 'event', action, id: e.id, title: e.title, date: e.start_date, by: user.name, byId: user.id });

  // The signal carries no details: it only tells browsers to come and ask. They ask
  // now and then anyway, so a lost signal delays an update but never loses it.
  function signal() {
    if (!realtime) return;
    background(fetch(`${realtime.url}/realtime/v1/api/broadcast`, {
      method: 'POST',
      headers: { apikey: realtime.key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ topic: config.channel, event: 'changed', payload: {} }] }),
      signal: AbortSignal.timeout(5000),
    }).then((r) => { if (!r.ok) console.error('Live signal refused:', r.status); })
      .catch((err) => console.error('Live signal failed:', err.message)));
  }

  async function write(fn) {
    const result = await db.write(fn);
    signal();
    return result;
  }

  async function sync({ url, user }) {
    await checkReminders();
    const [{ last }] = await db.query('SELECT coalesce(max(id), 0) AS last FROM calendar.changes', []);
    const since = Number(url.searchParams.get('since') ?? NaN);
    const messages = Number.isSafeInteger(since) && since >= 0 && since < last
      ? await db.query('SELECT message FROM calendar.changes WHERE id > $1 AND id <= $2 ORDER BY id DESC LIMIT 5', [since, last]) : [];
    return { last, me: publicUser(user), messages: messages.map((m) => m.message).reverse() };
  }

  const live = () => ({ ...(realtime && { ...realtime, channel: config.channel }), poll: realtime ? 10 : 2 });

  /* ---------- signing in ---------- */

  const sessionUser = async (hash) => (await db.query(`SELECT u.* FROM calendar.sessions s JOIN calendar.users u ON u.id = s.user_id
    WHERE s.token_hash = $1 AND s.expires_at > $2 AND u.active`, [hash, Date.now()]))[0];
  const endSessions = (q, userId, exceptHash = '') =>
    q('DELETE FROM calendar.sessions WHERE user_id = $1 AND token_hash <> $2', [userId, exceptHash]);

  const cookie = (req, value, maxAge) =>
    `sid=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}`;

  async function login({ req, res, body }) {
    const username = text(body.username, 'Username', 60);
    const password = typeof body.password === 'string' ? body.password.slice(0, 200) : '';
    // Vercel sets x-real-ip itself, so visitors cannot choose it.
    const key = `${req.headers['x-real-ip'] || req.socket?.remoteAddress}|${username.toLowerCase()}`;
    // Counted before the slow hash so parallel guesses cannot slip past the limit.
    const [{ count }] = await db.query(`INSERT INTO calendar.login_attempts AS a VALUES ($1, 1, $2)
      ON CONFLICT (key) DO UPDATE SET
        count = CASE WHEN a.until < $3 THEN 1 ELSE a.count + 1 END,
        until = CASE WHEN a.until < $3 THEN excluded.until ELSE a.until END
      RETURNING count`, [key, Date.now() + LOGIN_WINDOW_MS, Date.now()]);
    if (count > LOGIN_MAX) throw new HttpError(429, 'Too many attempts. Wait 15 minutes, then try again.');

    const [user] = await db.query('SELECT * FROM calendar.users WHERE lower(username) = lower($1)', [username]);
    const ok = await checkPassword(password, user ? user.password : await dummyHash);
    if (!ok || !user?.active) {
      if (!user && !(await db.query('SELECT 1 FROM calendar.users LIMIT 1', [])).length) {
        throw new HttpError(503, 'The calendar has no accounts yet. Set ADMIN_PASSWORD in the Vercel project settings, then redeploy.');
      }
      throw new HttpError(401, 'That username and password do not match.');
    }
    const token = newToken();
    await db.query('DELETE FROM calendar.login_attempts WHERE key = $1', [key]);
    await db.query('INSERT INTO calendar.sessions VALUES ($1, $2, $3)', [hashToken(token), user.id, Date.now() + SESSION_MS]);
    res.setHeader('Set-Cookie', cookie(req, token, SESSION_MS / 1000));
    return publicUser(user);
  }

  async function logout({ req, res, hash, user, body }) {
    await pushOff({ user, body });
    await db.query('DELETE FROM calendar.sessions WHERE token_hash = $1', [hash]);
    res.setHeader('Set-Cookie', cookie(req, '', 0));
    return {};
  }

  async function changePassword({ user, hash, body }) {
    const next = newPassword(body.next);
    if (typeof body.current !== 'string' || !(await checkPassword(body.current, user.password))) {
      throw new HttpError(400, 'The current password is not right.');
    }
    if (next === body.current) throw new HttpError(400, 'Choose a password different from the current one.');
    const hashed = await hashPassword(next);
    return write(async (q) => {
      await q('UPDATE calendar.users SET password = $1, must_change = false WHERE id = $2', [hashed, user.id]);
      await endSessions(q, user.id, hash);
      await log(q, { type: 'people' });
      return publicUser(await getUser(q, user.id));
    });
  }

  /* ---------- events ---------- */

  function listEvents({ url }) {
    const from = date(url.searchParams.get('from'), 'From');
    const to = date(url.searchParams.get('to'), 'To');
    return db.query(`${EVENT_SQL} WHERE e.start_date <= $1 AND e.end_date >= $2
      ORDER BY e.start_date, e.start_time NULLS FIRST, e.id`, [to, from]);
  }

  async function createEvent({ user, body }) {
    const e = parseEvent(body);
    const saved = await write(async (q) => {
      const [{ id }] = await q(`INSERT INTO calendar.events
        (title, category, start_date, end_date, start_time, end_time, location, notes, created_by, updated_by, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9, $10) RETURNING id`, [...Object.values(e), user.id, Date.now()]);
      const added = await getEvent(q, id);
      await logEvent(q, 'added', added, user);
      return added;
    });
    await sendReminders();
    return saved;
  }

  // Everyone may change what they added; admins may change anything. The version
  // the editor started from must still be current, so nobody silently overwrites a colleague.
  async function editable(q, user, id, version) {
    const e = await getEvent(q, id);
    if (!e) throw new HttpError(404, 'This event was already removed.');
    if (user.role !== 'admin' && e.created_by !== user.id) {
      throw new HttpError(403, 'Only the person who added this event, or an admin, can change it.');
    }
    if (e.version !== version) {
      throw new HttpError(409, `${e.updated_name} changed this event while you had it open.`, { current: e });
    }
    return e;
  }

  async function updateEvent({ user, id, body }) {
    const saved = await write(async (q) => {
      await editable(q, user, id, body.version);
      await q(`UPDATE calendar.events SET title = $1, category = $2, start_date = $3, end_date = $4, start_time = $5, end_time = $6,
        location = $7, notes = $8, updated_by = $9, updated_at = $10, version = version + 1 WHERE id = $11`,
      [...Object.values(parseEvent(body)), user.id, Date.now(), id]);
      const e = await getEvent(q, id);
      // A moved event starts its reminders afresh; those for the old date no longer hold.
      for (const { days, due } of schedule(e)) {
        await q('DELETE FROM calendar.reminders WHERE event_id = $1 AND days = $2 AND due <> $3', [id, days, due]);
      }
      await logEvent(q, 'updated', e, user);
      return e;
    });
    await sendReminders();
    return saved;
  }

  function deleteEvent({ user, id, body }) {
    return write(async (q) => {
      const e = await editable(q, user, id, body.version);
      await q('DELETE FROM calendar.events WHERE id = $1', [id]);
      await logEvent(q, 'removed', e, user);
      return {};
    });
  }

  /* ---------- reminders ---------- */

  async function dueReminders(q, t) {
    const soon = await q(`${EVENT_SQL} WHERE e.start_date BETWEEN $1 AND $2`, [wallDate(t - DAY_MS), wallDate(t + 3 * DAY_MS)]);
    const due = soon.flatMap((e) => schedule(e).filter((r) => t >= r.due && t < r.until).map((r) => ({ ...r, e })));
    if (!due.length) return due;
    const sent = await q('SELECT event_id, days, due FROM calendar.reminders WHERE event_id = ANY($1)', [due.map((r) => r.e.id)]);
    return due.filter((r) => !sent.some((s) => s.event_id === r.e.id && s.days === r.days && s.due === r.due));
  }

  async function sendReminders() {
    remindersChecked = Date.now();
    const t = now();
    if (!(await dueReminders(db.query, t)).length) return;
    // Recorded before sending: a crash may lose a reminder but never repeats one.
    const sending = await db.write(async (q) => {
      const due = await dueReminders(q, t); // again, now that nobody else can be sending the same ones
      for (const r of due) {
        await q('INSERT INTO calendar.reminders (event_id, days, due) VALUES ($1, $2, $3)', [r.e.id, r.days, r.due]);
        r.message = message(r.e, r.days, t - r.due);
        await log(q, { type: 'reminder', ...r.message });
      }
      return due;
    });
    if (!sending.length) return;
    signal();
    const subs = await db.query('SELECT p.* FROM calendar.push_subscriptions p JOIN calendar.users u ON u.id = p.user_id WHERE u.active', []);
    background(Promise.all(sending.flatMap((r) => subs.map((s) => push(s, r.message, Math.max(60, Math.round((r.until - t) / 1000)))))));
  }

  async function push({ endpoint, keys }, m, ttl) {
    try {
      await sendPush({ endpoint, keys }, m, ttl);
    } catch (err) {
      if (err.statusCode === 404 || err.statusCode === 410) { // the browser unsubscribed
        await db.query('DELETE FROM calendar.push_subscriptions WHERE endpoint = $1', [endpoint]).catch(() => {});
      } else console.error('Push notification failed:', err.statusCode || err.message);
    }
  }

  // Any screen that asks for news also moves the reminders along.
  async function checkReminders() {
    if (Date.now() - remindersChecked < REMINDER_CHECK_MS) return;
    await sendReminders().catch((err) => console.error('Reminder check failed:', err.message));
  }

  // Called by timers. Open to anyone, since all it can do is send what is already due.
  async function tick() {
    if (Date.now() - remindersChecked < REMINDER_CHECK_MS) return {};
    await sendReminders();
    await db.query('DELETE FROM calendar.sessions WHERE expires_at < $1', [Date.now()]);
    await db.query('DELETE FROM calendar.login_attempts WHERE until < $1', [Date.now()]);
    await db.query('DELETE FROM calendar.changes WHERE at < $1 AND id < (SELECT max(id) FROM calendar.changes)', [Date.now() - 2 * DAY_MS]);
    return {};
  }

  // The latest reminder for each event that is not over yet.
  async function listReminders({ user }) {
    const items = await db.query(`SELECT r.id, e.id AS event_id, e.title, e.category, e.start_date, e.end_date,
        e.start_time, e.end_time, e.location
      FROM (SELECT event_id, max(id) AS id FROM calendar.reminders GROUP BY event_id) r
      JOIN calendar.events e ON e.id = r.event_id WHERE e.end_date >= $1
      ORDER BY e.start_date, e.start_time NULLS FIRST`, [wallDate(now())]);
    const [seen] = await db.query('SELECT last_id FROM calendar.reminders_seen WHERE user_id = $1', [user.id]);
    return { items: items.map((r) => ({ ...r, unread: r.id > (seen?.last_id ?? 0) })), vapidKey: config.vapid.publicKey };
  }

  async function seeReminders({ user, body }) {
    if (!Number.isInteger(body.id) || body.id < 0 || body.id > 2 ** 31 - 1) throw new HttpError(400, 'Invalid request.');
    await db.query(`INSERT INTO calendar.reminders_seen AS s VALUES ($1, $2)
      ON CONFLICT (user_id) DO UPDATE SET last_id = greatest(s.last_id, excluded.last_id)`, [user.id, body.id]);
    return {};
  }

  async function pushOn({ user, body }) {
    if (!validSubscription(body)) throw new HttpError(400, 'This browser’s notification service is not supported.');
    await db.query(`INSERT INTO calendar.push_subscriptions VALUES ($1, $2, $3)
      ON CONFLICT (endpoint) DO UPDATE SET user_id = excluded.user_id, keys = excluded.keys`,
    [body.endpoint, user.id, JSON.stringify({ p256dh: body.keys.p256dh, auth: body.keys.auth })]);
    return {};
  }

  async function pushOff({ user, body }) {
    if (typeof body.endpoint === 'string') {
      await db.query('DELETE FROM calendar.push_subscriptions WHERE endpoint = $1 AND user_id = $2', [body.endpoint, user.id]);
    }
    return {};
  }

  /* ---------- people ---------- */

  const listUsers = async () => (await db.query('SELECT * FROM calendar.users ORDER BY active DESC, lower(name)', [])).map(publicUser);

  async function createUser({ body }) {
    const username = text(body.username, 'Username', 60);
    if (!/^[\w.@-]+$/.test(username)) throw new HttpError(400, 'Usernames can use letters, numbers, dots, dashes, underscores and @.');
    const name = text(body.name, 'Name', 80);
    const r = role(body.role);
    const password = tempPassword();
    const hashed = await hashPassword(password);
    const user = await write(async (q) => {
      if ((await q('SELECT 1 FROM calendar.users WHERE lower(username) = lower($1)', [username])).length) {
        throw new HttpError(409, 'That username is taken.');
      }
      const [added] = await q('INSERT INTO calendar.users (username, name, role, password) VALUES ($1, $2, $3, $4) RETURNING *', [username, name, r, hashed]);
      await log(q, { type: 'people' });
      return publicUser(added);
    });
    return { user, password };
  }

  function updateUser({ id, body }) {
    return write(async (q) => {
      const u = await getUser(q, id);
      if (!u) throw new HttpError(404, 'That account does not exist.');
      const name = body.name === undefined ? u.name : text(body.name, 'Name', 80);
      const r = body.role === undefined ? u.role : role(body.role);
      const active = body.active === undefined ? u.active : !!body.active;
      if (u.role === 'admin' && u.active && (r !== 'admin' || !active)
        && !(await q("SELECT 1 FROM calendar.users WHERE role = 'admin' AND active AND id <> $1", [id])).length) {
        throw new HttpError(400, 'This is the only admin. Make someone else an admin first.');
      }
      await q('UPDATE calendar.users SET name = $1, role = $2, active = $3 WHERE id = $4', [name, r, active, id]);
      if (!active) await endSessions(q, id);
      await log(q, { type: 'people' });
      return publicUser(await getUser(q, id));
    });
  }

  async function resetPassword({ user, id }) {
    if (id === user.id) throw new HttpError(400, 'Use “Change password” for your own account.');
    const password = tempPassword();
    const hashed = await hashPassword(password);
    return write(async (q) => {
      if (!(await getUser(q, id))) throw new HttpError(404, 'That account does not exist.');
      await q('UPDATE calendar.users SET password = $1, must_change = true WHERE id = $2', [hashed, id]);
      await q('DELETE FROM calendar.push_subscriptions WHERE user_id = $1', [id]);
      await endSessions(q, id);
      await log(q, { type: 'people' });
      return { password };
    });
  }

  /* ---------- requests ---------- */

  // access: open = no login, any = logged in (even with a temporary password), user, admin
  const ROUTES = {
    'POST /api/login': [login, 'open'],
    'GET /api/cron': [tick, 'open'],
    'POST /api/logout': [logout, 'any'],
    'GET /api/me': [({ user }) => publicUser(user), 'any'],
    'POST /api/password': [changePassword, 'any'],
    'GET /api/live': [live, 'user'],
    'GET /api/sync': [sync, 'user'],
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
    const url = new URL(req.url, 'http://localhost');
    let id;
    const path = url.pathname.replace(/\/(\d{1,9})(?=\/|$)/, (_, n) => { id = Number(n); return '/:id'; });
    const routeKey = `${req.method} ${path}`;
    if (!Object.hasOwn(ROUTES, routeKey)) throw new HttpError(404, 'Not found.');
    const [action, access] = ROUTES[routeKey];
    const ctx = { req, res, url, id };

    if (req.method !== 'GET') {
      const site = req.headers['sec-fetch-site'];
      if (site && site !== 'same-origin') throw new HttpError(403, 'Cross-site requests are not allowed.');
      ctx.body = await readJson(req);
    }
    await ready();
    if (access !== 'open') {
      const token = /(?:^|;\s*)sid=([\w-]+)/.exec(req.headers.cookie || '')?.[1];
      ctx.hash = token ? hashToken(token) : '';
      ctx.user = token && await sessionUser(ctx.hash);
      if (!ctx.user) throw new HttpError(401, 'Please sign in.');
      if (access !== 'any' && ctx.user.must_change) throw new HttpError(403, 'Choose your own password first.');
      if (access === 'admin' && ctx.user.role !== 'admin') throw new HttpError(403, 'Only admins can do that.');
    }
    sendJson(res, 200, await action(ctx));
  }

  return (req, res) => handle(req, res).catch((err) => {
    const known = err instanceof HttpError;
    if (!known) console.error(err);
    if (res.headersSent) return res.end();
    sendJson(res, known ? err.status : 500, { error: known ? err.message : 'Something went wrong on the server.', ...err.extra });
  });
}
