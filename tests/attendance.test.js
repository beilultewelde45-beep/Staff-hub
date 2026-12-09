import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startDb, stopDb, clearDb } from './helpers/db.js';
import { csrfFrom, login, newAgent } from './helpers/http.js';
import { createApp } from '../app.js';
import { User } from '../models/User.js';
import { Employee } from '../models/Employee.js';
import { Attendance } from '../models/Attendance.js';
import { WorkSchedule } from '../models/WorkSchedule.js';
import { seedUsers, DEMO_PASSWORD } from '../seed/seed.js';
import { seedEmployees } from '../seed/seedEmployees.js';
import { seedReference } from '../seed/seedReference.js';
import { checkIn, checkOut, today, myMonth, teamDay, lateMinutesFor } from '../services/attendanceService.js';
import { countWorkingDays, isoWeekday } from '../services/workdayService.js';
import { fmtTime } from '../utils/time.js';

// Fixed moments (Kampala = UTC+3). Wed 2 Dec 2026 is a normal working day.
const at = (iso) => new Date(iso);
const WED_0800 = at('2026-12-02T05:00:00Z');
const WED_0815 = at('2026-12-02T05:15:00Z');
const WED_0816 = at('2026-12-02T05:16:00Z');
const WED_1700 = at('2026-12-02T14:00:00Z');
const SAT_0900 = at('2026-12-05T06:00:00Z');
const XMAS_0900 = at('2026-12-25T06:00:00Z'); // Friday, public holiday

let app;
let grace; // employee@ (User, with .employee)
let sarah; // manager@

before(async () => {
  await startDb();
  app = createApp({ sessionSecret: 'test-secret', loginRateLimit: 1000 });
});
after(stopDb);

beforeEach(async () => {
  await clearDb();
  await seedUsers({ rounds: 4 });
  await seedReference();
  await seedEmployees();
  // T-L3 uses an 08:00 start with 15 minutes grace.
  const early = await WorkSchedule.create({ name: 'Early', workDays: [1, 2, 3, 4, 5], startTime: '08:00', endTime: '17:00', graceMinutes: 15 });
  await Employee.updateMany({}, { $set: { schedule: early._id } });
  grace = await User.findOne({ email: 'employee@staffhub.test' }).lean();
  sarah = await User.findOne({ email: 'manager@staffhub.test' }).lean();
});

describe('working days (BR-L9)', () => {
  test('ISO weekdays: Monday is 1, Sunday is 7', () => {
    assert.equal(isoWeekday('2026-12-07'), 1);
    assert.equal(isoWeekday('2026-12-06'), 7);
  });

  test('T-L9: weekends and holidays are not counted', async () => {
    // Thu 24 Dec → Tue 29 Dec: Thu, (Fri 25 holiday), (Sat 26 holiday + weekend), (Sun), Mon, Tue = 3
    assert.equal(await countWorkingDays('2026-12-24', '2026-12-29'), 3);
    assert.equal(await countWorkingDays('2026-12-05', '2026-12-06'), 0);
    await assert.rejects(() => countWorkingDays('2026-12-10', '2026-12-01'), { name: 'ValidationError' });
  });
});

describe('check in / check out (BR-L1 – BR-L4)', () => {
  test('T-L3: 08:15 is on time, 08:16 is 1 minute late', async () => {
    const schedule = { startTime: '08:00', graceMinutes: 15 };
    assert.equal(lateMinutesFor(WED_0815, '2026-12-02', schedule), 0);
    assert.equal(lateMinutesFor(WED_0816, '2026-12-02', schedule), 1);

    const record = await checkIn(grace, { now: WED_0816 });
    assert.equal(record.status, 'late');
    assert.equal(record.lateMinutes, 1);
    const onTime = await checkIn(sarah, { now: WED_0815 });
    assert.equal(onTime.status, 'present');
  });

  test('T-L1: checking in twice the same day is refused and leaves one record', async () => {
    await checkIn(grace, { now: WED_0800 });
    await assert.rejects(() => checkIn(grace, { now: WED_0815 }), /already checked in today at 08:00/);
    assert.equal(await Attendance.countDocuments({ employee: grace.employee }), 1);
  });

  test('T-L1: two check-ins at the same moment still give one record (database index)', async () => {
    const results = await Promise.allSettled([checkIn(grace, { now: WED_0800 }), checkIn(grace, { now: WED_0800 })]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(await Attendance.countDocuments({ employee: grace.employee }), 1);
  });

  test('T-L2: no check-out before check-in, and only one check-out', async () => {
    await assert.rejects(() => checkOut(grace, { now: WED_1700 }), /have not checked in/);
    await checkIn(grace, { now: WED_0800 });
    const out = await checkOut(grace, { now: WED_1700 });
    assert.equal(out.checkOutAt.toISOString(), WED_1700.toISOString());
    await assert.rejects(() => checkOut(grace, { now: WED_1700 }), /already checked out/);
  });

  test('T-L4: no check-in on a Saturday or a public holiday', async () => {
    await assert.rejects(() => checkIn(grace, { now: SAT_0900 }), /not one of your scheduled working days/);
    await assert.rejects(() => checkIn(grace, { now: XMAS_0900 }), /public holiday \(Christmas Day\)/);
    assert.equal(await Attendance.countDocuments(), 0);
  });

  test('an account without an employee record (admin) cannot check in', async () => {
    const admin = await User.findOne({ email: 'admin@staffhub.test' }).lean();
    await assert.rejects(() => checkIn(admin, { now: WED_0800 }), { name: 'ForbiddenError' });
  });

  test('T-G5: times are shown in Kampala time', async () => {
    const record = await checkIn(grace, { now: at('2026-12-02T07:30:00Z') });
    assert.equal(fmtTime(record.checkInAt), '10:30');
  });

  test("today() tells the dashboard what buttons to show", async () => {
    let t = await today(grace, { now: WED_0800 });
    assert.equal(t.canCheckIn, true);
    await checkIn(grace, { now: WED_0800 });
    t = await today(grace, { now: WED_0815 });
    assert.equal(t.canCheckIn, false);
    assert.equal(t.canCheckOut, true);
    t = await today(grace, { now: XMAS_0900 });
    assert.equal(t.kind, 'holiday');
    assert.equal(t.holidayName, 'Christmas Day');
  });
});

describe('month and team views', () => {
  test('my month: past working days without a record show as absent; weekends and holidays do not', async () => {
    await checkIn(grace, { now: WED_0816 });
    const m = await myMonth(grace, { month: '2026-12', now: at('2026-12-03T10:00:00Z') });
    const day = (key) => m.days.find((d) => d.key === key);
    assert.equal(day('2026-12-01').status, 'absent');
    assert.equal(day('2026-12-02').status, 'late');
    assert.equal(day('2026-12-03').status, 'not_in'); // today, not yet in
    assert.equal(day('2026-12-05').status, 'day_off');
    assert.equal(day('2026-12-25').status, 'holiday');
    assert.equal(day('2026-12-28').status, 'upcoming');
    assert.equal(m.totals.late, 1);
    assert.equal(m.totals.absent, 1);
  });

  test("a manager sees only their own team; HR sees everyone", async () => {
    await checkIn(grace, { now: WED_0816 });
    const team = await teamDay(sarah, { date: '2026-12-02', now: WED_1700 });
    assert.deepEqual(team.rows.map((r) => r.name), ['Grace Namuli']);
    assert.equal(team.rows[0].status, 'late');

    const hr = await User.findOne({ email: 'hr@staffhub.test' }).lean();
    const all = await teamDay(hr, { date: '2026-12-02', now: WED_1700 });
    assert.equal(all.rows.length, 6);

    const emp = await User.findOne({ email: 'payroll@staffhub.test' }).lean();
    await assert.rejects(() => teamDay(emp, {}), { name: 'ForbiddenError' });
  });
});

describe('HTTP: who can use the attendance pages', () => {
  async function signedIn(email) {
    const agent = newAgent(app);
    const res = await login(agent, email, DEMO_PASSWORD);
    assert.equal(res.status, 302);
    return agent;
  }

  test('logged out: redirected to the login page (T-A1)', async () => {
    const res = await newAgent(app).get('/attendance/me');
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, '/login');
  });

  test('employee: My attendance opens, Team attendance is forbidden; dashboard shows the widget', async () => {
    const agent = await signedIn('employee@staffhub.test');
    const mine = await agent.get('/attendance/me?month=2026-12');
    assert.equal(mine.status, 200);
    assert.match(mine.text, /December 2026/);
    assert.match(mine.text, /Christmas Day/);
    assert.equal((await agent.get('/attendance/team')).status, 403);
    assert.match((await agent.get('/')).text, /Attendance today/);
  });

  test('manager and HR can open Team attendance; admin cannot use either page', async () => {
    const manager = await signedIn('manager@staffhub.test');
    const res = await manager.get('/attendance/team?date=2026-12-02');
    assert.equal(res.status, 200);
    assert.match(res.text, /Grace Namuli/);
    assert.equal((await (await signedIn('hr@staffhub.test')).get('/attendance/team')).status, 200);

    const admin = await signedIn('admin@staffhub.test');
    assert.equal((await admin.get('/attendance/me')).status, 403);
    assert.equal((await admin.get('/attendance/team')).status, 403);
    assert.doesNotMatch((await admin.get('/')).text, /Attendance today/);
  });

  test('check-in button posts with CSRF and comes back with a message', async () => {
    const agent = await signedIn('employee@staffhub.test');
    const page = await agent.get('/');
    const res = await agent.post('/attendance/check-in').type('form').set('Referer', 'http://127.0.0.1/').send({ _csrf: csrfFrom(page.text) });
    assert.equal(res.status, 302);
    const after = await agent.get('/');
    // Depending on the real day this either checks in or explains why not (weekend/holiday): both are flash messages.
    assert.match(after.text, /Checked in at|not one of your scheduled working days|public holiday/);
  });

  test('a forged CSRF token is refused', async () => {
    const agent = await signedIn('employee@staffhub.test');
    const res = await agent.post('/attendance/check-in').type('form').send({ _csrf: 'forged' });
    assert.equal(res.status, 403);
    assert.equal(await Attendance.countDocuments(), 0);
  });
});
