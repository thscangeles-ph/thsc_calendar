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

- Device notifications need the app to be on an HTTPS address (or `localhost`).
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

## Run it for real

```bash
npm start
```

The first start prints a temporary password for the `admin` account. Sign in, choose your own password, then add everyone under **People**. Each person gets a temporary password that they replace at first sign-in.

| Setting (environment variable) | Default |
|---|---|
| `PORT` | `3000` |
| `DB_FILE` | `data/calendar.db` |
| `TIME_ZONE`, which decides when reminders go out | `Asia/Manila` |
| `PUSH_CONTACT`, a `mailto:` address the push services can reach you at | `mailto:admin@example.com` |
| `ADMIN_USERNAME`, `ADMIN_PASSWORD` | `admin`, random. Used on the first start only |

### Hosting

- Use a host that runs **one always-on Node process with a persistent disk**, and point `DB_FILE` at that disk. Serverless hosts such as Vercel will not work with this version: they keep neither the database file nor the live connections.
- Serve it over HTTPS. The proxy must set `X-Forwarded-Proto: https` (most do), which marks the login cookie as secure.
- Back up the database regularly. Copy it while the app is stopped, or use `sqlite3 calendar.db ".backup copy.db"`.
- Everyone who signs in can read every event, so keep patient details out of titles and notes.

## Code

`server.js` starts the app, `app.js` holds the API, permissions and live updates, `auth.js` the passwords, `db.js` the tables, `reminders.js` the reminder times, `push.js` device notifications, and `public/` the web page. Run the tests with `npm test`.
