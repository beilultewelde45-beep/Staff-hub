import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startDb, stopDb, clearDb } from './helpers/db.js';
import { createApp } from '../app.js';
import { User } from '../models/User.js';
import { Employee } from '../models/Employee.js';
import { Attendance } from '../models/Attendance.js';
import { AttendanceCorrection } from '../models/AttendanceCorrection.js';
import { AttendanceMonth } from '../models/AttendanceMonth.js';
import { LeaveRequest } from '../models/LeaveRequest.js';
import { AuditLog } from '../models/AuditLog.js';
import { seedUsers } from '../seed/seed.js';
import { seedEmployees } from '../seed/seedEmployees.js';
import { seedReference } from '../seed/seedReference.js';
import { requestCorrection, reviewCorrection, markAbsences } from '../services/attendanceWorkflowService.js';
import { login, newAgent } from './helpers/http.js';

const at = (s) => new Date(s);
const now = at('2026-12-10T09:00:00Z');
let app;
let employee;
let manager;
let outsider;
let admin;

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
  employee = await User.findOne({ email: 'employee@staffhub.test' }).lean();
  manager = await User.findOne({ email: 'manager@staffhub.test' }).lean();
  outsider = await User.findOne({ email: 'hr@staffhub.test' }).lean();
  admin = await User.findOne({ email: 'admin@staffhub.test' }).lean();
});

describe('attendance corrections', () => {
  test('employee requests a dated correction with a reason; duplicate pending request is blocked', async () => {
    const correction = await requestCorrection(employee, {
      workDate: '2026-12-02', checkInTime: '08:20', checkOutTime: '16:55', reason: 'Forgot to check in at the door.',
    }, { now });
    assert.equal(correction.status, 'pending');
    assert.equal(correction.requestedCheckIn.toISOString(), '2026-12-02T05:20:00.000Z');
    await assert.rejects(() => requestCorrection(employee, {
      workDate: '2026-12-02', checkInTime: '08:10', reason: 'Second request.',
    }, { now }), /already have a pending correction/);
    assert.equal(await AuditLog.countDocuments({ action: 'attendance.correction.request' }), 1);
  });

  test('missing reason, weekend, future date and locked month are rejected', async () => {
    await assert.rejects(() => requestCorrection(employee, { workDate: '2026-12-02', checkInTime: '08:20' }, { now }), /reason is required/);
    await assert.rejects(() => requestCorrection(employee, { workDate: '2026-12-05', checkInTime: '08:20', reason: 'Correction' }, { now }), /scheduled working days/);
    await assert.rejects(() => requestCorrection(employee, { workDate: '2026-12-11', checkInTime: '08:20', reason: 'Correction' }, { now }), /past working date/);
    await AttendanceMonth.create({ year: 2026, month: 12, status: 'locked' });
    await assert.rejects(() => requestCorrection(employee, { workDate: '2026-12-02', checkInTime: '08:20', reason: 'Correction' }, { now }), /month is locked/);
  });

  test('manager approves only own team; approval updates attendance and records late minutes', async () => {
    const req = await requestCorrection(employee, { workDate: '2026-12-02', checkInTime: '08:20', checkOutTime: '17:00', reason: 'Clock was offline.' }, { now });
    await assert.rejects(() => reviewCorrection(outsider, req._id, { decision: 'approve' }), { name: 'ForbiddenError' });
    const result = await reviewCorrection(manager, req._id, { decision: 'approve' });
    assert.equal(result.status, 'approved');
    const record = await Attendance.findOne({ employee: employee.employee, workDate: '2026-12-02' }).lean();
    assert.equal(record.source, 'correction');
    assert.equal(record.status, 'late');
    assert.equal(record.lateMinutes, 5);
    assert.equal(record.checkOutAt.toISOString(), '2026-12-02T14:00:00.000Z');
    assert.equal(await AuditLog.countDocuments({ action: 'attendance.correction.approve' }), 1);
  });

  test('rejection requires a reason and leaves attendance unchanged', async () => {
    const req = await requestCorrection(employee, { workDate: '2026-12-02', checkInTime: '08:10', reason: 'Clock was offline.' }, { now });
    await assert.rejects(() => reviewCorrection(manager, req._id, { decision: 'reject' }), /reason is required/);
    await reviewCorrection(manager, req._id, { decision: 'reject', reason: 'No supporting explanation.' });
    assert.equal(await Attendance.countDocuments({ employee: employee.employee, workDate: '2026-12-02' }), 0);
  });

  test('employee workflow is role-protected and renders the correction form', async () => {
    const employeeAgent = newAgent(app);
    await login(employeeAgent, 'employee@staffhub.test', 'Passw0rd!');
    assert.equal((await employeeAgent.get('/attendance/corrections')).status, 200);
    const adminAgent = newAgent(app);
    await login(adminAgent, 'admin@staffhub.test', 'Passw0rd!');
    assert.equal((await adminAgent.get('/attendance/corrections')).status, 403);
    assert.equal((await adminAgent.post('/attendance/corrections')).status, 403);
  });
});

describe('absence marking', () => {
  test('creates absent, on-leave, holiday and day-off rows; repeat is idempotent', async () => {
    const leaveType = (await import('../models/LeaveType.js')).LeaveType;
    const annual = await leaveType.findOne({ code: 'ANNUAL' }).lean();
    const target = await Employee.findById(employee.employee).lean();
    await LeaveRequest.create({ employee: target._id, leaveType: annual._id, startDate: '2026-12-02', endDate: '2026-12-02', workingDays: 1, reason: 'Approved leave', status: 'approved' });
    const first = await markAbsences('2026-12-02', { viewer: admin, now });
    assert.ok(first.created > 0);
    assert.equal((await Attendance.findOne({ employee: target._id, workDate: '2026-12-02' })).status, 'on_leave');
    assert.ok(await Attendance.exists({ workDate: '2026-12-02', status: 'absent' }));
    const second = await markAbsences('2026-12-02', { viewer: admin, now });
    assert.equal(second.created, 0);
    assert.equal(second.existing, first.employees);

    const monthEnd = at('2026-12-31T20:00:00Z');
    await markAbsences('2026-12-25', { viewer: admin, now: monthEnd });
    await markAbsences('2026-12-05', { viewer: admin, now: monthEnd });
    assert.ok(await Attendance.exists({ workDate: '2026-12-25', status: 'holiday' }));
    assert.ok(await Attendance.exists({ workDate: '2026-12-05', status: 'day_off' }));
  });

  test('only admins may manually run the absence workflow and dates cannot be future', async () => {
    await assert.rejects(() => markAbsences('2026-12-02', { viewer: manager, now }), { name: 'ForbiddenError' });
    await assert.rejects(() => markAbsences('2026-12-11', { viewer: admin, now }), /today or a past date/);
  });
});
