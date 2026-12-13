// Leave (E4): request → manager review → (HR review when needed) → approved; balances and attendance follow.
// BR-L7 no overlap · BR-L8 within balance · BR-L9 working days · BR-L10 manager then HR · BR-L11 balance + attendance
// BR-G2 nobody approves their own leave · BR-G3 reject needs a reason · BR-G4 audited.
import mongoose from 'mongoose';
import { Employee } from '../models/Employee.js';
import { User } from '../models/User.js';
import { LeaveType } from '../models/LeaveType.js';
import { LeaveBalance } from '../models/LeaveBalance.js';
import { LeaveRequest, OPEN_LEAVE_STATUSES } from '../models/LeaveRequest.js';
import { Attendance } from '../models/Attendance.js';
import { hasAnyRole } from '../config/roles.js';
import { ForbiddenError, NotFoundError, ValidationError } from '../utils/errors.js';
import { todayKey, isDateKey, dayjs, DATE_KEY } from '../utils/time.js';
import { log } from './auditService.js';
import { getSettings } from './settingsService.js';
import { scheduleFor, holidaysBetween, dayKind, eachDay } from './workdayService.js';

/** Leave longer than this (working days) also needs HR approval (Settings.hrApprovalThresholdDays). */
export const HR_APPROVAL_THRESHOLD_DAYS = 5;
const SICK_BACKDATE_DAYS = 14;
const OBJECT_ID_RE = /^[0-9a-fA-F]{24}$/;

export const LEAVE_STATUS_LABELS = Object.freeze({
  pending_manager: 'Waiting for manager',
  pending_hr: 'Waiting for HR',
  approved: 'Approved',
  rejected: 'Rejected',
  cancelled: 'Cancelled',
});
export const LEAVE_STATUS_BADGES = Object.freeze({
  pending_manager: 'b-warn',
  pending_hr: 'b-warn',
  approved: 'b-ok',
  rejected: 'b-bad',
  cancelled: '',
});

const str = (v) => (typeof v === 'string' ? v.trim() : '');
const sameId = (a, b) => Boolean(a) && Boolean(b) && String(a) === String(b);

async function ownEmployee(viewer) {
  if (!viewer?.employee) throw new ForbiddenError('Your account is not linked to an employee record.');
  const employee = await Employee.findById(viewer.employee).populate('schedule').lean();
  if (!employee) throw new ForbiddenError('Your account is not linked to an employee record.');
  return employee;
}

export async function listTypes() {
  return LeaveType.find({ active: true }).sort({ annualAllowance: -1, name: 1 }).lean();
}

/** Make sure the employee has a balance row for every limited leave type in that year. */
export async function ensureBalances(employeeId, year, session) {
  const types = await LeaveType.find({ active: true, annualAllowance: { $ne: null } }).session(session ?? null).lean();
  for (const t of types) {
    await LeaveBalance.updateOne(
      { employee: employeeId, leaveType: t._id, year },
      { $setOnInsert: { allocated: t.annualAllowance, used: 0, pending: 0 } },
      { upsert: true, session },
    );
  }
}

/** Balances for one year, one row per leave type (unlimited types show no numbers). */
export async function balancesFor(employeeId, year) {
  await ensureBalances(employeeId, year);
  const [types, rows] = await Promise.all([listTypes(), LeaveBalance.find({ employee: employeeId, year }).lean()]);
  const byType = new Map(rows.map((b) => [String(b.leaveType), b]));
  return types.map((t) => {
    const b = byType.get(String(t._id));
    return {
      typeId: t._id,
      code: t.code,
      name: t.name,
      paid: t.paid,
      limited: t.annualAllowance !== null,
      allocated: b?.allocated ?? null,
      used: b?.used ?? 0,
      pending: b?.pending ?? 0,
      available: b ? b.allocated - b.used - b.pending : null,
    };
  });
}

/** Check the form and work out the numbers. Throws ValidationError with per-field details. */
async function evaluate(employee, input, { now = new Date() } = {}) {
  const errors = {};
  const typeId = str(input.leaveType);
  const start = str(input.startDate);
  const end = str(input.endDate);
  const reason = str(input.reason);

  const type = OBJECT_ID_RE.test(typeId) ? await LeaveType.findOne({ _id: typeId, active: true }).lean() : null;
  if (!type) errors.leaveType = 'Choose a leave type.';
  if (!isDateKey(start)) errors.startDate = 'Choose a start date.';
  if (!isDateKey(end)) errors.endDate = 'Choose an end date.';
  if (reason.length > 300) errors.reason = 'The reason is too long (max 300 characters).';
  if (Object.keys(errors).length) throw new ValidationError('Please fix the highlighted fields.', errors);

  if (end < start) throw new ValidationError('The end date must be on or after the start date.', { endDate: 'Must be on or after the start date.' });
  if (start.slice(0, 4) !== end.slice(0, 4)) {
    throw new ValidationError('A request cannot cross into a new year. Split it into two requests.', { endDate: 'Same year as the start date, please.' });
  }
  const today = todayKey(now);
  const earliest = type.code === 'SICK' ? dayjs(today, DATE_KEY).subtract(SICK_BACKDATE_DAYS, 'day').format(DATE_KEY) : today;
  if (start < earliest) {
    throw new ValidationError(
      type.code === 'SICK' ? `Sick leave can be recorded up to ${SICK_BACKDATE_DAYS} days back.` : 'The start date is in the past.',
      { startDate: 'Too far in the past.' },
    );
  }

  const schedule = await scheduleFor(employee);
  const holidays = await holidaysBetween(start, end);
  const workingDays = eachDay(start, end).filter((k) => dayKind(k, schedule, holidays) === 'working').length;
  if (workingDays === 0) {
    throw new ValidationError('Those dates have no working days (weekend or public holiday), so no leave is needed.', { endDate: 'No working days in this range.' });
  }

  const year = Number(start.slice(0, 4));
  let available = null;
  if (type.annualAllowance !== null) {
    await ensureBalances(employee._id, year);
    const b = await LeaveBalance.findOne({ employee: employee._id, leaveType: type._id, year }).lean();
    available = b.allocated - b.used - b.pending;
  }

  const settings = await getSettings();
  const needsHr = type.requiresHrApproval || workingDays > (settings.hrApprovalThresholdDays ?? HR_APPROVAL_THRESHOLD_DAYS);
  return { type, start, end, reason, workingDays, available, needsHr, year, schedule, holidays };
}

/** Live preview for the form: working days, balance, and who must approve. Never saves anything. */
export async function preview(viewer, input, { now = new Date() } = {}) {
  const employee = await ownEmployee(viewer);
  const r = await evaluate(employee, input, { now });
  return {
    workingDays: r.workingDays,
    available: r.available,
    enough: r.available === null || r.workingDays <= r.available,
    needsHr: r.needsHr,
    holidays: [...r.holidays.values()],
  };
}

export async function submit(viewer, input, { now = new Date() } = {}) {
  const employee = await ownEmployee(viewer);
  const r = await evaluate(employee, input, { now });

  // BR-L7: no overlap with a pending or approved request.
  const clash = await LeaveRequest.findOne({
    employee: employee._id,
    status: { $in: OPEN_LEAVE_STATUSES },
    startDate: { $lte: r.end },
    endDate: { $gte: r.start },
  }).lean();
  if (clash) {
    throw new ValidationError(
      `These dates overlap your ${LEAVE_STATUS_LABELS[clash.status].toLowerCase()} request for ${clash.startDate} – ${clash.endDate}.`,
      { startDate: 'Overlaps another request.' },
    );
  }

  // BR-L8: not more than the available balance.
  if (r.available !== null && r.workingDays > r.available) {
    throw new ValidationError(
      `Not enough ${r.type.name.toLowerCase()}: you asked for ${r.workingDays} working day${r.workingDays === 1 ? '' : 's'} but only ${r.available} ${r.available === 1 ? 'is' : 'are'} available.`,
      { endDate: `Only ${r.available} day${r.available === 1 ? '' : 's'} available.` },
    );
  }

  // Nobody to do the manager stage → straight to HR.
  const status = employee.manager ? 'pending_manager' : 'pending_hr';

  return mongoose.connection.transaction(async (session) => {
    const request = new LeaveRequest({
      employee: employee._id,
      leaveType: r.type._id,
      startDate: r.start,
      endDate: r.end,
      workingDays: r.workingDays,
      reason: r.reason,
      status,
      needsHr: r.needsHr,
    });
    await request.save({ session });
    if (r.available !== null) {
      // Re-check inside the transaction so two quick requests cannot both use the last days.
      const held = await LeaveBalance.findOneAndUpdate(
        { employee: employee._id, leaveType: r.type._id, year: r.year, $expr: { $gte: [{ $subtract: ['$allocated', { $add: ['$used', '$pending'] }] }, r.workingDays] } },
        { $inc: { pending: r.workingDays } },
        { new: true, session },
      );
      if (!held) throw new ValidationError('Your balance changed in the meantime. Please check it and try again.');
    }
    await log({
      actor: viewer,
      action: 'leave.submit',
      entity: 'LeaveRequest',
      entityId: request._id,
      after: { type: r.type.code, startDate: r.start, endDate: r.end, workingDays: r.workingDays, status },
      session,
    });
    return request.toObject();
  });
}

async function releasePending(request, session) {
  const type = await LeaveType.findById(request.leaveType).session(session).lean();
  if (type?.annualAllowance === null) return;
  await LeaveBalance.updateOne(
    { employee: request.employee, leaveType: request.leaveType, year: Number(request.startDate.slice(0, 4)) },
    { $inc: { pending: -request.workingDays } },
    { session },
  );
}

/** The employee withdraws a request that nobody has decided yet. */
export async function cancel(viewer, requestId) {
  const employee = await ownEmployee(viewer);
  if (!OBJECT_ID_RE.test(String(requestId))) throw new NotFoundError('Leave request not found.');
  const existing = await LeaveRequest.findById(requestId).lean();
  if (!existing) throw new NotFoundError('Leave request not found.');
  if (!sameId(existing.employee, employee._id)) throw new ForbiddenError('You can only cancel your own requests.');
  if (!['pending_manager', 'pending_hr'].includes(existing.status)) throw new ValidationError('Only requests that are still waiting can be cancelled.');

  await mongoose.connection.transaction(async (session) => {
    const claimed = await LeaveRequest.findOneAndUpdate(
      { _id: requestId, status: existing.status },
      { $set: { status: 'cancelled', cancelledAt: new Date() } },
      { new: true, session },
    );
    if (!claimed) throw new ValidationError('This request was decided in the meantime.');
    await releasePending(claimed, session);
    await log({ actor: viewer, action: 'leave.cancel', entity: 'LeaveRequest', entityId: claimed._id, before: { status: existing.status }, after: { status: 'cancelled' }, session });
  });
}

function toRow(r) {
  const emp = r.employee?.firstName ? r.employee : null;
  return {
    _id: r._id,
    typeName: r.leaveType?.name ?? '',
    typeCode: r.leaveType?.code ?? '',
    startDate: r.startDate,
    endDate: r.endDate,
    workingDays: r.workingDays,
    reason: r.reason,
    status: r.status,
    needsHr: r.needsHr,
    createdAt: r.createdAt,
    managerDecision: r.managerDecision,
    hrDecision: r.hrDecision,
    employeeId: emp?._id ?? r.employee,
    employeeName: emp ? `${emp.firstName} ${emp.lastName}` : '',
    employeeNo: emp?.employeeNo ?? '',
    rejectReason: r.hrDecision?.decision === 'rejected' ? r.hrDecision.reason : r.managerDecision?.decision === 'rejected' ? r.managerDecision.reason : '',
  };
}

/** My requests (newest first) and this year's balances. */
export async function listMine(viewer, { now = new Date() } = {}) {
  const employee = await ownEmployee(viewer);
  const year = Number(todayKey(now).slice(0, 4));
  const [requests, balances] = await Promise.all([
    LeaveRequest.find({ employee: employee._id }).sort({ startDate: -1 }).limit(50).populate('leaveType', 'name code').lean(),
    balancesFor(employee._id, year),
  ]);
  return { year, requests: requests.map(toRow), balances, hasManager: Boolean(employee.manager) };
}

/** Requests waiting for this viewer: manager stage for their team, HR stage for HR. Never their own (BR-G2). */
export async function pendingFor(viewer) {
  const or = [];
  if (hasAnyRole(viewer, ['manager']) && viewer.employee) {
    const team = await Employee.find({ manager: viewer.employee }).distinct('_id');
    if (team.length) or.push({ status: 'pending_manager', employee: { $in: team } });
  }
  if (hasAnyRole(viewer, ['hr'])) or.push({ status: 'pending_hr' });
  if (!or.length) return [];
  const filter = { $or: or };
  if (viewer.employee) filter.employee = { $ne: viewer.employee };
  // A manager's own team filter uses `employee: {$in}` inside $or; the outer $ne still applies.
  const requests = await LeaveRequest.find(filter)
    .sort({ startDate: 1 })
    .populate('leaveType', 'name code')
    .populate('employee', 'firstName lastName employeeNo')
    .lean();
  return requests.map(toRow);
}

/** Approved leave from today on, for the viewer's team (manager) or everyone (HR). */
export async function upcomingFor(viewer, { now = new Date(), limit = 20 } = {}) {
  const filter = { status: 'approved', endDate: { $gte: todayKey(now) } };
  if (!hasAnyRole(viewer, ['hr'])) {
    if (!hasAnyRole(viewer, ['manager']) || !viewer.employee) return [];
    filter.employee = { $in: await Employee.find({ manager: viewer.employee }).distinct('_id') };
  }
  const requests = await LeaveRequest.find(filter)
    .sort({ startDate: 1 })
    .limit(limit)
    .populate('leaveType', 'name code')
    .populate('employee', 'firstName lastName employeeNo')
    .lean();
  return requests.map(toRow);
}

/** BR-L11: mark each working day of approved leave as on_leave (days already checked in are left alone). */
async function markLeaveDays(request, session) {
  const employee = await Employee.findById(request.employee).populate('schedule').session(session).lean();
  const schedule = await scheduleFor(employee);
  const holidays = await holidaysBetween(request.startDate, request.endDate);
  for (const key of eachDay(request.startDate, request.endDate)) {
    if (dayKind(key, schedule, holidays) !== 'working') continue;
    const existing = await Attendance.findOne({ employee: request.employee, workDate: key }).session(session).lean();
    if (existing?.checkInAt) continue;
    await Attendance.updateOne(
      { employee: request.employee, workDate: key },
      { $set: { status: 'on_leave', source: 'system', leaveRequest: request._id, lateMinutes: 0 } },
      { upsert: true, session },
    );
  }
}

/** Approve or reject at the current stage. Returns the new status. */
export async function review(viewer, requestId, { decision, reason = '' } = {}) {
  if (!hasAnyRole(viewer, ['manager', 'hr'])) throw new ForbiddenError();
  if (!['approve', 'reject'].includes(decision)) throw new ValidationError('Choose approve or reject.');
  if (!OBJECT_ID_RE.test(String(requestId))) throw new NotFoundError('Leave request not found.');

  const existing = await LeaveRequest.findById(requestId).populate('employee', 'firstName lastName manager').lean();
  if (!existing) throw new NotFoundError('Leave request not found.');
  if (sameId(existing.employee._id, viewer.employee)) throw new ForbiddenError('You cannot approve or reject your own leave.'); // BR-G2

  let stage;
  if (existing.status === 'pending_manager') {
    if (!hasAnyRole(viewer, ['manager']) || !sameId(existing.employee.manager, viewer.employee)) {
      throw new ForbiddenError("Only this employee's line manager can review this request.");
    }
    stage = 'manager';
  } else if (existing.status === 'pending_hr') {
    if (!hasAnyRole(viewer, ['hr'])) throw new ForbiddenError('This request is waiting for HR.');
    stage = 'hr';
  } else {
    throw new ValidationError('This request has already been decided.');
  }

  const cleanReason = str(reason);
  if (decision === 'reject' && !cleanReason) throw new ValidationError('A reason is required to reject a request.'); // BR-G3

  let next;
  if (decision === 'reject') next = 'rejected';
  else if (stage === 'manager' && existing.needsHr) next = 'pending_hr';
  else next = 'approved';

  const decisionDoc = { by: viewer._id, at: new Date(), decision: decision === 'approve' ? 'approved' : 'rejected', reason: cleanReason };

  await mongoose.connection.transaction(async (session) => {
    const claimed = await LeaveRequest.findOneAndUpdate(
      { _id: requestId, status: existing.status }, // only if nobody decided it in the meantime
      { $set: { status: next, [stage === 'manager' ? 'managerDecision' : 'hrDecision']: decisionDoc } },
      { new: true, session },
    );
    if (!claimed) throw new ValidationError('This request was decided in the meantime.');

    if (next === 'rejected') await releasePending(claimed, session);
    if (next === 'approved') {
      const type = await LeaveType.findById(claimed.leaveType).session(session).lean();
      if (type.annualAllowance !== null) {
        await LeaveBalance.updateOne(
          { employee: claimed.employee, leaveType: claimed.leaveType, year: Number(claimed.startDate.slice(0, 4)) },
          { $inc: { pending: -claimed.workingDays, used: claimed.workingDays } },
          { session },
        );
      }
      await markLeaveDays(claimed, session);
    }

    await log({
      actor: viewer,
      action: `leave.${decision}`,
      entity: 'LeaveRequest',
      entityId: claimed._id,
      before: { status: existing.status },
      after: { status: next, stage },
      reason: cleanReason,
      session,
    });
  });

  return {
    status: next,
    stage,
    employeeName: `${existing.employee.firstName} ${existing.employee.lastName}`,
  };
}

/** Name of the person who decided, for the "my requests" page. */
export async function deciderNames(rows) {
  const ids = [...new Set(rows.flatMap((r) => [r.managerDecision?.by, r.hrDecision?.by]).filter(Boolean).map(String))];
  const users = await User.find({ _id: { $in: ids } }).select('displayName').lean();
  return new Map(users.map((u) => [String(u._id), u.displayName]));
}

export const leaveService = { listTypes, ensureBalances, balancesFor, preview, submit, cancel, listMine, pendingFor, upcomingFor, review, deciderNames };
