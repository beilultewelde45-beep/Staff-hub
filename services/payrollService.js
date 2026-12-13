// Monthly attendance summary and four-eyes payroll workflow.
import mongoose from 'mongoose';
import { Attendance } from '../models/Attendance.js';
import { AttendanceMonth } from '../models/AttendanceMonth.js';
import { Compensation } from '../models/Compensation.js';
import { Employee } from '../models/Employee.js';
import { Holiday } from '../models/Holiday.js';
import { LeaveRequest } from '../models/LeaveRequest.js';
import { Loan } from '../models/Loan.js';
import { PayrollAdjustment } from '../models/PayrollAdjustment.js';
import { PayrollRun } from '../models/PayrollRun.js';
import { Payslip } from '../models/Payslip.js';
import { ForbiddenError, NotFoundError, ValidationError } from '../utils/errors.js';
import { hasAnyRole } from '../config/roles.js';
import { calculatePaye } from '../utils/paye.js';
import { dayjs, DATE_KEY, todayKey } from '../utils/time.js';
import { log } from './auditService.js';
import { getSettings } from './settingsService.js';
import { eachDay, dayKind, scheduleFor } from './workdayService.js';

const ID_RE = /^[0-9a-fA-F]{24}$/;
const sameId = (a, b) => Boolean(a) && Boolean(b) && String(a) === String(b);
const pad2 = (n) => String(n).padStart(2, '0');
const monthRange = (year, month) => {
  const first = `${year}-${pad2(month)}-01`;
  const last = dayjs(first, DATE_KEY).endOf('month').format(DATE_KEY);
  return { first, last, keys: eachDay(first, last) };
};

function requireRole(viewer, ...roles) {
  if (!hasAnyRole(viewer, roles)) throw new ForbiddenError();
}

function validPeriod(year, month) {
  const y = Number(year), m = Number(month);
  if (!Number.isInteger(y) || y < 2000 || y > 2100 || !Number.isInteger(m) || m < 1 || m > 12) throw new ValidationError('Choose a valid year and month.');
  return { year: y, month: m };
}

async function priorLockedRunIds(year, month, session) {
  return PayrollRun.find({ status: 'locked', $or: [{ year: { $lt: year } }, { year, month: { $lt: month } }] }).session(session ?? null).distinct('_id');
}

/** Freeze schedule-aware attendance/leave data at month close. */
export async function lockAttendanceMonth(viewer, input, { now = new Date() } = {}) {
  requireRole(viewer, 'payroll', 'hr');
  const { year, month } = validPeriod(input.year, input.month);
  const { first, last, keys } = monthRange(year, month);
  if (last >= todayKey(now)) throw new ValidationError('Only a completed month can be locked.');
  const existing = await AttendanceMonth.findOne({ year, month }).lean();
  if (existing?.status === 'locked') throw new ValidationError('This attendance month is already locked.');
  const [employees, holidayRows] = await Promise.all([
    Employee.find({ status: { $in: ['onboarding', 'active', 'exiting', 'exited'] }, hireDate: { $lte: new Date(`${last}T23:59:59.999+03:00`) } }).lean(),
    Holiday.find({ date: { $gte: first, $lte: last } }).lean(),
  ]);
  const holidays = new Map(holidayRows.map((h) => [h.date, h.name]));
  const employeeIds = employees.map((e) => e._id);
  const [records, leaves] = await Promise.all([
    Attendance.find({ employee: { $in: employeeIds }, workDate: { $gte: first, $lte: last } }).lean(),
    LeaveRequest.find({ employee: { $in: employeeIds }, status: 'approved', startDate: { $lte: last }, endDate: { $gte: first } }).populate('leaveType', 'paid').lean(),
  ]);
  const recordMap = new Map(records.map((r) => [`${r.employee}:${r.workDate}`, r]));
  const leaveMap = new Map();
  for (const leave of leaves) {
    const key = String(leave.employee);
    const rows = leaveMap.get(key) ?? [];
    rows.push(leave);
    leaveMap.set(key, rows);
  }
  const summary = [];
  for (const employee of employees) {
    if (employee.lastWorkingDay && todayKey(employee.lastWorkingDay) < first) continue;
    const schedule = await scheduleFor(employee);
    const row = { employee: employee._id, workingDays: 0, present: 0, late: 0, absent: 0, onLeave: 0, unpaidLeave: 0 };
    for (const key of keys) {
      if (employee.hireDate && todayKey(employee.hireDate) > key) continue;
      if (employee.lastWorkingDay && todayKey(employee.lastWorkingDay) < key) continue;
      if (dayKind(key, schedule, holidays) !== 'working') continue;
      row.workingDays += 1;
      const record = recordMap.get(`${employee._id}:${key}`);
      const leave = (leaveMap.get(String(employee._id)) ?? []).find((l) => l.startDate <= key && l.endDate >= key);
      if (leave) {
        row.onLeave += 1;
        if (leave.leaveType?.paid === false) row.unpaidLeave += 1;
      } else if (record?.status === 'on_leave') row.onLeave += 1;
      else if (record?.status === 'late') row.late += 1;
      else if (record?.status === 'present') row.present += 1;
      else row.absent += 1;
    }
    summary.push(row);
  }
  try {
    return await mongoose.connection.transaction(async (session) => {
      const monthRecord = await AttendanceMonth.findOneAndUpdate({ year, month, status: 'open' }, {
        $set: { status: 'locked', lockedBy: viewer._id, lockedAt: new Date(), summary },
      }, { upsert: true, new: true, session, runValidators: true, setDefaultsOnInsert: true });
      await log({ actor: viewer, action: 'attendance.month.lock', entity: 'AttendanceMonth', entityId: monthRecord._id, after: { year, month, employees: summary.length }, session });
      return monthRecord.toObject();
    });
  } catch (err) {
    if (err?.code === 11000) throw new ValidationError('This attendance month is already locked.');
    throw err;
  }
}

export async function listAttendanceMonths(viewer) {
  requireRole(viewer, 'payroll', 'hr');
  const rows = await AttendanceMonth.find().sort({ year: -1, month: -1 }).populate('lockedBy', 'displayName').lean();
  return rows;
}

function computeTotals(slips) {
  return slips.reduce((t, s) => {
    t.gross += s.gross; t.paye += s.paye; t.nssfEmployee += s.nssfEmployee; t.nssfEmployer += s.nssfEmployer;
    t.absenceDeduction += s.absenceDeduction; t.loanDeduction += s.loanDeduction; t.adjustments += s.adjustments;
    t.deductions += s.paye + s.nssfEmployee + s.absenceDeduction + s.loanDeduction;
    t.net += s.net; return t;
  }, { gross: 0, paye: 0, nssfEmployee: 0, nssfEmployer: 0, absenceDeduction: 0, loanDeduction: 0, adjustments: 0, deductions: 0, net: 0 });
}

export async function preparePayroll(viewer, input) {
  requireRole(viewer, 'payroll');
  const { year, month } = validPeriod(input.year, input.month);
  const attendanceMonth = await AttendanceMonth.findOne({ year, month, status: 'locked' }).lean();
  if (!attendanceMonth) throw new ValidationError('Lock the attendance month before preparing payroll.');
  if (await PayrollRun.exists({ year, month, type: 'regular' })) throw new ValidationError('A payroll run already exists for this month.');
  const settings = await getSettings();
  const ids = attendanceMonth.summary.filter((r) => r.workingDays > 0).map((r) => r.employee);
  const previousLockedRuns = await priorLockedRunIds(year, month);
  const [employees, pays, loans, adjustments] = await Promise.all([
    Employee.find({ _id: { $in: ids } }).select('firstName lastName employeeNo').lean(),
    Compensation.find({ employee: { $in: ids } }).lean(),
    Loan.find({ employee: { $in: ids }, status: 'active', balance: { $gt: 0 } }).lean(),
    PayrollAdjustment.find({ approvedBy: { $ne: null }, appliedInRun: null, targetRun: { $in: previousLockedRuns } }).lean(),
  ]);
  const summaryByEmployee = new Map(attendanceMonth.summary.map((r) => [String(r.employee), r]));
  const payByEmployee = new Map(pays.map((p) => [String(p.employee), p]));
  const loansByEmployee = new Map();
  for (const l of loans) { const rows = loansByEmployee.get(String(l.employee)) ?? []; rows.push(l); loansByEmployee.set(String(l.employee), rows); }
  const adjustmentsByEmployee = new Map();
  for (const a of adjustments) { const rows = adjustmentsByEmployee.get(String(a.employee)) ?? []; rows.push(a); adjustmentsByEmployee.set(String(a.employee), rows); }
  const slips = [];
  for (const employee of employees) {
    const pay = payByEmployee.get(String(employee._id));
    if (!pay) throw new ValidationError(`Missing approved pay details for ${employee.firstName} ${employee.lastName}.`);
    const summary = summaryByEmployee.get(String(employee._id));
    const basic = Math.round(pay.basicSalary);
    const allowances = pay.allowances.map((a) => ({ name: a.name, amount: Math.round(a.amount) }));
    const gross = basic + allowances.reduce((sum, a) => sum + a.amount, 0);
    const nssfEmployee = Math.round(gross * settings.nssfEmployeeRate);
    const nssfEmployer = Math.round(gross * settings.nssfEmployerRate);
    const paye = calculatePaye(gross, settings.payeBands);
    const unpaidDays = summary.absent + summary.unpaidLeave;
    const absenceDeduction = settings.absenceDeductionEnabled && summary.workingDays
      ? Math.min(gross, Math.round((basic / summary.workingDays) * unpaidDays)) : 0;
    const loanDeduction = Math.min(
      Math.max(0, gross - nssfEmployee - paye - absenceDeduction),
      (loansByEmployee.get(String(employee._id)) ?? []).reduce((sum, l) => sum + Math.min(l.balance, l.monthlyInstalment), 0),
    );
    const adjustments = (adjustmentsByEmployee.get(String(employee._id)) ?? [])
      .filter((a) => { const target = a.targetRun; return target && String(target) !== ''; })
      .reduce((sum, a) => sum + a.amount, 0);
    const net = gross - nssfEmployee - paye - absenceDeduction - loanDeduction + adjustments;
    slips.push({ employee: employee._id, basic, allowances, gross, workingDays: summary.workingDays, present: summary.present, late: summary.late, absent: summary.absent, onLeave: summary.onLeave, unpaidDays, absenceDeduction, paye, nssfEmployee, nssfEmployer, loanDeduction, adjustments, net, published: false });
  }
  return mongoose.connection.transaction(async (session) => {
    const [run] = await PayrollRun.create([{ year, month, type: 'regular', status: 'draft', preparedBy: viewer._id, attendanceMonth: attendanceMonth._id, totals: computeTotals(slips) }], { session });
    if (slips.length) await Payslip.insertMany(slips.map((s) => ({ ...s, run: run._id })), { session });
    await log({ actor: viewer, action: 'payroll.prepare', entity: 'PayrollRun', entityId: run._id, after: { year, month, employees: slips.length, totals: run.totals, attendanceMonth: attendanceMonth._id }, session });
    return run.toObject();
  });
}

export async function listRuns(viewer) {
  requireRole(viewer, 'payroll', 'hr');
  return PayrollRun.find().sort({ year: -1, month: -1 }).populate('preparedBy', 'displayName').populate('approvedBy', 'displayName').lean();
}

export async function getRun(viewer, id) {
  requireRole(viewer, 'payroll', 'hr');
  if (!ID_RE.test(String(id))) throw new NotFoundError('Payroll run not found.');
  const run = await PayrollRun.findById(id).populate('preparedBy', 'displayName').populate('approvedBy', 'displayName').lean();
  if (!run) throw new NotFoundError('Payroll run not found.');
  const slips = await Payslip.find({ run: id }).populate('employee', 'firstName lastName employeeNo').sort({ 'employee.firstName': 1 }).lean();
  return { run, slips };
}

export async function submitRun(viewer, id) {
  requireRole(viewer, 'payroll');
  const run = await PayrollRun.findOneAndUpdate({ _id: id, status: 'draft', preparedBy: viewer._id }, { $set: { status: 'submitted' } }, { new: true });
  if (!run) throw new ValidationError('Only the payroll preparer can submit a draft run.');
  await log({ actor: viewer, action: 'payroll.submit', entity: 'PayrollRun', entityId: id, after: { status: run.status } });
  return run.toObject();
}

export async function reviewRun(viewer, id, { decision, reason = '' } = {}) {
  requireRole(viewer, 'hr');
  if (!ID_RE.test(String(id))) throw new NotFoundError('Payroll run not found.');
  if (!['approve', 'reject'].includes(decision)) throw new ValidationError('Choose approve or reject.');
  const run = await PayrollRun.findById(id).lean();
  if (!run) throw new NotFoundError('Payroll run not found.');
  if (sameId(run.preparedBy, viewer._id)) throw new ForbiddenError('The payroll preparer cannot approve their own run.');
  const cleanReason = typeof reason === 'string' ? reason.trim() : '';
  if (decision === 'reject' && !cleanReason) throw new ValidationError('A reason is required to reject payroll.');
  const status = decision === 'approve' ? 'approved' : 'rejected';
  const updated = await PayrollRun.findOneAndUpdate({ _id: id, status: 'submitted' }, { $set: { status, approvedBy: decision === 'approve' ? viewer._id : null, rejectionReason: cleanReason } }, { new: true });
  if (!updated) throw new ValidationError('This payroll run is not waiting for review.');
  await log({ actor: viewer, action: `payroll.${decision}`, entity: 'PayrollRun', entityId: id, before: { status: 'submitted' }, after: { status }, reason: cleanReason });
  return updated.toObject();
}

export async function lockPayrollRun(viewer, id) {
  requireRole(viewer, 'payroll');
  if (!ID_RE.test(String(id))) throw new NotFoundError('Payroll run not found.');
  return mongoose.connection.transaction(async (session) => {
    const run = await PayrollRun.findOne({ _id: id, status: 'approved' }).session(session);
    if (!run) throw new ValidationError('Only an approved payroll run can be locked.');
    await Payslip.updateMany({ run: run._id }, { $set: { published: true } }, { session });
    const slips = await Payslip.find({ run: run._id }).session(session).lean();
    for (const slip of slips) {
      let remaining = slip.loanDeduction;
      const loans = await Loan.find({ employee: slip.employee, status: 'active', balance: { $gt: 0 } }).sort({ createdAt: 1 }).session(session);
      for (const loan of loans) {
        if (!remaining) break;
        const pay = Math.min(remaining, loan.balance);
        loan.balance -= pay; remaining -= pay;
        if (loan.balance === 0) loan.status = 'settled';
        await loan.save({ session });
      }
    }
    const previousRuns = await priorLockedRunIds(run.year, run.month, session);
    await PayrollAdjustment.updateMany({ approvedBy: { $ne: null }, appliedInRun: null, targetRun: { $in: previousRuns } }, { $set: { appliedInRun: run._id } }, { session });
    run.status = 'locked'; run.lockedBy = viewer._id; run.lockedAt = new Date();
    await run.save({ session });
    await log({ actor: viewer, action: 'payroll.lock', entity: 'PayrollRun', entityId: run._id, after: { status: 'locked', payslipsPublished: slips.length }, session });
    return run.toObject();
  });
}

export async function ownPayslips(viewer) {
  requireRole(viewer, 'employee');
  if (!viewer.employee) throw new ForbiddenError();
  return Payslip.find({ employee: viewer.employee, published: true }).sort({ createdAt: -1 }).populate('run', 'year month status').lean();
}

export async function ownPayslip(viewer, id) {
  requireRole(viewer, 'employee');
  if (!viewer.employee || !ID_RE.test(String(id))) throw new NotFoundError('Payslip not found.');
  const slip = await Payslip.findOne({ _id: id, employee: viewer.employee, published: true }).populate('run', 'year month status').populate('employee', 'firstName lastName employeeNo').lean();
  if (!slip) throw new NotFoundError('Payslip not found.');
  return slip;
}

export async function createAdjustment(viewer, input) {
  requireRole(viewer, 'payroll');
  const employee = String(input.employee ?? ''); const targetRun = String(input.targetRun ?? '');
  const amount = Number(String(input.amount ?? '').replace(/[ ,]/g, ''));
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (!ID_RE.test(employee) || !ID_RE.test(targetRun)) throw new ValidationError('Choose an employee and locked payroll run.');
  if (!Number.isInteger(amount) || amount === 0 || !reason || reason.length > 500) throw new ValidationError('Adjustment must be a non-zero whole UGX amount and include a reason (max 500 characters).');
  const [person, run] = await Promise.all([Employee.findById(employee).lean(), PayrollRun.findById(targetRun).lean()]);
  if (!person || !run) throw new NotFoundError('Employee or payroll run not found.');
  if (run.status !== 'locked') throw new ValidationError('Adjustments can only correct a locked payroll run.');
  const adjustment = await PayrollAdjustment.create({ employee, targetRun, amount, reason, createdBy: viewer._id });
  await log({ actor: viewer, action: 'payroll.adjustment.create', entity: 'PayrollAdjustment', entityId: adjustment._id, after: { employee, targetRun, amount }, reason });
  return adjustment.toObject();
}

export async function approveAdjustment(viewer, id) {
  requireRole(viewer, 'hr');
  if (!ID_RE.test(String(id))) throw new NotFoundError('Adjustment not found.');
  const item = await PayrollAdjustment.findById(id).lean();
  if (!item) throw new NotFoundError('Adjustment not found.');
  if (sameId(item.createdBy, viewer._id)) throw new ForbiddenError('The adjustment creator cannot approve it.');
  const updated = await PayrollAdjustment.findOneAndUpdate({ _id: id, approvedBy: null, appliedInRun: null }, { $set: { approvedBy: viewer._id } }, { new: true });
  if (!updated) throw new ValidationError('This adjustment is already approved or applied.');
  await log({ actor: viewer, action: 'payroll.adjustment.approve', entity: 'PayrollAdjustment', entityId: id, after: { approvedBy: viewer._id } });
  return updated.toObject();
}

export async function listAdjustments(viewer) {
  requireRole(viewer, 'payroll', 'hr');
  return PayrollAdjustment.find().sort({ createdAt: -1 }).populate('employee', 'firstName lastName employeeNo').populate('targetRun', 'year month status').populate('createdBy', 'displayName').populate('approvedBy', 'displayName').lean();
}

export async function listEmployeesForPayroll(viewer) {
  requireRole(viewer, 'payroll');
  return Employee.find({ status: { $in: ['onboarding', 'active', 'exiting'] } }).select('firstName lastName employeeNo').sort({ firstName: 1 }).lean();
}

export async function listLoans(viewer) {
  requireRole(viewer, 'payroll');
  return Loan.find().sort({ createdAt: -1 }).populate('employee', 'firstName lastName employeeNo').lean();
}

export async function createLoan(viewer, input) {
  requireRole(viewer, 'payroll');
  const employee = String(input.employee ?? '');
  const principal = Number(String(input.principal ?? '').replace(/[ ,]/g, ''));
  const instalment = Number(String(input.monthlyInstalment ?? '').replace(/[ ,]/g, ''));
  if (!ID_RE.test(employee) || !Number.isInteger(principal) || principal < 1 || !Number.isInteger(instalment) || instalment < 1) throw new ValidationError('Choose an employee and enter positive whole UGX amounts.');
  if (!(await Employee.exists({ _id: employee }))) throw new NotFoundError('Employee not found.');
  const loan = await Loan.create({ employee, principal, monthlyInstalment: instalment, balance: principal, reason: String(input.reason ?? '').trim().slice(0, 300) });
  await log({ actor: viewer, action: 'loan.create', entity: 'Loan', entityId: loan._id, after: { employee, principal, monthlyInstalment: instalment } });
  return loan.toObject();
}

export async function paymentReport(viewer, id) {
  requireRole(viewer, 'payroll', 'hr');
  if (!ID_RE.test(String(id))) throw new NotFoundError('Payroll run not found.');
  const run = await PayrollRun.findById(id).lean();
  if (!run || run.status !== 'locked') throw new ValidationError('Payment report is available after payroll is locked.');
  const slips = await Payslip.find({ run: id, published: true }).populate('employee', 'firstName lastName employeeNo').lean();
  const compensation = await Compensation.find({ employee: { $in: slips.map((s) => s.employee._id) } }).select('employee bankName bankAccountNo').lean();
  const byEmployee = new Map(compensation.map((p) => [String(p.employee), p]));
  return slips.map((s) => ({ ...s, payment: byEmployee.get(String(s.employee._id)) ?? null }));
}

export const payrollService = { lockAttendanceMonth, listAttendanceMonths, preparePayroll, listRuns, getRun, submitRun, reviewRun, lockPayrollRun, ownPayslips, ownPayslip, createAdjustment, approveAdjustment, listAdjustments, listEmployeesForPayroll, createLoan, listLoans, paymentReport };
