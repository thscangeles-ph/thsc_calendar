# THSC Calendar

A shared company calendar with staff, doctor and admin logins. When anyone adds, changes or removes an event, every open screen updates straight away.

## Who can do what

| | Staff | Doctor | Admin |
|---|---|---|---|
| See the whole calendar | Yes | Yes | Yes |
| Add events, change or delete their own | Yes | Yes | Yes |
| Change or delete anyone's events | No | No | Yes |
| Add people, set roles, reset passwords, deactivate accounts | No | No | Yes |

If two people edit the same event, the second is told and asked to load the latest version, so nobody's change is silently overwritten.

## Reminders

Everyone is reminded of every event **3 days before** and **2 days before** (at 8:00 AM), and **when it starts** (8:00 AM for all-day events). Reminders appear in the calendar under **Reminders**. To also get them as phone or computer notifications when the calendar is closed, each person opens **Reminders** and chooses **Turn on notifications** once per device.

- On iPhone and iPad, first use Share, then **Add to Home Screen**, and open the calendar from there.
- An event added late skips the reminders whose day has already passed. A moved event gets new ones.

## Try it

Needs [Node.js](https://nodejs.org) 22.13 or newer.

```bash
npm install
```

```bash
npm run demo
```

Open http://localhost:3000 and sign in as `admin`, `doctor` or `staff`, password `demo1234`. Use two different browsers (or a private window) to watch changes sync. Demo data is made up and disappears when you stop it.

## Put it on Vercel

The app runs on Vercel, with a Supabase database added through Vercel. Supabase also carries the live-update signal and the once-a-minute reminder timer.

1. In Vercel, choose **Add New → Project** and import this repository. Keep the suggested settings.
2. In the new project, open **Storage**, add **Supabase**, and choose the **Singapore** region (the app runs there too). Connect it to the project.
3. Open **Settings → Environment Variables** and add `ADMIN_PASSWORD`: a temporary password of at least 8 characters.
4. Open **Deployments** and **Redeploy** the latest one, so that it picks up both.
5. Open the site and sign in as `admin` with that password. You will be asked to choose a new one. Then add everyone under **People**.

`ADMIN_PASSWORD` is only used while there are no accounts, so you can delete it afterwards.

| Optional environment variable | Default |
|---|---|
| `TIME_ZONE`, which decides when reminders go out | `Asia/Manila` |
| `PUSH_CONTACT`, a `mailto:` address the push services can reach you at | `mailto:admin@example.com` |
| `ADMIN_USERNAME`, for the first account | `admin` |

### Good to know

- **Live updates:** next to the name, **Live** means changes arrive at once. If the signal is unavailable, it says **Updates every 10 s** and the page checks for itself.
- **Reminder timing:** the Supabase timer sets itself up on the first visit to the live site. If the project log says `Optional setup failed`, reminders still go out while anyone has the calendar open, and otherwise from Vercel's own timer, up to about 30 minutes late.
- **Preview deployments** use the same database as the live site unless you connect a separate one.
- Everyone who signs in can read every event, so keep patient details out of titles and notes.

## Code

`public/` is the web page. `api/index.js` is the entry point on Vercel. In `lib/`, `app.js` holds the API and permissions, `db.js` the tables, `reminders.js` the reminder times, `push.js` device notifications, `timer.js` the Supabase timer and `auth.js` the passwords.

Run the tests with `npm test`. They use an in-memory database; set `TEST_DATABASE_URL` to an empty Postgres database to test against a real server.
