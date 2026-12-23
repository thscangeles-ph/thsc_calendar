// Runs the app with made-up accounts and events, in memory and on this computer only.
import { openDb } from './db.js';
import { createApp } from './app.js';
import { hashPassword } from './auth.js';

const db = openDb(':memory:');
const password = await hashPassword('demo1234');
const addUser = db.prepare('INSERT INTO users (username, name, role, password, must_change) VALUES (?, ?, ?, ?, 0)');
addUser.run('admin', 'Ana Villanueva', 'admin', password);
addUser.run('doctor', 'Dr. Marco Reyes', 'doctor', password);
addUser.run('staff', 'Liza Santos', 'staff', password);

const now = new Date();
const day = (n) => {
  const d = new Date(now.getFullYear(), now.getMonth(), n);
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((x) => String(x).padStart(2, '0')).join('-');
};
const today = now.getDate();
const add = db.prepare(`INSERT INTO events (title, category, start_date, end_date, start_time, end_time, location, notes, created_by, updated_by, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
for (const [title, category, from, to, start, end, location, notes, by] of [
  ['Department heads meeting', 'meeting', 2, 2, '09:00', '10:30', 'Conference room', 'Bring the monthly census.', 1],
  ['Pediatrics clinic', 'duty', 4, 4, '08:00', '12:00', 'Room 3', '', 2],
  ['Infection control training', 'training', 8, 9, '13:00', '16:00', 'Training hall', 'Required for all new staff.', 1],
  ['Dr. Reyes on leave', 'leave', 14, 16, null, null, '', 'Dr. Cruz covers.', 2],
  ['Supplies delivery', 'other', 11, 11, '10:00', '11:00', 'Loading bay', '', 3],
  ['Pediatrics clinic', 'duty', 18, 18, '08:00', '12:00', 'Room 3', '', 2],
  ['Morning huddle', 'meeting', today, today, '08:00', '08:20', 'Nurses’ station', '', 3],
  ['Overnight duty', 'duty', today, today + 1, '22:00', '06:00', 'Emergency room', '', 2],
  ['Fire drill', 'training', today, today, '15:00', '15:30', 'Whole building', 'Assemble at the front parking area.', 1],
  ['Medical mission planning', 'meeting', today + 2, today + 2, '10:00', '11:00', 'Conference room', '', 1],
  ['Equipment inspection', 'other', today + 3, today + 3, '13:00', '15:00', 'Laboratory', '', 3],
  ['Clinic closed', 'holiday', 25, 25, null, null, '', '', 1],
]) add.run(title, category, day(from), day(to), start, end, location, notes, by, by, Date.now());

const port = Number(process.env.PORT) || 3000;
createApp(db, { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }).listen(port, '127.0.0.1', () => console.log(
  `Demo running at http://localhost:${port}\nSign in as admin, doctor or staff. Password for all three: demo1234\nNothing is saved when you stop it.`));
