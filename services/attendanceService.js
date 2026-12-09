// Attendance (E3): check in / check out, my month, team day.
// BR-L1 one record per day · BR-L2 check out only after check in · BR-L3 late after start + grace · BR-L4 working days only.
import { Attendance } from '../models/Attendance.js';
import { Employee } from '../models/Employee.js';
import { hasAnyRole } from '../config/roles.js';
import { ForbiddenError, ValidationError } from '../utils/errors.js';
import { todayKey, kampalaDateTime, nowKampala, dayjs, DATE_KEY, fmtTime } from '../utils/time.js';
import { scheduleFor, holidaysBetween, dayKind, eachDay, isoWeekday } from './workdayService.js';

const ACTIVE = ['onboarding', 'active', 'exiting'];
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export const STATUS_LABELS = Object.freeze({
  present: 'Present',
  late: 'Late',
  absent: 'Absent',
  on_leave: 'On leave',
  holiday: 'Holiday',
  day_off: 'Day off',
  not_in: 'Not checked in',
  upcoming: '',
  before_hire: '',
});

export const STATUS_BADGES = Object.freeze({
  present: 'b-ok',
  late: 'b-warn',
  absent: 'b-bad',
  on_leave: 'b-info',
  holiday: 'b-brand',
  day_off: '',
  not_in: '',
});

async function ownEmployee(viewer) {
  if (!viewer?.employee) throw new ForbiddenError('Your account is not linked to an employee record.');
  const employee = await Employee.findById(viewer.employee).populate('schedule').lean();
  if (!employee) throw new ForbiddenError('Your account is not linked to an employee record.');
  return employee;
}

/** Minutes late: 0 up to start + grace, then whole minutes after that (BR-L3). */
export function lateMinutesFor(checkInAt, workDate, schedule) {
  const limit = kampalaDateTime(workDate, schedule.startTime).getTime() + (schedule.graceMinutes ?? 0) * 60_000;
  return Math.max(0, Math.floor((checkInAt.getTime() - limit) / 60_000));
}

/** Today's situation for the dashboard widget. */
export async function today(viewer, { now = new Date() } = {}) {
  const employee = await ownEmployee(viewer);
  const key = todayKey(now);
  const schedule = await scheduleFor(employee);
  const holidays = await holidaysBetween(key, key);
  const kind = dayKind(key, schedule, holidays);
  const record = await Attendance.findOne({ employee: employee._id, workDate: key }).lean();
  return {
    key,
    kind,
    holidayName: holidays.get(key) ?? '',
    schedule,
    record,
    canCheckIn: kind === 'working' && !record,
    canCheckOut: Boolean(record?.checkInAt && !record.checkOutAt),
  };
}

export async function checkIn(viewer, { now = new Date() } = {}) {
  const employee = await ownEmployee(viewer);
  if (!ACTIVE.includes(employee.status)) throw new ForbiddenError('Only current employees can check in.');
  const key = todayKey(now);
  const schedule = await scheduleFor(employee);
  const holidays = await holidaysBetween(key, key);
  const kind = dayKind(key, schedule, holidays);
  if (kind === 'holiday') throw new ValidationError(`Today is a public holiday (${holidays.get(key)}). There is no check-in.`);
  if (kind === 'day_off') throw new ValidationError('Today is not one of your scheduled working days. There is no check-in.');

  const existing = await Attendance.findOne({ employee: employee._id, workDate: key }).lean();
  if (existing?.status === 'on_leave') throw new ValidationError('You are on approved leave today.');
  if (existing?.checkInAt) throw new ValidationError(`You already checked in today at ${fmtTime(existing.checkInAt)}.`);
  if (existing) throw new ValidationError(`Today is already recorded as ${STATUS_LABELS[existing.status].toLowerCase()}. Ask your manager for a correction.`);

  const lateMinutes = lateMinutesFor(now, key, schedule);
  try {
    return await Attendance.create({
      employee: employee._id,
      workDate: key,
      checkInAt: now,
      status: lateMinutes > 0 ? 'late' : 'present',
      lateMinutes,
      source: 'self',
    });
  } catch (err) {
    // Two clicks at the same moment: the unique index lets only one through (BR-L1).
    if (err?.code === 11000) throw new ValidationError('You already checked in today.');
    throw err;
  }
}

export async function checkOut(viewer, { now = new Date() } = {}) {
  const employee = await ownEmployee(viewer);
  const key = todayKey(now);
  const record = await Attendance.findOne({ employee: employee._id, workDate: key }).lean();
  if (!record?.checkInAt) throw new ValidationError('You have not checked in today, so you cannot check out.');
  if (record.checkOutAt) throw new ValidationError(`You already checked out today at ${fmtTime(record.checkOutAt)}.`);
  if (now <= record.checkInAt) throw new ValidationError('Check-out must be after check-in.');

  // Only succeeds if still not checked out (protects against double clicks).
  const updated = await Attendance.findOneAndUpdate(
    { _id: record._id, checkOutAt: null },
    { $set: { checkOutAt: now } },
    { new: true },
  ).lean();
  if (!updated) throw new ValidationError('You already checked out today.');
  return updated;
}

/** Status shown for a day: the record's status, or what the day is when there is no record. */
function displayStatus({ key, kind, record, todayKey: tk, hireKey }) {
  if (record) return record.status;
  if (hireKey && key < hireKey) return 'before_hire';
  if (kind !== 'working') return kind; // holiday / day_off
  if (key > tk) return 'upcoming';
  if (key === tk) return 'not_in';
  return 'absent'; // BR-L5: a past working day without a record
}

function hoursBetween(a, b) {
  if (!a || !b) return '';
  const mins = Math.round((new Date(b) - new Date(a)) / 60_000);
  return `${Math.floor(mins / 60)}h ${String(mins % 60).padStart(2, '0')}m`;
}

/** One month of the signed-in employee's attendance, day by day, with totals. */
export async function myMonth(viewer, { month, now = new Date() } = {}) {
  const employee = await ownEmployee(viewer);
  return monthFor(employee, { month, now });
}

export async function monthFor(employee, { month, now = new Date() } = {}) {
  const tk = todayKey(now);
  const ym = MONTH_RE.test(month ?? '') ? month : tk.slice(0, 7);
  const first = `${ym}-01`;
  const last = dayjs(first, DATE_KEY).endOf('month').format(DATE_KEY);
  const schedule = await scheduleFor(employee);
  const [holidays, records] = await Promise.all([
    holidaysBetween(first, last),
    Attendance.find({ employee: employee._id, workDate: { $gte: first, $lte: last } }).lean(),
  ]);
  const byDate = new Map(records.map((r) => [r.workDate, r]));
  const hireKey = employee.hireDate ? todayKey(employee.hireDate) : '';

  const days = eachDay(first, last).map((key) => {
    const record = byDate.get(key) ?? null;
    const kind = dayKind(key, schedule, holidays);
    const status = displayStatus({ key, kind, record, todayKey: tk, hireKey });
    return {
      key,
      label: dayjs(key, DATE_KEY).format('ddd DD MMM'),
      weekend: isoWeekday(key) >= 6,
      isToday: key === tk,
      status,
      holidayName: holidays.get(key) ?? '',
      checkInAt: record?.checkInAt ?? null,
      checkOutAt: record?.checkOutAt ?? null,
      lateMinutes: record?.lateMinutes ?? 0,
      worked: hoursBetween(record?.checkInAt, record?.checkOutAt),
    };
  });

  const totals = { present: 0, late: 0, absent: 0, on_leave: 0, workingDays: 0, lateMinutes: 0 };
  for (const d of days) {
    if (d.status in totals) totals[d.status] += 1;
    if (['present', 'late', 'absent', 'on_leave'].includes(d.status)) totals.workingDays += 1;
    totals.lateMinutes += d.lateMinutes;
  }

  const m = dayjs(first, DATE_KEY);
  return {
    month: ym,
    monthLabel: m.format('MMMM YYYY'),
    prevMonth: m.subtract(1, 'month').format('YYYY-MM'),
    nextMonth: ym < tk.slice(0, 7) ? m.add(1, 'month').format('YYYY-MM') : null,
    days,
    totals,
    schedule,
  };
}

/** One day for a manager's team (or the whole organisation for HR). */
export async function teamDay(viewer, { date, now = new Date() } = {}) {
  const isHr = hasAnyRole(viewer, ['hr']);
  if (!isHr && !hasAnyRole(viewer, ['manager'])) throw new ForbiddenError();
  if (!isHr && !viewer.employee) throw new ForbiddenError('Your account is not linked to an employee record.');

  const tk = todayKey(now);
  const key = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) && dayjs(date, DATE_KEY, true).isValid() ? date : tk;
  const filter = { status: { $in: ACTIVE } };
  if (!isHr) filter.manager = viewer.employee;
  const people = await Employee.find(filter)
    .select('firstName lastName employeeNo jobTitle department schedule hireDate')
    .populate('department', 'name')
    .populate('schedule')
    .sort({ firstName: 1, lastName: 1 })
    .lean();
  const [holidays, records] = await Promise.all([
    holidaysBetween(key, key),
    Attendance.find({ workDate: key, employee: { $in: people.map((p) => p._id) } }).lean(),
  ]);
  const byEmployee = new Map(records.map((r) => [String(r.employee), r]));

  const rows = [];
  for (const p of people) {
    const record = byEmployee.get(String(p._id)) ?? null;
    const schedule = await scheduleFor(p);
    const kind = dayKind(key, schedule, holidays);
    rows.push({
      _id: p._id,
      name: `${p.firstName} ${p.lastName}`,
      employeeNo: p.employeeNo,
      jobTitle: p.jobTitle,
      department: p.department?.name ?? '',
      status: displayStatus({ key, kind, record, todayKey: tk, hireKey: p.hireDate ? todayKey(p.hireDate) : '' }),
      checkInAt: record?.checkInAt ?? null,
      checkOutAt: record?.checkOutAt ?? null,
      lateMinutes: record?.lateMinutes ?? 0,
      worked: hoursBetween(record?.checkInAt, record?.checkOutAt),
    });
  }

  const counts = {};
  for (const r of rows) counts[r.status] = (counts[r.status] ?? 0) + 1;
  const d = dayjs(key, DATE_KEY);
  return {
    scope: isHr ? 'organisation' : 'team',
    date: key,
    dateLabel: d.format('dddd DD MMMM YYYY'),
    prevDate: d.subtract(1, 'day').format(DATE_KEY),
    nextDate: key < tk ? d.add(1, 'day').format(DATE_KEY) : null,
    holidayName: holidays.get(key) ?? '',
    rows,
    counts,
  };
}

export { nowKampala };
export const attendanceService = { today, checkIn, checkOut, myMonth, monthFor, teamDay, lateMinutesFor, STATUS_LABELS, STATUS_BADGES };
