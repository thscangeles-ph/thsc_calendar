import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { createApp, ensureAdmin } from './app.js';

const db = openDb(process.env.DB_FILE || fileURLToPath(new URL('./data/calendar.db', import.meta.url)));
const first = await ensureAdmin(db, process.env.ADMIN_USERNAME, process.env.ADMIN_PASSWORD);
if (first) {
  console.log(`\nFirst start: sign in as "${first.username}"${process.env.ADMIN_PASSWORD ? ' with ADMIN_PASSWORD' : ` with the temporary password ${first.password}`}\nYou will be asked to choose a new one.\n`);
}
const port = Number(process.env.PORT) || 3000;
createApp(db, { timeZone: process.env.TIME_ZONE, pushContact: process.env.PUSH_CONTACT }).listen(port, () => console.log(`THSC Calendar is running at http://localhost:${port}`));
