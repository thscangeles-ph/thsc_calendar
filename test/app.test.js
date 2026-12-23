import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHandler } from '../lib/app.js';
import { openPostgres } from '../lib/db.js';
import { openMemory } from '../lib/memory-db.js';
import { schedule } from '../lib/reminders.js';
import { validSubscription } from '../lib/push.js';

// Runs in memory. Set TEST_DATABASE_URL to an empty database to use a real Postgres server.
const { TEST_DATABASE_URL } = process.env;

let base, server, db;
let clock = Date.parse('2026-01-01T00:00:00Z');
const pushed = [];
const at = (s) => { clock = Date.parse(`${s}:00Z`); };
const sendPush = async (sub, m) => { pushed.push({ ...m, to: sub.endpoint }); };
const people = {};

function client() {
  let cookie = '';
  const call = async (method, path, body) => {
    const res = await fetch(`${base}/api/${path}`, {
      method, headers: { cookie, 'content-type': 'application/json' }, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, data: await res.json() };
  };
  call.last = async () => (await call('GET', 'sync')).data.last;
  call.news = async (since) => (await call('GET', `sync?since=${since}`)).data.messages;
  return call;
}

async function join(username, role) {
  const { data } = await people.admin('POST', 'users', { username, name: username, role });
  const c = client();
  await c('POST', 'login', { username, password: data.password });
  assert.equal((await c('GET', 'events?from=2026-01-01&to=2026-01-31')).status, 403, 'temporary password must be replaced first');
  assert.equal((await c('POST', 'password', { current: data.password, next: 'password-1' })).status, 200);
  c.id = data.user.id;
  return c;
}

const event = (over) => ({ title: 'Rounds', category: 'duty', start_date: '2026-01-10', end_date: '2026-01-10', start_time: '08:00', end_time: '09:00', ...over });

before(async () => {
  db = TEST_DATABASE_URL ? openPostgres(TEST_DATABASE_URL) : await openMemory();
  // Two separate copies answering in turn, as on Vercel, where nothing may depend on one copy's memory.
  const copies = [1, 2].map(() => createHandler(db, { adminPassword: 'first-pass-1', now: () => clock, sendPush }));
  let turn = 0;
  server = createServer((req, res) => copies[turn++ % 2](req, res));
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  people.admin = client();
  await people.admin('POST', 'login', { username: 'Admin', password: 'first-pass-1' });
  await people.admin('POST', 'password', { current: 'first-pass-1', next: 'password-1' });
  people.doctor = await join('doc', 'doctor');
  people.staff = await join('stf', 'staff');
});
after(async () => { server.closeAllConnections(); server.close(); await db.close(); });

test('nothing is readable without signing in', async () => {
  for (const path of ['me', 'events?from=2026-01-01&to=2026-01-31', 'users', 'sync', 'live']) {
    assert.equal((await client()('GET', path)).status, 401, path);
  }
});

test('one person’s changes reach the others in order', async () => {
  const since = await people.staff.last();
  const { data: e } = await people.doctor('POST', 'events', event());
  await people.doctor('PUT', `events/${e.id}`, event({ title: 'Late rounds', version: e.version }));
  await people.doctor('DELETE', `events/${e.id}`, { version: e.version + 1 });
  for (const who of [people.staff, people.admin]) {
    assert.deepEqual((await who.news(since)).map((m) => [m.action, m.title]),
      [['added', 'Rounds'], ['updated', 'Late rounds'], ['removed', 'Late rounds']]);
  }
  assert.deepEqual(await people.staff.news(since + 3), []);
});

test('of several edits at the same moment, only one wins', async () => {
  const { data: e } = await people.doctor('POST', 'events', event());
  const results = await Promise.all([1, 2, 3, 4].map((n) => people.doctor('PUT', `events/${e.id}`, event({ title: `Edit ${n}`, version: 1 }))));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409, 409]);
});

test('people change only their own events; admins change any', async () => {
  const { data: e } = await people.doctor('POST', 'events', event());
  assert.equal((await people.staff('PUT', `events/${e.id}`, event({ version: 1 }))).status, 403);
  assert.equal((await people.staff('DELETE', `events/${e.id}`, { version: 1 })).status, 403);
  assert.equal((await people.admin('PUT', `events/${e.id}`, event({ version: 1 }))).status, 200);
});

test('a stale edit is refused instead of overwriting', async () => {
  const { data: e } = await people.doctor('POST', 'events', event());
  await people.admin('PUT', `events/${e.id}`, event({ title: 'Moved', version: 1 }));
  const r = await people.doctor('PUT', `events/${e.id}`, event({ title: 'Mine', version: 1 }));
  assert.equal(r.status, 409);
  assert.equal(r.data.current.title, 'Moved');
});

test('event details are validated', async () => {
  for (const bad of [{ title: ' ' }, { start_date: '2026-02-30' }, { end_date: '2026-01-09' }, { end_time: '07:00' }, { end_time: null }, { category: 'x' }]) {
    assert.equal((await people.staff('POST', 'events', event(bad))).status, 400, JSON.stringify(bad));
  }
  assert.equal((await people.staff('POST', 'events', event({ end_date: '2026-01-11', start_time: '22:00', end_time: '06:00' }))).status, 200);
});

test('events spanning into the range are listed', async () => {
  await people.staff('POST', 'events', event({ title: 'Long', start_date: '2025-03-28', end_date: '2025-04-03', start_time: null, end_time: null }));
  const { data } = await people.doctor('GET', 'events?from=2025-04-01&to=2025-04-30');
  assert.deepEqual(data.map((e) => e.title), ['Long']);
});

test('only admins manage people, and the last admin is protected', async () => {
  for (const who of ['doctor', 'staff']) {
    assert.equal((await people[who]('GET', 'users')).status, 403);
    assert.equal((await people[who]('PUT', `users/${people[who].id}`, { role: 'admin' })).status, 403);
  }
  assert.equal((await people.admin('PUT', 'users/1', { role: 'staff' })).status, 400);
  assert.equal((await people.admin('PUT', 'users/1', { active: false })).status, 400);
});

test('deactivating someone ends their session', async () => {
  const temp = await join('temp', 'staff');
  await people.admin('PUT', `users/${temp.id}`, { active: false });
  assert.equal((await temp('GET', 'me')).status, 401);
  assert.equal((await client()('POST', 'login', { username: 'temp', password: 'password-1' })).status, 401);
});

test('cross-site writes are refused', async () => {
  const res = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' }, body: '{}' });
  assert.equal(res.status, 403);
});

test('repeated wrong passwords are blocked', async () => {
  const c = client();
  const codes = [];
  for (let i = 0; i < 11; i++) codes.push((await c('POST', 'login', { username: 'nobody', password: 'x' })).status);
  assert.deepEqual([codes[9], codes[10]], [401, 429]);
});

const subscriptionFor = (n) => ({ endpoint: `https://fcm.googleapis.com/fcm/send/${n}`, keys: { p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) } });

test('reminders fall 3 days before, 2 days before and at the start', () => {
  const show = (e) => schedule(event(e)).map((r) => [r.days, new Date(r.due).toISOString().slice(0, 16)]);
  assert.deepEqual(show({ start_date: '2026-03-02' , end_date: '2026-03-02', start_time: '14:00', end_time: '15:00' }),
    [[3, '2026-02-27T08:00'], [2, '2026-02-28T08:00'], [0, '2026-03-02T14:00']]);
  assert.equal(show({ start_time: null, end_time: null })[2][1], '2026-01-10T08:00');
});

test('each reminder is pushed once, at its time, and follows a moved event', async () => {
  assert.equal((await people.staff('POST', 'push', subscriptionFor('s'))).status, 200);
  // Saving an unrelated event makes the server check for due reminders.
  const check = async (time) => {
    at(time);
    pushed.length = 0;
    await people.admin('POST', 'events', event({ title: 'tick', start_date: '2030-01-01', end_date: '2030-01-01' }));
    return pushed.map((p) => p.title);
  };
  const on = (day) => event({ title: 'Audit', start_date: day, end_date: day, start_time: '14:00', end_time: '15:00' });
  at('2026-06-01T12:00');
  const { data: e } = await people.doctor('POST', 'events', on('2026-06-10'));
  assert.deepEqual(await check('2026-06-07T07:59'), []);
  assert.deepEqual(await check('2026-06-07T08:00'), ['In 3 days: Audit']);
  assert.deepEqual(await check('2026-06-07T08:01'), []);
  assert.deepEqual(await check('2026-06-08T09:30'), ['In 2 days: Audit']);
  assert.deepEqual(await check('2026-06-09T09:30'), []);
  const list = async () => (await people.staff('GET', 'reminders')).data.items;
  assert.deepEqual((await list()).map((r) => [r.title, r.unread]), [['Audit', true]]);
  await people.staff('POST', 'reminders/seen', { id: (await list())[0].id });
  assert.equal((await list())[0].unread, false);

  await people.doctor('PUT', `events/${e.id}`, { ...on('2026-06-20'), version: 1 });
  assert.deepEqual(await list(), []);
  assert.deepEqual(await check('2026-06-10T14:00'), [], 'nothing on the old date');
  assert.deepEqual(await check('2026-06-17T08:00'), ['In 3 days: Audit']);
  assert.deepEqual(await check('2026-06-20T14:00'), ['Starting now: Audit']);

  await people.staff('DELETE', 'push', { endpoint: subscriptionFor('s').endpoint });
  at('2026-06-20T14:05');
  pushed.length = 0;
  await people.doctor('POST', 'events', on('2026-06-20'));
  assert.deepEqual(pushed, [], 'no push after turning it off');
  at('2026-01-01T00:00');
});

test('checks running at the same moment send a reminder once', async () => {
  await people.staff('POST', 'push', subscriptionFor('s'));
  at('2027-02-01T12:00');
  await people.staff('POST', 'events', event({ title: 'Race', start_date: '2027-02-10', end_date: '2027-02-10' }));
  at('2027-02-07T08:00');
  pushed.length = 0;
  const tick = event({ title: 'tick', start_date: '2030-01-01', end_date: '2030-01-01' });
  await Promise.all([1, 2, 3, 4, 5].map(() => people.admin('POST', 'events', tick)));
  assert.deepEqual(pushed.map((p) => p.title), ['In 3 days: Race']);
  at('2026-01-01T00:00');
});

test('push goes only to real browser push services', () => {
  assert.ok(validSubscription(subscriptionFor('x')));
  for (const endpoint of ['http://fcm.googleapis.com/x', 'https://localhost/x', 'https://fcm.googleapis.com.evil.test/x', 'nope']) {
    assert.ok(!validSubscription({ ...subscriptionFor('x'), endpoint }), endpoint);
  }
});
