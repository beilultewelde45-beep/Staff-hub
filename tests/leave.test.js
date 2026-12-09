import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startDb, stopDb, clearDb } from './helpers/db.js';
import { csrfFrom, login, newAgent } from './helpers/http.js';
import { createApp } from '../app.js';
import { User } from '../models/User.js';
import { LeaveType } from '../models/LeaveType.js';
import { LeaveBalance } from '../models/LeaveBalance.js';
import { LeaveRequest } from '../models/LeaveRequest.js';
import { Attendance } from '../models/Attendance.js';
import { AuditLog } from '../models/AuditLog.js';
import { seedUsers, DEMO_PASSWORD } from '../seed/seed.js';
import { seedEmployees } from '../seed/seedEmployees.js';
import { seedReference } from '../seed/seedReference.js';
import { submit, review, cancel, preview, pendingFor, balancesFor } from '../services/leaveService.js';

const NOW = { now: new Date('2026-12-01T06:00:00Z') }; // Tue 1 Dec 2026, 09:00 Kampala

let app;
let grace; // employee@, reports to Sarah
let sarah; // manager@
let florence; // hr@
let annual;
let maternity;

const req = (type, startDate, endDate, extra = {}) => ({ leaveType: String(type._id), startDate, endDate, ...extra });
const user = (email) => User.findOne({ email }).lean();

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
  [grace, sarah, florence] = await Promise.all([user('employee@staffhub.test'), user('manager@staffhub.test'), user('hr@staffhub.test')]);
  annual = await LeaveType.findOne({ code: 'ANNUAL' }).lean();
  maternity = await LeaveType.findOne({ code: 'MATERNITY' }).lean();
});

const annualBalance = () => LeaveBalance.findOne({ employee: grace.employee, leaveType: annual._id, year: 2026 }).lean();

describe('submitting leave', () => {
  test('preview counts working days and shows the balance (BR-L9)', async () => {
    const p = await preview(grace, req(annual, '2026-12-24', '2026-12-29'), NOW);
    assert.equal(p.workingDays, 3); // Christmas + Boxing Day + weekend skipped
    assert.equal(p.available, 21);
    assert.deepEqual(p.holidays.sort(), ['Boxing Day', 'Christmas Day']);
  });

  test('a valid request waits for the manager and holds the days as pending', async () => {
    const r = await submit(grace, req(annual, '2026-12-07', '2026-12-09', { reason: 'Family visit' }), NOW);
    assert.equal(r.status, 'pending_manager');
    assert.equal(r.workingDays, 3);
    const b = await annualBalance();
    assert.equal(b.pending, 3);
    assert.equal(await AuditLog.countDocuments({ action: 'leave.submit' }), 1);
  });

  test('T-L7: overlapping a pending or approved request is refused', async () => {
    await submit(grace, req(annual, '2026-12-07', '2026-12-09'), NOW);
    await assert.rejects(() => submit(grace, req(annual, '2026-12-09', '2026-12-10'), NOW), /overlap/);
    await assert.rejects(() => submit(grace, req(annual, '2026-12-01', '2026-12-31'), NOW), /overlap/);
    await submit(grace, req(annual, '2026-12-10', '2026-12-10'), NOW); // the day after is fine
    assert.equal(await LeaveRequest.countDocuments(), 2);
  });

  test('T-L8: asking for more than the balance is refused and shows what is available', async () => {
    await LeaveBalance.updateOne({ employee: grace.employee, leaveType: annual._id, year: 2026 }, { $set: { allocated: 3 } }, { upsert: true });
    await assert.rejects(() => submit(grace, req(annual, '2026-12-14', '2026-12-17'), NOW), /asked for 4 working days but only 3 are available/);
    assert.equal(await LeaveRequest.countDocuments(), 0);
  });

  test('dates with no working days, the past, wrong order and missing fields are refused (T-G1)', async () => {
    await assert.rejects(() => submit(grace, req(annual, '2026-12-05', '2026-12-06'), NOW), /no working days/);
    await assert.rejects(() => submit(grace, req(annual, '2026-11-20', '2026-11-20'), NOW), /in the past/);
    await assert.rejects(() => submit(grace, req(annual, '2026-12-10', '2026-12-08'), NOW), /on or after the start date/);
    await assert.rejects(() => submit(grace, { leaveType: '', startDate: '', endDate: '' }, NOW), (e) => Boolean(e.details.leaveType && e.details.startDate && e.details.endDate));
  });

  test('cancelling a waiting request gives the days back', async () => {
    const r = await submit(grace, req(annual, '2026-12-07', '2026-12-09'), NOW);
    await cancel(grace, r._id);
    assert.equal((await LeaveRequest.findById(r._id)).status, 'cancelled');
    assert.equal((await annualBalance()).pending, 0);
    await assert.rejects(() => cancel(grace, r._id), { name: 'ValidationError' }); // already cancelled
  });

  test("you cannot cancel someone else's request", async () => {
    const r = await submit(grace, req(annual, '2026-12-07', '2026-12-09'), NOW);
    await assert.rejects(() => cancel(sarah, r._id), { name: 'ForbiddenError' });
  });
});

describe('reviewing leave (BR-L10, BR-L11, BR-G2, BR-G3)', () => {
  test('T-L10 + T-L11: 3 days annual is approved by the manager alone; balance and attendance follow', async () => {
    const r = await submit(grace, req(annual, '2026-12-07', '2026-12-09'), NOW);
    assert.equal((await pendingFor(sarah)).length, 1);
    assert.equal((await pendingFor(florence)).length, 0); // not HR's turn

    const result = await review(sarah, r._id, { decision: 'approve' });
    assert.equal(result.status, 'approved');
    const b = await annualBalance();
    assert.equal(b.used, 3);
    assert.equal(b.pending, 0);
    const days = await Attendance.find({ employee: grace.employee }).sort({ workDate: 1 }).lean();
    assert.deepEqual(days.map((d) => [d.workDate, d.status]), [['2026-12-07', 'on_leave'], ['2026-12-08', 'on_leave'], ['2026-12-09', 'on_leave']]);

    const audit = await AuditLog.findOne({ action: 'leave.approve' }).lean(); // T-A6
    assert.equal(String(audit.actor), String(sarah._id));
    assert.equal(audit.before.status, 'pending_manager');
    assert.equal(audit.after.status, 'approved');
  });

  test('T-L10: 7 days annual and any maternity leave go to HR after the manager', async () => {
    const long = await submit(grace, req(annual, '2026-12-14', '2026-12-22'), NOW);
    assert.equal(long.workingDays, 7);
    assert.equal((await review(sarah, long._id, { decision: 'approve' })).status, 'pending_hr');
    assert.equal((await annualBalance()).used, 0); // not final yet
    assert.equal((await pendingFor(florence)).length, 1);
    assert.equal((await review(florence, long._id, { decision: 'approve' })).status, 'approved');
    assert.equal((await annualBalance()).used, 7);

    const mat = await submit(grace, req(maternity, '2026-12-02', '2026-12-03'), NOW);
    assert.equal(mat.needsHr, true);
    assert.equal((await review(sarah, mat._id, { decision: 'approve' })).status, 'pending_hr');
  });

  test('HR cannot skip the manager stage; a manager cannot do the HR stage', async () => {
    const r = await submit(grace, req(annual, '2026-12-14', '2026-12-22'), NOW);
    await assert.rejects(() => review(florence, r._id, { decision: 'approve' }), /line manager/);
    await review(sarah, r._id, { decision: 'approve' });
    await assert.rejects(() => review(sarah, r._id, { decision: 'approve' }), /waiting for HR/);
  });

  test('T-G2: nobody approves their own leave (a manager without a manager goes straight to HR)', async () => {
    const own = await submit(sarah, req(annual, '2026-12-07', '2026-12-08'), NOW);
    assert.equal(own.status, 'pending_hr');
    await assert.rejects(() => review(sarah, own._id, { decision: 'approve' }), { name: 'ForbiddenError' });
    assert.equal((await pendingFor(sarah)).length, 0);

    const hrOwn = await submit(florence, req(annual, '2026-12-07', '2026-12-08'), NOW);
    await assert.rejects(() => review(florence, hrOwn._id, { decision: 'approve' }), /your own leave/);
    assert.equal((await pendingFor(florence)).map((r) => r.employeeName).includes('Florence Kato'), false);
  });

  test('T-G3: rejecting needs a reason; a rejection gives the days back', async () => {
    const r = await submit(grace, req(annual, '2026-12-07', '2026-12-09'), NOW);
    await assert.rejects(() => review(sarah, r._id, { decision: 'reject', reason: '  ' }), /reason is required/);
    assert.equal((await LeaveRequest.findById(r._id)).status, 'pending_manager');
    await review(sarah, r._id, { decision: 'reject', reason: 'Month-end close' });
    const saved = await LeaveRequest.findById(r._id).lean();
    assert.equal(saved.status, 'rejected');
    assert.equal(saved.managerDecision.reason, 'Month-end close');
    assert.equal((await annualBalance()).pending, 0);
  });

  test('a decided request cannot be decided again', async () => {
    const r = await submit(grace, req(annual, '2026-12-07', '2026-12-09'), NOW);
    await review(sarah, r._id, { decision: 'approve' });
    await assert.rejects(() => review(sarah, r._id, { decision: 'reject', reason: 'x' }), /already been decided/);
  });

  test('balances list every leave type for the year', async () => {
    const rows = await balancesFor(grace.employee, 2026);
    assert.equal(rows.find((b) => b.code === 'ANNUAL').available, 21);
    assert.equal(rows.find((b) => b.code === 'UNPAID').limited, false);
  });
});

describe('HTTP: leave pages', () => {
  async function signedIn(email) {
    const agent = newAgent(app);
    const res = await login(agent, email, DEMO_PASSWORD);
    assert.equal(res.status, 302);
    return agent;
  }

  test('employee requests leave in the browser, manager approves it from Approvals', async () => {
    const emp = await signedIn('employee@staffhub.test');
    const form = await emp.get('/leave/new');
    assert.equal(form.status, 200);
    assert.match(form.text, /Annual leave/);

    // Far enough ahead to be valid whatever today's date is.
    const body = { _csrf: csrfFrom(form.text), leaveType: String(annual._id), startDate: '2027-03-01', endDate: '2027-03-03', reason: 'Wedding' };
    const preview = await emp.get(`/leave/preview?leaveType=${annual._id}&startDate=2027-03-01&endDate=2027-03-03`);
    assert.equal(preview.body.ok, true);
    assert.equal(preview.body.workingDays, 3);

    const sent = await emp.post('/leave').type('form').send(body);
    assert.equal(sent.status, 302);
    const mine = await emp.get('/leave');
    assert.match(mine.text, /Leave request sent: 3 working days, waiting for your manager/);
    assert.match(mine.text, /Waiting for manager/);

    const again = await emp.post('/leave').type('form').send(body);
    assert.equal(again.status, 400);
    assert.match(again.text, /overlap/);

    const mgr = await signedIn('manager@staffhub.test');
    const inbox = await mgr.get('/approvals');
    assert.equal(inbox.status, 200);
    assert.match(inbox.text, /Grace Namuli/);
    const id = (await LeaveRequest.findOne())._id;
    const approved = await mgr.post(`/leave/${id}/review`).type('form').send({ _csrf: csrfFrom(inbox.text), decision: 'approve' });
    assert.equal(approved.headers.location, '/approvals');
    assert.match((await mgr.get('/approvals')).text, /Approved: leave for Grace Namuli/);
    assert.match((await emp.get('/leave')).text, /Approved/);
  });

  test('who can open what', async () => {
    const emp = await signedIn('employee@staffhub.test');
    assert.equal((await emp.get('/approvals')).status, 403);
    const admin = await signedIn('admin@staffhub.test');
    assert.equal((await admin.get('/leave')).status, 403);
    assert.equal((await admin.get('/approvals')).status, 403);
    const hr = await signedIn('hr@staffhub.test');
    const inbox = await hr.get('/approvals');
    assert.equal(inbox.status, 200);
    assert.match(inbox.text, /Profile change requests/);
  });

  test('an employee cannot review leave even with a valid token', async () => {
    await submit(grace, req(annual, '2026-12-07', '2026-12-09'), NOW);
    const emp = await signedIn('employee@staffhub.test');
    const token = csrfFrom((await emp.get('/')).text);
    const id = (await LeaveRequest.findOne())._id;
    const res = await emp.post(`/leave/${id}/review`).type('form').send({ _csrf: token, decision: 'approve' });
    assert.equal(res.status, 403);
  });
});
