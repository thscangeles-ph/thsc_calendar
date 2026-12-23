const $ = (sel) => document.querySelector(sel);
const CATEGORIES = { meeting: 'Meetings', duty: 'Duty & clinics', leave: 'Leave', training: 'Training', holiday: 'Holidays', other: 'Other' };
const ROLE_NAMES = { staff: 'Staff', doctor: 'Doctor', admin: 'Admin' };
const MAX_CHIPS = 3;

let me = null;
let events = [];
let editing = null; // the event open in the form, as it was when opened; {} for a new one
let viewingId = null;
let source = null;
let retryTimer;
let loadSeq = 0;
const hiddenCategories = new Set();

/* ---------- helpers ---------- */

// Everything typed by people goes in as text, never as HTML.
function h(tag, props = {}, ...children) {
  const el = Object.assign(document.createElement(tag), props);
  el.append(...children);
  return el;
}

async function api(method, path, body) {
  let res;
  try {
    res = await fetch(`/api/${path}`, {
      method,
      headers: method === 'GET' ? {} : { 'Content-Type': 'application/json' },
      body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    });
  } catch {
    throw Object.assign(new Error('Could not reach the server. Check your connection and try again.'), { status: 0 });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && me) showLogin('Your session has ended. Please sign in again.');
    throw Object.assign(new Error(data.error || 'Something went wrong.'), { status: res.status, data });
  }
  return data;
}

const iso = (d) => [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
const parse = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const plusDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const fmtDate = (s, opts = { weekday: 'short', month: 'short', day: 'numeric' }) => parse(s).toLocaleDateString(undefined, opts);
const fmtTime = (t) => new Date(2000, 0, 1, ...t.split(':').map(Number)).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

let selected = iso(new Date());
let month = parse(selected);
month.setDate(1);

function when(e) {
  const multi = e.start_date !== e.end_date;
  if (!e.start_time) return multi ? `All day, ${fmtDate(e.start_date)} to ${fmtDate(e.end_date)}` : 'All day';
  return multi
    ? `${fmtDate(e.start_date)}, ${fmtTime(e.start_time)} to ${fmtDate(e.end_date)}, ${fmtTime(e.end_time)}`
    : `${fmtTime(e.start_time)} to ${fmtTime(e.end_time)}`;
}

const canEdit = (e) => me.role === 'admin' || e.created_by === me.id;
const onDay = (day) => events.filter((e) => e.start_date <= day && e.end_date >= day && !hiddenCategories.has(e.category));

function toast(message) {
  const box = $('#toasts');
  const t = h('div', { className: 'toast' }, message);
  box.append(t);
  // Re-opening moves the popover above any dialog that is open.
  if (box.matches(':popover-open')) box.hidePopover();
  box.showPopover();
  setTimeout(() => { t.remove(); if (!box.children.length && box.matches(':popover-open')) box.hidePopover(); }, 6000);
}

function onSubmit(form, action) {
  const el = $(form);
  const error = el.querySelector('.error') || el.parentElement.querySelector('.error');
  el.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const button = el.querySelector('.primary');
    error.textContent = '';
    button.disabled = true;
    try { await action(Object.fromEntries(new FormData(el))); } catch (err) { error.textContent = err.message; }
    button.disabled = false;
  });
}

/* ---------- calendar ---------- */

function renderCalendar() {
  const focusKey = document.activeElement?.dataset?.key;
  const today = iso(new Date());
  $('#month').textContent = month.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });

  const cells = [];
  const first = plusDays(month, -month.getDay());
  const weeks = Math.ceil((month.getDay() + new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate()) / 7);
  for (let i = 0; i < weeks * 7; i++) {
    const d = plusDays(first, i);
    const day = iso(d);
    const list = onDay(day);
    const shown = list.length > MAX_CHIPS + 1 ? list.slice(0, MAX_CHIPS) : list;
    const num = h('button', { className: 'num', onclick: () => select(day) }, String(d.getDate()));
    num.dataset.key = `d${day}`;
    num.setAttribute('aria-label', `${fmtDate(day, { dateStyle: 'full' })}, ${list.length} event${list.length === 1 ? '' : 's'}`);
    if (day === selected) num.setAttribute('aria-current', 'date');
    const cell = h('div', { className: 'cell' }, num, ...shown.map((e) => {
      const time = e.start_time && e.start_date === day ? `${fmtTime(e.start_time)} ` : '';
      const chip = h('button', { className: `chip ${e.category}`, title: e.title, onclick: () => openEvent(e) }, time + e.title);
      chip.dataset.key = `c${day}-${e.id}`;
      return chip;
    }));
    if (list.length > shown.length) cell.append(h('button', { className: 'more', onclick: () => select(day) }, `+${list.length - shown.length}`, h('span', {}, ' more')));
    cell.classList.toggle('out', d.getMonth() !== month.getMonth());
    cell.classList.toggle('now', day === today);
    cell.classList.toggle('sel', day === selected);
    cell.addEventListener('click', (ev) => { if (ev.target === cell) select(day); });
    cells.push(cell);
  }
  $('#grid').replaceChildren(...cells);

  $('#day-title').textContent = fmtDate(selected, { weekday: 'long', month: 'long', day: 'numeric' });
  const list = onDay(selected);
  $('#day').replaceChildren(...(list.length ? list.map((e) => {
    const item = h('button', { className: `item ${e.category}`, onclick: () => openEvent(e) },
      h('b', {}, e.title), h('span', {}, when(e)), ...(e.location ? [h('span', {}, e.location)] : []));
    item.dataset.key = `i${e.id}`;
    return item;
  }) : [h('p', { className: 'muted' }, 'Nothing scheduled.')]));

  if (focusKey) document.querySelector(`[data-key="${focusKey}"]`)?.focus({ preventScroll: true });
}

function select(day) {
  selected = day;
  const d = parse(day);
  if (d.getMonth() !== month.getMonth() || d.getFullYear() !== month.getFullYear()) goTo(d);
  else renderCalendar();
}

function goTo(d) {
  month = new Date(d.getFullYear(), d.getMonth(), 1);
  renderCalendar();
  loadEvents().catch((err) => toast(err.message));
}

function step(n) {
  const target = new Date(month.getFullYear(), month.getMonth() + n, 1);
  const today = new Date();
  selected = iso(target.getMonth() === today.getMonth() && target.getFullYear() === today.getFullYear() ? today : target);
  goTo(target);
}

async function loadEvents() {
  const seq = ++loadSeq;
  const list = await api('GET', `events?from=${iso(plusDays(month, -7))}&to=${iso(plusDays(month, 45))}`);
  if (seq !== loadSeq) return; // a newer request is already on its way
  events = list;
  renderCalendar();
  const v = viewingId && events.find((e) => e.id === viewingId);
  if (v) renderView(v);
}

function renderFilters() {
  $('#filters').replaceChildren(...Object.entries(CATEGORIES).map(([key, label]) => {
    const b = h('button', { className: key }, label);
    b.setAttribute('aria-pressed', 'true');
    b.onclick = () => {
      if (!hiddenCategories.delete(key)) hiddenCategories.add(key);
      b.setAttribute('aria-pressed', String(!hiddenCategories.has(key)));
      renderCalendar();
    };
    return b;
  }));
}

/* ---------- event dialogs ---------- */

function openEvent(e) {
  if (canEdit(e)) return openForm(e);
  viewingId = e.id;
  renderView(e);
  $('#view-dialog').showModal();
}

function renderView(e) {
  $('#view-title').textContent = e.title;
  $('#view-body').replaceChildren(
    h('p', {}, `${e.start_date === e.end_date ? `${fmtDate(e.start_date, { dateStyle: 'full' })}\n` : ''}${when(e)}`),
    ...(e.location ? [h('p', {}, e.location)] : []),
    ...(e.notes ? [h('p', {}, e.notes)] : []),
    h('p', { className: 'muted small' }, `${CATEGORIES[e.category]}. Added by ${e.created_name}, who can change it. Admins can too.`));
}

function openForm(e) {
  const f = $('#event-form');
  editing = e;
  f.reset();
  f.querySelector('.error').textContent = '';
  $('#event-notice').hidden = true;
  $('#event-heading').textContent = e.id ? 'Edit event' : 'Add event';
  $('#event-delete').hidden = !e.id;
  $('#event-meta').textContent = e.id ? `Added by ${e.created_name}. Last changed by ${e.updated_name}, ${new Date(e.updated_at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}.` : '';
  const values = { category: 'meeting', start_date: selected, end_date: selected, ...e };
  for (const name of ['title', 'category', 'start_date', 'end_date', 'location', 'notes']) f.elements[name].value = values[name] ?? '';
  f.elements.start_time.value = e.start_time || '09:00';
  f.elements.end_time.value = e.end_time || '10:00';
  f.elements.allday.checked = !!e.id && !e.start_time;
  syncAllDay();
  if (!$('#event-dialog').open) $('#event-dialog').showModal();
}

function syncAllDay() {
  const allday = $('#ev-allday').checked;
  for (const el of document.querySelectorAll('#event-form .time')) {
    el.hidden = allday;
    el.querySelector('input').required = !allday;
  }
}

function noticeConflict(message, latest) {
  $('#event-notice span').textContent = message;
  $('#event-notice').hidden = false;
  $('#event-reload').hidden = !latest;
  $('#event-reload').onclick = () => (canEdit(latest) ? openForm(latest) : $('#event-dialog').close());
}

$('#ev-allday').addEventListener('change', syncAllDay);
$('#ev-start').addEventListener('change', () => {
  if ($('#ev-end').value < $('#ev-start').value) $('#ev-end').value = $('#ev-start').value;
});

onSubmit('#event-form', async (f) => {
  const body = { ...f, version: editing.version };
  if (f.allday) body.start_time = body.end_time = null;
  try {
    const saved = await (editing.id ? api('PUT', `events/${editing.id}`, body) : api('POST', 'events', body));
    $('#event-dialog').close();
    select(saved.start_date);
    await loadEvents();
  } catch (err) {
    if (err.status !== 409) throw err;
    noticeConflict(`${err.message} Loading the latest replaces what you typed.`, err.data.current);
  }
});

$('#event-delete').addEventListener('click', async () => {
  if (!confirm(`Delete “${editing.title}” for everyone?`)) return;
  try {
    await api('DELETE', `events/${editing.id}`, { version: editing.version });
    $('#event-dialog').close();
    await loadEvents();
  } catch (err) {
    if (err.status === 409) noticeConflict(err.message, err.data.current);
    else $('#event-form .error').textContent = err.message;
  }
});
$('#event-dialog').addEventListener('close', () => { editing = null; });
$('#view-dialog').addEventListener('close', () => { viewingId = null; });

/* ---------- live updates ---------- */

// A signal arrives within moments of any change, and the page then asks the server for the news.
// It also asks every so often regardless, in case the signal is down or one was missed.
const SLOW_POLL = 60;
let liveConfig = null;
let since = null; // the last change this page has caught up with
let socketUp = false;
let syncing = false;
let syncAgain = false;
let pollTimer;
let connection = 0; // goes up on every connect and disconnect, so that late answers are ignored

function setLive(online) {
  const instant = socketUp || liveConfig?.poll <= 2;
  $('#live').className = online && instant ? '' : 'off';
  $('#live').textContent = !online ? 'Reconnecting…' : instant ? 'Live' : `Updates every ${liveConfig?.poll ?? 10} s`;
}

function connect() {
  disconnect();
  sync();
}

function disconnect() {
  connection++;
  clearTimeout(pollTimer);
  clearTimeout(retryTimer);
  source?.close();
  source = null;
  socketUp = false;
  since = null;
}

async function sync() {
  if (syncing) { syncAgain = true; return; }
  syncing = true;
  clearTimeout(pollTimer);
  const mine = connection;
  let online = false;
  try {
    liveConfig ??= await api('GET', 'live');
    const news = await api('GET', since === null ? 'sync' : `sync?since=${since}`);
    if (mine === connection) {
      showMe(news.me);
      if (news.last !== since) await refresh();
      if (mine === connection) {
        since = news.last; // only now: a failed refresh is tried again
        news.messages.forEach(onLive);
        online = true;
      }
    }
  } catch (err) {
    if (err.status === 403) start(); // the account now needs a new password
  }
  syncing = false;
  if (!me || me.must_change || document.hidden) return;
  if (mine !== connection || syncAgain) { syncAgain = false; return sync(); }
  if (online && liveConfig.url && !source) openSocket();
  setLive(online);
  pollTimer = setTimeout(sync, (online && socketUp ? SLOW_POLL : liveConfig?.poll ?? 5) * 1000);
}

// Listens on the Supabase Realtime channel. The signal is empty, so nothing private passes through it.
function openSocket() {
  const { url, key, channel } = liveConfig;
  const topic = `realtime:${channel}`;
  const ws = new WebSocket(`${url.replace(/^http/, 'ws')}/realtime/v1/websocket?apikey=${encodeURIComponent(key)}&vsn=1.0.0`);
  let ref = 1;
  let unanswered = 0;
  const send = (to, event, payload) => ws.send(JSON.stringify({ topic: to, event, payload, ref: String(ref++), join_ref: '1' }));
  const heartbeat = setInterval(() => {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (unanswered++ > 1) ws.close();
    else send('phoenix', 'heartbeat', {});
  }, 20_000);
  source = ws;
  ws.onopen = () => send(topic, 'phx_join', { config: { broadcast: { ack: false, self: false }, presence: { key: '' }, postgres_changes: [], private: false } });
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    unanswered = 0;
    if (m.topic !== topic) return;
    if (m.event === 'phx_reply' && m.ref === '1' && m.payload.status === 'ok') { socketUp = true; sync(); }
    else if (m.event === 'broadcast') sync();
    else if (m.event === 'phx_error' || m.event === 'phx_close' || m.payload?.status === 'error') ws.close();
  };
  ws.onclose = () => {
    clearInterval(heartbeat);
    if (source !== ws) return;
    socketUp = false;
    sync();
    // Until this clears, "source" stays set and syncs do not open another connection.
    retryTimer = setTimeout(() => { source = null; }, 15_000);
  };
}

async function refresh() {
  await Promise.all([loadEvents(), loadReminders(), $('#people-dialog').open && me?.role === 'admin' && loadPeople()]);
}

function onLive(m) {
  if (m.type === 'reminder') toast(`${m.title}\n${m.body}`);
  if (m.type === 'event' && m.byId !== me.id) {
    toast(`${m.by} ${m.action} “${m.title}” (${fmtDate(m.date)})`);
    if (editing?.id === m.id) {
      if (m.action === 'removed') noticeConflict(`${m.by} just removed this event.`);
      else api('GET', `events?from=${m.date}&to=${m.date}`).then((list) => {
        const latest = list.find((e) => e.id === m.id);
        if (latest && editing?.id === m.id) noticeConflict(`${m.by} just changed this event. Loading the latest replaces what you typed.`, latest);
      }).catch(() => {});
    }
    if (viewingId === m.id && m.action === 'removed') $('#view-dialog').close();
  }
}

// Hidden tabs stop asking, which saves battery and the hosting allowance. Push notifications still arrive.
document.addEventListener('visibilitychange', () => {
  if (!me || me.must_change) return;
  if (document.hidden) disconnect();
  else connect();
});

/* ---------- reminders ---------- */

const pushSupported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
let reminders = { items: [] };

async function loadReminders() {
  reminders = await api('GET', 'reminders');
  const unread = reminders.items.filter((r) => r.unread).length;
  $('#unread').hidden = !unread;
  $('#unread').textContent = unread;
  $('#unread').ariaLabel = `${unread} new`;
  if ($('#reminders-dialog').open) renderReminders();
}

function countdown(day) {
  const days = Math.round((parse(day) - parse(iso(new Date()))) / 86_400_000);
  if (days < 0) return 'Under way';
  return days === 0 ? 'Today' : days === 1 ? 'Tomorrow' : `In ${days} days`;
}

function renderReminders() {
  $('#reminders').replaceChildren(...(reminders.items.length ? reminders.items.map((r) =>
    h('button', { className: `item ${r.category}`, onclick: () => { $('#reminders-dialog').close(); select(r.start_date); } },
      h('b', {}, `${countdown(r.start_date)}: ${r.title}`),
      h('span', {}, r.start_date === r.end_date ? `${fmtDate(r.start_date)}, ${when(r)}` : when(r)),
      ...(r.location ? [h('span', {}, r.location)] : [])))
    : [h('p', { className: 'muted' }, 'No reminders right now.')]));
  const last = Math.max(0, ...reminders.items.map((r) => r.id));
  if (reminders.items.some((r) => r.unread)) api('POST', 'reminders/seen', { id: last }).then(() => { $('#unread').hidden = true; }).catch(() => {});
}

const subscription = async () => (pushSupported ? (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription() : null);

async function renderPush() {
  const on = await subscription();
  const denied = pushSupported && Notification.permission === 'denied';
  $('#push-toggle').hidden = !pushSupported || denied;
  $('#push-toggle').className = on ? '' : 'primary';
  $('#push-toggle').textContent = on ? 'Turn off on this device' : 'Turn on notifications';
  $('#push-text').textContent = !pushSupported
    ? 'This browser cannot show notifications here. On iPhone or iPad, tap Share, then “Add to Home Screen”, and open the calendar from there.'
    : denied ? 'Notifications are blocked. Allow them for this site in your browser settings, then reopen this window.'
      : on ? 'Notifications are on for this device, even when the calendar is closed.'
        : 'Get reminders on this device, even when the calendar is closed.';
}

$('#open-reminders').addEventListener('click', () => {
  $('#push-box .error').textContent = '';
  renderReminders();
  $('#reminders-dialog').showModal();
  renderPush();
});

$('#push-toggle').addEventListener('click', async () => {
  const error = $('#push-box .error');
  error.textContent = '';
  $('#push-toggle').disabled = true;
  try {
    const existing = await subscription();
    if (existing) {
      await api('DELETE', 'push', { endpoint: existing.endpoint });
      await existing.unsubscribe();
    } else if (await Notification.requestPermission() === 'granted') {
      await navigator.serviceWorker.register('/sw.js');
      const worker = await navigator.serviceWorker.ready;
      const sub = await worker.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: reminders.vapidKey });
      try { await api('POST', 'push', sub.toJSON()); } catch (err) { await sub.unsubscribe(); throw err; }
    }
  } catch (err) {
    error.textContent = err.status === undefined ? 'This browser could not turn on notifications.' : err.message;
  }
  $('#push-toggle').disabled = false;
  renderPush();
});

// Tapping a notification while the calendar is already open.
if (pushSupported) navigator.serviceWorker.addEventListener('message', (m) => { if (me && !me.must_change) select(m.data.day); });

/* ---------- people (admin) ---------- */

async function loadPeople() {
  const list = await api('GET', 'users');
  $('#people').replaceChildren(...list.map((u) => {
    const change = (body) => act(() => api('PUT', `users/${u.id}`, body));
    const role = h('select', { ariaLabel: `Role for ${u.name}`, onchange: () => change({ role: role.value }) },
      ...Object.entries(ROLE_NAMES).map(([value, label]) => h('option', { value }, label)));
    role.value = u.role;
    const own = u.id === me.id;
    return h('li', { className: u.active ? '' : 'off' },
      h('div', {}, h('b', {}, u.name), ` ${u.username}`),
      role,
      ...(own ? [] : [
        h('button', { onclick: () => act(async () => {
          if (confirm(`Reset the password for ${u.name}? They will be signed out.`)) showSecret(u, (await api('POST', `users/${u.id}/reset`)).password);
        }) }, 'Reset password'),
        h('button', { onclick: () => change({ active: !u.active }) }, u.active ? 'Deactivate' : 'Reactivate'),
      ]));
  }));
}

async function act(fn) {
  const error = $('#people-dialog .error');
  error.textContent = '';
  try { await fn(); } catch (err) { error.textContent = err.message; }
  if (me?.role === 'admin') await loadPeople().catch(() => {});
}

function showSecret(user, password) {
  const box = $('#people-secret');
  box.hidden = false;
  box.replaceChildren(
    h('div', {}, `Temporary password for ${user.name} (${user.username}):`),
    h('div', { className: 'secret' }, password),
    h('div', { className: 'small' }, 'Give it to them now; it is not shown again. They choose their own when they sign in.'));
}

onSubmit('#people-form', async (f) => {
  const { user, password } = await api('POST', 'users', f);
  $('#people-form').reset();
  showSecret(user, password);
  await loadPeople();
});
$('#open-people').addEventListener('click', () => {
  $('#people-secret').hidden = true;
  $('#people-dialog').showModal();
  act(async () => {});
});
$('#people-dialog').addEventListener('close', () => $('#people-secret').replaceChildren());

/* ---------- signing in and out ---------- */

function showMe(user) {
  me = user;
  $('#me-name').textContent = user.name;
  $('#me-role').textContent = ROLE_NAMES[user.role];
  $('#open-people').hidden = user.role !== 'admin';
  if (user.role !== 'admin' && $('#people-dialog').open) $('#people-dialog').close();
}

function enter(user) {
  showMe(user);
  $('#login').hidden = true;
  $('#app').hidden = user.must_change;
  if (user.must_change) { disconnect(); return openPassword(); }
  renderCalendar();
  $('#live').className = 'off';
  $('#live').textContent = 'Connecting…';
  connect();
  // This device's notifications follow whoever is signed in on it.
  subscription().then((s) => s && api('POST', 'push', s.toJSON())).catch(() => {});
}

function showLogin(message = '') {
  me = null;
  events = [];
  liveConfig = null;
  loadSeq++;
  disconnect();
  for (const d of document.querySelectorAll('dialog[open]')) d.close();
  $('#app').hidden = true;
  $('#login').hidden = false;
  $('#login-form').reset();
  $('#login-form .error').textContent = message;
  $('#login-user').focus();
}

function openPassword() {
  const forced = me.must_change;
  $('#password-form').reset();
  $('#password-form .error').textContent = '';
  $('#pw-user').value = me.username;
  $('#password-intro').hidden = !forced;
  $('#password-dialog [data-close]').hidden = forced;
  if (!$('#password-dialog').open) $('#password-dialog').showModal();
}

onSubmit('#login-form', async (f) => enter(await api('POST', 'login', f)));
onSubmit('#password-form', async (f) => {
  const forced = me.must_change;
  const user = await api('POST', 'password', f);
  showMe(user);
  $('#password-dialog').close();
  if (forced) enter(user);
  toast('Your password is changed.');
});
// A temporary password must be replaced, so that dialog cannot be dismissed.
$('#password-dialog').addEventListener('close', () => { if (me?.must_change) openPassword(); });
$('#open-password').addEventListener('click', openPassword);
$('#logout').addEventListener('click', async () => {
  const sub = await subscription().catch(() => null);
  try {
    await api('POST', 'logout', { endpoint: sub?.endpoint });
    await sub?.unsubscribe().catch(() => {});
  } catch (err) { if (err.status !== 401) return toast(err.message); }
  showLogin();
});

/* ---------- start ---------- */

for (const b of document.querySelectorAll('[data-close]')) b.addEventListener('click', () => b.closest('dialog').close());
$('#prev').addEventListener('click', () => step(-1));
$('#next').addEventListener('click', () => step(1));
$('#today').addEventListener('click', () => select(iso(new Date())));
$('#new').addEventListener('click', () => openForm({}));
$('#ev-category').append(...Object.entries(CATEGORIES).map(([value, label]) => h('option', { value }, label)));
$('#weekdays').append(...Array.from({ length: 7 }, (_, i) =>
  h('div', {}, new Date(2023, 0, 1 + i).toLocaleDateString(undefined, { weekday: 'short' }))));
renderFilters();

async function start() {
  const day = new URLSearchParams(location.search).get('day'); // from a tapped notification
  if (/^\d{4}-\d\d-\d\d$/.test(day)) {
    selected = day;
    month = new Date(parse(day).getFullYear(), parse(day).getMonth(), 1);
    history.replaceState(null, '', '/');
  }
  try { enter(await api('GET', 'me')); } catch (err) {
    showLogin(err.status === 401 ? '' : err.message);
  }
}
start();
