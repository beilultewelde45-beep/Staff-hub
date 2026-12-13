// Attendance corrections and explicit daily absence marking.
import mongoose from 'mongoose';
import { Attendance } from '../models/Attendance.js';
import { AttendanceCorrection } from '../models/AttendanceCorrection.js';
import { AttendanceMonth } from '../models/AttendanceMonth.js';
import { Employee } from '../models/Employee.js';
import { LeaveRequest } from '../models/LeaveRequest.js';
import { ForbiddenError, NotFoundError, ValidationError } from '../utils/errors.js';
import { hasAnyRole } from '../config/roles.js';
import { isDateKey, kampalaDateTime, todayKey } from '../utils/time.js';
import { log } from './auditService.js';
import { dayKind, holidaysBetween, scheduleFor } from './workdayService.js';
import { lateMinutesFor } from './attendanceService.js';

const ID_RE = /^[0-9a-fA-F]{24}$/;
const ACTIVE = ['onboarding', 'active', 'exiting'];
const str = (v) => typeof v === 'string' ? v.trim() : '';
const sameId = (a, b) => Boolean(a) && Boolean(b) && String(a) === String(b);

function requireEmployee(viewer) {
  if (!viewer?.employee || !hasAnyRole(viewer, ['employee'])) throw new ForbiddenError('An employee account is required.');
}

async function employeeFor(viewer) {
  requireEmployee(viewer);
  const e = await Employee.findById(viewer.employee).populate('schedule').lean();
  if (!e) throw new NotFoundError('Employee record not found.');
  return e;
}

async function assertMonthOpen(date, session) {
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  if (await AttendanceMonth.exists({ year, month, status: 'locked' }).session(session ?? null)) {
    throw new ValidationError('This attendance month is locked. Corrections are no longer allowed.');
  }
}

function timestampFor(date, time) {
  if (!time) return null;
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new ValidationError('Enter a valid time in HH:MM format.');
  return kampalaDateTime(date, time);
}

export async function requestCorrection(viewer, input, { now = new Date() } = {}) {
  const employee = await employeeFor(viewer);
  const workDate = str(input.workDate);
  const reason = str(input.reason);
  if (!isDateKey(workDate) || workDate >= todayKey(now)) throw new ValidationError('Choose a past working date.');
  if (!reason || reason.length > 500) throw new ValidationError('A reason is required (maximum 500 characters).', { reason: 'Required, up to 500 characters.' });
  const existing = await Attendance.findOne({ employee: employee._id, workDate }).lean();
  const [schedule, holidays] = await Promise.all([scheduleFor(employee), holidaysBetween(workDate, workDate)]);
  if (dayKind(workDate, schedule, holidays) !== 'working') throw new ValidationError('Corrections can only be requested for scheduled working days.');
  await assertMonthOpen(workDate);

  const requestedCheckIn = timestampFor(workDate, str(input.checkInTime));
  const requestedCheckOut = timestampFor(workDate, str(input.checkOutTime));
  if (!requestedCheckIn && !requestedCheckOut) throw new ValidationError('Enter a corrected check-in time, check-out time, or both.');
  const effectiveIn = requestedCheckIn ?? existing?.checkInAt;
  if (requestedCheckOut && (!effectiveIn || requestedCheckOut <= effectiveIn)) {
    throw new ValidationError('Check-out must be after check-in. Enter both times if there is no existing check-in.');
  }

  try {
    return await mongoose.connection.transaction(async (session) => {
      const correction = await AttendanceCorrection.create([{
        employee: employee._id,
        attendance: existing?._id ?? null,
        workDate,
        requestedCheckIn,
        requestedCheckOut,
        reason,
      }], { session }).then(([r]) => r);
      await log({
        actor: viewer,
        action: 'attendance.correction.request',
        entity: 'AttendanceCorrection',
        entityId: correction._id,
        after: { workDate, requestedCheckIn, requestedCheckOut },
        reason,
        session,
      });
      return correction.toObject();
    });
  } catch (err) {
    if (err?.code === 11000) throw new ValidationError('You already have a pending correction for this date.');
    throw err;
  }
}

export async function pendingCorrectionsFor(viewer) {
  if (!hasAnyRole(viewer, ['manager']) || !viewer.employee) throw new ForbiddenError();
  const team = await Employee.find({ manager: viewer.employee }).distinct('_id');
  const rows = await AttendanceCorrection.find({ employee: { $in: team }, status: 'pending' })
    .sort({ workDate: 1, createdAt: 1 })
    .populate('employee', 'firstName lastName employeeNo manager schedule')
    .lean();
  return rows;
}

export async function correctionsForEmployee(viewer) {
  const employee = await employeeFor(viewer);
  return AttendanceCorrection.find({ employee: employee._id }).sort({ workDate: -1, createdAt: -1 }).lean();
}

export async function reviewCorrection(viewer, correctionId, { decision, reason = '' } = {}) {
  if (!hasAnyRole(viewer, ['manager']) || !viewer.employee) throw new ForbiddenError();
  if (!ID_RE.test(String(correctionId))) throw new NotFoundError('Correction request not found.');
  if (!['approve', 'reject'].includes(decision)) throw new ValidationError('Choose approve or reject.');
  const correction = await AttendanceCorrection.findById(correctionId).populate('employee', 'firstName lastName employeeNo manager schedule').lean();
  if (!correction) throw new NotFoundError('Correction request not found.');
  if (!sameId(correction.employee.manager, viewer.employee)) throw new ForbiddenError('Only this employee’s line manager can review the correction.');
  if (sameId(correction.employee._id, viewer.employee)) throw new ForbiddenError('You cannot approve your own correction.');
  const cleanReason = str(reason);
  if (decision === 'reject' && !cleanReason) throw new ValidationError('A reason is required to reject a correction.');

  return mongoose.connection.transaction(async (session) => {
    await assertMonthOpen(correction.workDate, session);
    const nextStatus = decision === 'approve' ? 'approved' : 'rejected';
    const claimed = await AttendanceCorrection.findOneAndUpdate(
      { _id: correction._id, status: 'pending' },
      { $set: { status: nextStatus, reviewedBy: viewer._id, reviewedAt: new Date(), reviewReason: cleanReason } },
      { new: true, session },
    );
    if (!claimed) throw new ValidationError('This correction was already reviewed.');

    if (decision === 'approve') {
      const current = await Attendance.findOne({ employee: correction.employee._id, workDate: correction.workDate }).session(session).lean();
      const schedule = await scheduleFor(correction.employee);
      const checkInAt = correction.requestedCheckIn ?? current?.checkInAt ?? null;
      const checkOutAt = correction.requestedCheckOut ?? current?.checkOutAt ?? null;
      if (checkOutAt && (!checkInAt || checkOutAt <= checkInAt)) throw new ValidationError('The corrected check-out must be after check-in.');
      const lateMinutes = checkInAt ? lateMinutesFor(checkInAt, correction.workDate, schedule) : 0;
      await Attendance.updateOne(
        { employee: correction.employee._id, workDate: correction.workDate },
        { $set: { checkInAt, checkOutAt, status: lateMinutes > 0 ? 'late' : 'present', lateMinutes, source: 'correction' } },
        { upsert: true, session, runValidators: true },
      );
    }
    await log({
      actor: viewer,
      action: `attendance.correction.${decision}`,
      entity: 'AttendanceCorrection',
      entityId: correction._id,
      before: { status: 'pending' },
      after: { status: nextStatus },
      reason: cleanReason,
      session,
    });
    return { status: nextStatus, employeeName: `${correction.employee.firstName} ${correction.employee.lastName}` };
  });
}

export async function markAbsences(date, { viewer, now = new Date() } = {}) {
  if (viewer && !hasAnyRole(viewer, ['admin'])) throw new ForbiddenError();
  const workDate = str(date) || todayKey(now);
  if (!isDateKey(workDate) || workDate > todayKey(now)) throw new ValidationError('Choose today or a past date.');
  await assertMonthOpen(workDate);
  const employees = await Employee.find({ status: { $in: ACTIVE }, $or: [{ hireDate: { $exists: false } }, { hireDate: { $lte: new Date(`${workDate}T23:59:59.999+03:00`) } }] }).lean();
  const holidays = await holidaysBetween(workDate, workDate);
  const approved = await LeaveRequest.find({
    status: 'approved',
    startDate: { $lte: workDate },
    endDate: { $gte: workDate },
    employee: { $in: employees.map((e) => e._id) },
  }).select('employee').lean();
  const onLeave = new Map(approved.map((r) => [String(r.employee), r._id]));
  let created = 0;
  let existing = 0;
  for (const employee of employees) {
    const schedule = await scheduleFor(employee);
    const kind = dayKind(workDate, schedule, holidays);
    const leaveRequest = onLeave.get(String(employee._id)) ?? null;
    const status = kind === 'holiday' ? 'holiday' : kind === 'day_off' ? 'day_off' : leaveRequest ? 'on_leave' : 'absent';
    const result = await Attendance.updateOne(
      { employee: employee._id, workDate },
      { $setOnInsert: { status, source: 'system', leaveRequest } },
      { upsert: true, runValidators: true },
    );
    if (result.upsertedCount) created += 1;
    else existing += 1;
  }
  if (viewer) await log({
    actor: viewer,
    action: 'attendance.absences.mark',
    entity: 'Attendance',
    after: { workDate, created, existing },
  });
  return { workDate, created, existing, employees: employees.length };
}

export const attendanceWorkflowService = { requestCorrection, correctionsForEmployee, pendingCorrectionsFor, reviewCorrection, markAbsences };
