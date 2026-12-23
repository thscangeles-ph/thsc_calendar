// Reminders go out 3 days before, 2 days before, and when the event starts.
// All arithmetic is on wall-clock values in the clinic's time zone, held as if they were UTC.
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const MORNING = '08:00'; // for the days-before reminders, and for all-day events

const wall = (date, time) => Date.parse(`${date}T${time}:00Z`);
export const wallDate = (ms) => new Date(ms).toISOString().slice(0, 10);

export function wallNow(timeZone) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  return wall(`${p.year}-${p.month}-${p.day}`, `${p.hour}:${p.minute}`);
}

// Each reminder has a window: late ones (the event was just added, or the server was
// down) still go out while what they say is true, and are skipped after that.
export function schedule(e) {
  const morning = wall(e.start_date, MORNING);
  const midnight = wall(e.start_date, '00:00');
  const before = (days) => ({ days, due: morning - days * DAY, until: midnight - (days - 1) * DAY });
  const start = e.start_time ? wall(e.start_date, e.start_time) : morning;
  const until = e.start_time ? start + HOUR : midnight + DAY;
  return [before(3), before(2), { days: 0, due: start, until }];
}

export function message(e, days, late = 0) {
  const now = !e.start_time ? 'Today' : late < 5 * MINUTE ? 'Starting now' : 'Started';
  const fmt = (ms, opts) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', ...opts }).format(ms);
  const day = fmt(wall(e.start_date, '00:00'), { weekday: 'short', month: 'short', day: 'numeric' });
  const time = e.start_time ? fmt(wall(e.start_date, e.start_time), { hour: 'numeric', minute: '2-digit' }) : 'all day';
  return {
    title: `${days ? `In ${days} days` : now}: ${e.title}`,
    body: [`${day}, ${time}`, e.location].filter(Boolean).join('\n'),
    day: e.start_date,
    tag: `event-${e.id}`,
  };
}
