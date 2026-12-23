// Asks Supabase's built-in timer (pg_cron) to call the app every minute, so reminders go out
// on time even when nobody has the calendar open. vercel.json has a slower timer as a fallback.
export const minuteTimer = (host) => async (db) => {
  const url = `https://${host}/api/cron`;
  const [done] = await db.query("SELECT value FROM calendar.settings WHERE key = 'timer'", []);
  if (done?.value === url) return;
  await db.write(async (q) => {
    await q('CREATE EXTENSION IF NOT EXISTS pg_cron');
    await q('CREATE EXTENSION IF NOT EXISTS pg_net');
    await q("SELECT cron.schedule('calendar-reminders', '* * * * *', $1)", [`SELECT net.http_get('${url}')`]);
    // The timer keeps a record of every run; a day of them is plenty.
    await q("SELECT cron.schedule('calendar-timer-cleanup', '17 3 * * *', $1)",
      ["DELETE FROM cron.job_run_details WHERE end_time < now() - interval '1 day'"]);
    await q("INSERT INTO calendar.settings VALUES ('timer', $1) ON CONFLICT (key) DO UPDATE SET value = excluded.value", [JSON.stringify(url)]);
  });
};
