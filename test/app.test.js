import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../db.js';
import { createApp, ensureAdmin } from '../app.js';

let base, server;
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
  call.stream = async () => {
    const res = await fetch(`${base}/api/stream`, { headers: { cookie } });
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    return async () => { // next message, or null when the server ends the stream
      for (;;) {
        const m = /data: (.*)\n\n/.exec(buffer);
        if (m) { buffer = buffer.slice(m.index + m[0].length); return JSON.parse(m[1]); }
        const { done, value } = await reader.read();
        if (done) return null;
        buffer += value;
      }
    };
  };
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
  const db = openDb(':memory:');
  const first = await ensureAdmin(db);
  server = createApp(db);
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
  people.admin = client();
  await people.admin('POST', 'login', first);
  await people.admin('POST', 'password', { current: first.password, next: 'password-1' });
  people.doctor = await join('doc', 'doctor');
  people.staff = await join('stf', 'staff');
});
after(() => { server.closeAllConnections(); server.close(); });

test('nothing is readable without signing in', async () => {
  for (const path of ['me', 'events?from=2026-01-01&to=2026-01-31', 'users', 'stream']) {
    assert.equal((await client()('GET', path)).status, 401, path);
  }
});

test('one person’s changes reach the others live', async () => {
  const next = [await people.staff.stream(), await people.admin.stream()];
  const { data: e } = await people.doctor('POST', 'events', event());
  await people.doctor('PUT', `events/${e.id}`, event({ title: 'Late rounds', version: e.version }));
  await people.doctor('DELETE', `events/${e.id}`, { version: e.version + 1 });
  for (const n of next) {
    assert.deepEqual([await n(), await n(), await n()].map((m) => [m.action, m.title]),
      [['added', 'Rounds'], ['updated', 'Late rounds'], ['removed', 'Late rounds']]);
  }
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

test('deactivating someone ends their session and live stream', async () => {
  const temp = await join('temp', 'staff');
  const next = await temp.stream();
  await people.admin('PUT', `users/${temp.id}`, { active: false });
  let m;
  do m = await next(); while (m);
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
