import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startDb, stopDb, clearDb } from './helpers/db.js';
import { login, newAgent } from './helpers/http.js';
import { createApp } from '../app.js';
import { User } from '../models/User.js';
import { Employee } from '../models/Employee.js';
import { Attendance } from '../models/Attendance.js';
import { AttendanceMonth } from '../models/AttendanceMonth.js';
import { LeaveType } from '../models/LeaveType.js';
import { LeaveRequest } from '../models/LeaveRequest.js';
import { PayrollRun } from '../models/PayrollRun.js';
import { Payslip } from '../models/Payslip.js';
import { PayrollAdjustment } from '../models/PayrollAdjustment.js';
import { Loan } from '../models/Loan.js';
import { Compensation } from '../models/Compensation.js';
import { AuditLog } from '../models/AuditLog.js';
import { eachDay, dayKind, holidaysBetween, scheduleFor } from '../services/workdayService.js';
import { seedUsers } from '../seed/seed.js';
import { seedEmployees } from '../seed/seedEmployees.js';
import { seedReference } from '../seed/seedReference.js';
import {
  lockAttendanceMonth, preparePayroll, submitRun, reviewRun, lockPayrollRun,
  ownPayslips, ownPayslip, createAdjustment, approveAdjustment, createLoan,
} from '../services/payrollService.js';

const now = new Date('2026-12-31T20:00:00Z');
let app;
let payroll;
let hr;
let employee;
let employee2;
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
  payroll = await User.findOne({ email: 'payroll@staffhub.test' }).lean();
  hr = await User.findOne({ email: 'hr@staffhub.test' }).lean();
  employee = await User.findOne({ email: 'employee@staffhub.test' }).lean();
  employee2 = await User.findOne({ email: 'manager@staffhub.test' }).lean();
  admin = await User.findOne({ email: 'admin@staffhub.test' }).lean();
});

async function prepareLockedNovember() {
  const rows = await Employee.find({ status: 'active' }).populate('schedule').lean();
  const holidays = await holidaysBetween('2026-11-01', '2026-11-30');
  const days = eachDay('2026-11-01', '2026-11-30');
  const annual = await LeaveType.findOne({ code: 'ANNUAL' }).lean();
  const unpaid = await LeaveType.findOne({ code: 'UNPAID' }).lean();
  const person = rows.find((e) => String(e._id) === String(employee.employee));
  const onLeaveDay = '2026-11-03';
  const unpaidDay = '2026-11-04';
  await LeaveRequest.create([
    { employee: person._id, leaveType: annual._id, startDate: onLeaveDay, endDate: onLeaveDay, workingDays: 1, reason: 'Annual leave', status: 'approved' },
    { employee: person._id, leaveType: unpaid._id, startDate: unpaidDay, endDate: unpaidDay, workingDays: 1, reason: 'Unpaid leave', status: 'approved' },
  ]);
  for (const e of rows) {
    const schedule = await scheduleFor(e);
    for (const date of days) {
      if (dayKind(date, schedule, holidays) !== 'working') continue;
      if (String(e._id) === String(person._id) && date === '2026-11-02') continue; // one unexcused absence
      const status = String(e._id) === String(person._id) && [onLeaveDay, unpaidDay].includes(date) ? 'on_leave' : 'present';
      await Attendance.create({ employee: e._id, workDate: date, status, source: status === 'on_leave' ? 'system' : 'self' });
    }
  }
  return { person, onLeaveDay, unpaidDay };
}

describe('attendance month locking and payroll', () => {
  test('lock requires a completed month, is HR/payroll only, and freezes schedule-aware summary', async () => {
    await prepareLockedNovember();
    await assert.rejects(() => lockAttendanceMonth(employee, { year: 2026, month: 11 }, { now }), { name: 'ForbiddenError' });
    await assert.rejects(() => lockAttendanceMonth(payroll, { year: 2026, month: 12 }, { now }), /completed month/);
    const locked = await lockAttendanceMonth(payroll, { year: '2026', month: '11' }, { now });
    assert.equal(locked.status, 'locked');
    const row = locked.summary.find((r) => String(r.employee) === String(employee.employee));
    assert.equal(row.workingDays, 21);
    assert.equal(row.absent, 1);
    assert.equal(row.onLeave, 2);
    assert.equal(row.unpaidLeave, 1);
    await assert.rejects(() => lockAttendanceMonth(hr, { year: 2026, month: 11 }, { now }), /already locked/);
  });

  test('monthly run uses locked data; four-eyes approval; payslips publish only after payroll lock', async () => {
    const { person } = await prepareLockedNovember();
    await assert.rejects(() => preparePayroll(payroll, { year: 2026, month: 11 }), /Lock the attendance month/);
    await lockAttendanceMonth(payroll, { year: 2026, month: 11 }, { now });
    const run = await preparePayroll(payroll, { year: 2026, month: 11 });
    assert.equal(run.status, 'draft');
    const slip = await Payslip.findOne({ run: run._id, employee: person._id }).lean();
    assert.equal(slip.published, false);
    assert.equal(slip.unpaidDays, 2);
    assert.equal(slip.gross, 1_950_000);
    assert.equal(slip.nssfEmployee, 97_500);
    assert.equal(slip.nssfEmployer, 195_000);
    assert.ok(slip.absenceDeduction > 0);
    await assert.rejects(() => submitRun(hr, run._id), { name: 'ForbiddenError' });
    await submitRun(payroll, run._id);
    await assert.rejects(() => reviewRun(payroll, run._id, { decision: 'approve' }), { name: 'ForbiddenError' });
    await reviewRun(hr, run._id, { decision: 'approve' });
    await lockPayrollRun(payroll, run._id);
    const locked = await PayrollRun.findById(run._id).lean();
    assert.equal(locked.status, 'locked');
    assert.ok(await Payslip.exists({ run: run._id, published: true }));
    const own = await ownPayslips(employee);
    assert.equal(own.length, 1);
    await assert.rejects(() => ownPayslip(employee2, slip._id), /not found/);
    const immutable = await Payslip.findById(slip._id);
    immutable.net += 1;
    await assert.rejects(() => immutable.save(), /locked payslip cannot be changed/);
    assert.ok(await AuditLog.exists({ action: 'payroll.lock', entityId: run._id }));
  });

  test('payroll pages enforce roles and CSV is available only after lock', async () => {
    await prepareLockedNovember();
    await lockAttendanceMonth(payroll, { year: 2026, month: 11 }, { now });
    const run = await preparePayroll(payroll, { year: 2026, month: 11 });
    const payrollAgent = newAgent(app);
    await login(payrollAgent, 'payroll@staffhub.test', 'Passw0rd!');
    assert.equal((await payrollAgent.get('/payroll')).status, 200);
    assert.equal((await payrollAgent.get(`/payroll/${run._id}`)).status, 200);
    assert.equal((await payrollAgent.get(`/payroll/${run._id}/report.csv`)).status, 400);
    await submitRun(payroll, run._id);
    await reviewRun(hr, run._id, { decision: 'approve' });
    await lockPayrollRun(payroll, run._id);
    const response = await payrollAgent.get(`/payroll/${run._id}/report.csv`);
    const person = await Employee.findById(employee.employee).select('employeeNo firstName lastName').lean();
    const pay = await Compensation.findOne({ employee: employee.employee }).lean();
    const slip = await Payslip.findOne({ run: run._id, employee: employee.employee }).lean();
    assert.equal(response.status, 200);
    assert.match(response.headers['content-type'], /text\/csv/);
    assert.match(response.text, /^Employee No,Employee,Bank,Bank Account,Net UGX/);
    assert.ok(response.text.includes(person.employeeNo));
    assert.ok(response.text.includes(`${person.firstName} ${person.lastName}`));
    assert.ok(response.text.includes(pay.bankAccountNo));
    assert.ok(response.text.includes(String(slip.net)));
    const employeeAgent = newAgent(app);
    await login(employeeAgent, 'employee@staffhub.test', 'Passw0rd!');
    assert.equal((await employeeAgent.get('/payroll')).status, 403);
    assert.equal((await employeeAgent.get('/me/payslips')).status, 200);
  });
});

describe('loans and authorized payroll adjustments', () => {
  test('adjustment needs a locked target, reason, and HR approval by a different person', async () => {
    await prepareLockedNovember();
    const month = await lockAttendanceMonth(payroll, { year: 2026, month: 11 }, { now });
    const run = await preparePayroll(payroll, { year: 2026, month: 11 });
    await submitRun(payroll, run._id);
    await reviewRun(hr, run._id, { decision: 'approve' });
    await lockPayrollRun(payroll, run._id);
    const adjustment = await createAdjustment(payroll, { employee: String(employee.employee), targetRun: String(run._id), amount: '-25000', reason: 'Corrected unpaid amount.' });
    await assert.rejects(() => approveAdjustment(payroll, adjustment._id), { name: 'ForbiddenError' });
    await approveAdjustment(hr, adjustment._id);
    assert.ok(await PayrollAdjustment.exists({ _id: adjustment._id, approvedBy: hr._id }));
    const loan = await createLoan(payroll, { employee: String(employee2.employee), principal: '100000', monthlyInstalment: '25000' });
    assert.equal(loan.balance, 100000);
    assert.ok(await Loan.exists({ _id: loan._id, status: 'active' }));
    assert.ok(month._id);

    const nextMonth = await AttendanceMonth.create({
      year: 2026, month: 12, status: 'locked', lockedBy: payroll._id, lockedAt: now,
      summary: [{ employee: employee.employee, workingDays: 1, present: 1, late: 0, absent: 0, onLeave: 0, unpaidLeave: 0 }],
    });
    const nextRun = await preparePayroll(payroll, { year: 2026, month: 12 });
    const nextSlip = await Payslip.findOne({ run: nextRun._id, employee: employee.employee }).lean();
    assert.equal(nextRun.attendanceMonth.toString(), nextMonth._id.toString());
    assert.equal(nextSlip.adjustments, -25000);
    await submitRun(payroll, nextRun._id);
    await reviewRun(hr, nextRun._id, { decision: 'approve' });
    await lockPayrollRun(payroll, nextRun._id);
    assert.ok(await PayrollAdjustment.exists({ _id: adjustment._id, appliedInRun: nextRun._id }));
  });

  test('loan instalment is deducted from payroll and reduces the balance when the run locks', async () => {
    const { person } = await prepareLockedNovember();
    const loan = await createLoan(payroll, { employee: String(person._id), principal: '100000', monthlyInstalment: '25000' });
    await lockAttendanceMonth(payroll, { year: 2026, month: 11 }, { now });
    const run = await preparePayroll(payroll, { year: 2026, month: 11 });
    const slip = await Payslip.findOne({ run: run._id, employee: person._id }).lean();
    assert.equal(slip.loanDeduction, 25000);
    assert.equal((await Loan.findById(loan._id)).balance, 100000);
    await submitRun(payroll, run._id);
    await reviewRun(hr, run._id, { decision: 'approve' });
    await lockPayrollRun(payroll, run._id);
    const updatedLoan = await Loan.findById(loan._id).lean();
    assert.equal(updatedLoan.balance, 75000);
    assert.equal(updatedLoan.status, 'active');
  });
});
