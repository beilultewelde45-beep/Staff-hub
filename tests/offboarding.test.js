import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startDb, stopDb, clearDb } from './helpers/db.js';
import { createApp } from '../app.js';
import { User } from '../models/User.js';
import { Employee } from '../models/Employee.js';
import { Asset } from '../models/Asset.js';
import { AssetAssignment } from '../models/AssetAssignment.js';
import { Loan } from '../models/Loan.js';
import { ExitCase } from '../models/ExitCase.js';
import { AuditLog } from '../models/AuditLog.js';
import { Attendance } from '../models/Attendance.js';
import { LeaveRequest } from '../models/LeaveRequest.js';
import { Compensation } from '../models/Compensation.js';
import { Payslip } from '../models/Payslip.js';
import { seedUsers } from '../seed/seed.js';
import { seedEmployees } from '../seed/seedEmployees.js';
import { seedReference } from '../seed/seedReference.js';
import { openExitCase, getExitCase, completeClearance, closeExitCase, deactivateLeavers } from '../services/offboardingService.js';
import { createDailyJobRunner } from '../jobs/daily.js';

// Keep the fixture ahead of the real Kampala date so the service's
// last-working-day rule remains meaningful whenever the suite is run.
const lastWorkingDay = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
const lastWorkingDayUtc = new Date(`${lastWorkingDay}T18:00:00Z`); // 21:00 EAT
const dayBefore = new Date(`${lastWorkingDay}T12:00:00Z`);
dayBefore.setUTCDate(dayBefore.getUTCDate() - 1);
let app;
let hr;
let manager;
let employee;
let payroll;
let assetUser;
let admin;
let target;

before(async () => {
  await startDb();
  app = createApp({ sessionSecret: 'test-secret' });
});
after(stopDb);
beforeEach(async () => {
  await clearDb();
  await seedUsers({ rounds: 4 });
  await seedReference();
  await seedEmployees();
  hr = await User.findOne({ email: 'hr@staffhub.test' }).lean();
  manager = await User.findOne({ email: 'manager@staffhub.test' }).lean();
  employee = await User.findOne({ email: 'employee@staffhub.test' }).lean();
  payroll = await User.findOne({ email: 'payroll@staffhub.test' }).lean();
  assetUser = await User.findOne({ email: 'assets@staffhub.test' }).lean();
  admin = await User.findOne({ email: 'admin@staffhub.test' }).lean();
  target = await Employee.findById(employee.employee).lean();
});

describe('exit case and clearance', () => {
  test('HR opens case, employee becomes exiting, and close waits for all required clearance', async () => {
    const exit = await openExitCase(hr, { employee: String(target._id), type: 'resignation', lastWorkingDay, reason: 'Employee submitted notice.' });
    assert.equal((await Employee.findById(target._id)).status, 'exiting');
    assert.equal(exit.clearance.length, 6);
    await assert.rejects(() => closeExitCase(hr, exit._id), /Clearance is incomplete/);

    await completeClearance(manager, exit._id, 'handover', { notes: 'Client list handed over.' });
    await completeClearance(employee, exit._id, 'employee_handover');
    await completeClearance(payroll, exit._id, 'final_pay');
    await completeClearance(admin, exit._id, 'it_access');
    const ready = await getExitCase(hr, exit._id);
    assert.equal(ready.canClose, true); // assets and loans have no outstanding records
    await closeExitCase(hr, exit._id);
    assert.equal((await ExitCase.findById(exit._id)).status, 'closed');
    assert.equal((await Employee.findById(target._id)).status, 'exiting');
    assert.equal(await AuditLog.countDocuments({ entity: 'ExitCase' }), 6);
  });

  test('open asset and loan balances are live clearance blockers; only HR opens and closes cases', async () => {
    const asset = await Asset.create({ name: 'Work laptop', tag: 'AST-EXIT-1', status: 'assigned' });
    await AssetAssignment.create({ asset: asset._id, employee: target._id, issuedBy: assetUser._id, issuedAt: dayBefore, open: true });
    const loan = await Loan.create({ employee: target._id, principal: 100000, monthlyInstalment: 25000, balance: 75000, status: 'active' });
    const exit = await openExitCase(hr, { employee: String(target._id), lastWorkingDay, reason: 'End of contract.' });
    const waiting = await getExitCase(assetUser, exit._id);
    assert.equal(waiting.auto.openAssets, 1);
    assert.equal(waiting.auto.loans, 1);
    assert.equal(waiting.canClose, false);
    await assert.rejects(() => completeClearance(assetUser, exit._id, 'assets'), /completed automatically/);
    await assert.rejects(() => openExitCase(manager, { employee: String(target._id), lastWorkingDay, reason: 'No access.' }), { name: 'ForbiddenError' });
    await AssetAssignment.updateOne({ asset: asset._id }, { $set: { open: false, returnedAt: dayBefore } });
    await Loan.updateOne({ _id: loan._id }, { $set: { status: 'settled', balance: 0 } });
    const clearedAuto = await getExitCase(hr, exit._id);
    assert.equal(clearedAuto.auto.openAssets, 0);
    assert.equal(clearedAuto.auto.loans, 0);
  });

  test('accounts deactivate only after the Kampala last working day and records remain', async () => {
    const exit = await openExitCase(hr, { employee: String(target._id), lastWorkingDay, reason: 'Notice.' });
    const before = await deactivateLeavers({ viewer: admin, now: lastWorkingDayUtc }); // 21:00 EAT, still last day
    assert.equal(before.deactivated, 0);
    const after = await deactivateLeavers({ viewer: admin, now: new Date(lastWorkingDayUtc.getTime() + 3 * 60 * 60 * 1000) }); // 00:00 EAT the following day
    assert.equal(after.deactivated, 1);
    assert.equal((await User.findById(employee._id)).isActive, false);
    assert.equal((await Employee.findById(target._id)).status, 'exited');
    assert.ok(await ExitCase.exists({ _id: exit._id }));
    assert.ok(await Employee.exists({ _id: target._id }));
  });

  test('role protected exit pages render and reject unrelated users', async () => {
    const exit = await openExitCase(hr, { employee: String(target._id), lastWorkingDay, reason: 'Notice.' });
  const agent = (await import('supertest')).default.agent(app);
    const loginPage = await agent.get('/login');
    const token = /name="_csrf" value="([^"]+)"/.exec(loginPage.text)[1];
  await agent.post('/login').type('form').send({ email: 'recruiter@staffhub.test', password: 'Passw0rd!', _csrf: token });
    assert.equal((await agent.get('/exits')).status, 200);
    assert.equal((await agent.get(`/exits/${exit._id}`)).status, 403);
  });
});

test('daily jobs run once at the documented Kampala times', async () => {
  const events = [];
  const runner = createDailyJobRunner({ markAbsencesFn: async (d) => events.push(`absence:${d}`), deactivateLeaversFn: async () => events.push('deactivate'), logger: { error() {} } });
  const night = new Date('2026-12-13T20:55:00Z'); // 23:55 EAT
  await runner(night); await runner(night);
  assert.deepEqual(events, ['absence:2026-12-13']);
  const morning = new Date('2026-12-14T21:10:00Z'); // 00:10 EAT on Dec 15
  await runner(morning); await runner(morning);
  assert.deepEqual(events, ['absence:2026-12-13', 'deactivate']);
});

test('employee, payroll and audit history cannot be hard deleted through model APIs', async () => {
  for (const model of [Employee, Attendance, LeaveRequest, Compensation, Payslip, ExitCase]) {
    await assert.rejects(model.deleteOne({}), /retained and cannot be permanently deleted/);
    await assert.rejects(model.deleteMany({}), /retained and cannot be permanently deleted/);
  }
  await assert.rejects(AuditLog.deleteOne({}), /append-only/);
});
