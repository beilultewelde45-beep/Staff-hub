// Working days (BR-L4, BR-L9): a day counts when it is on the employee's schedule and is not a public holiday.
import { Holiday } from '../models/Holiday.js';
import { WorkSchedule } from '../models/WorkSchedule.js';
import { dayjs, isDateKey, DATE_KEY } from '../utils/time.js';
import { ValidationError } from '../utils/errors.js';
import { getSettings } from './settingsService.js';

/** Used when an employee has no schedule assigned. */
export const DEFAULT_SCHEDULE = Object.freeze({ name: 'Standard', workDays: [1, 2, 3, 4, 5], startTime: '08:00', endTime: '17:00', graceMinutes: 15 });

/** ISO weekday for a date key: 1 = Monday … 7 = Sunday. */
export function isoWeekday(key) {
  const d = dayjs(key, DATE_KEY).day(); // 0 = Sunday
  return d === 0 ? 7 : d;
}

/** Every date key from start to end, inclusive. */
export function eachDay(start, end) {
  const out = [];
  let d = dayjs(start, DATE_KEY);
  const last = dayjs(end, DATE_KEY);
  while (!d.isAfter(last, 'day')) {
    out.push(d.format(DATE_KEY));
    d = d.add(1, 'day');
  }
  return out;
}

/** Holidays between two keys (inclusive) as a Map date -> name. */
export async function holidaysBetween(start, end) {
  const rows = await Holiday.find({ date: { $gte: start, $lte: end } }).lean();
  return new Map(rows.map((h) => [h.date, h.name]));
}

/** The employee's schedule (or the default one). Accepts an Employee doc/plain object. */
export async function scheduleFor(employee) {
  if (employee?.schedule && typeof employee.schedule === 'object' && employee.schedule.workDays) return employee.schedule;
  if (employee?.schedule) {
    const s = await WorkSchedule.findById(employee.schedule).lean();
    if (s) return s;
  }
  const settings = await getSettings();
  return { ...DEFAULT_SCHEDULE, graceMinutes: settings.graceMinutesDefault ?? DEFAULT_SCHEDULE.graceMinutes };
}

/**
 * What kind of day a date is for a schedule: 'working', 'day_off' or 'holiday'.
 * `holidays` is a Map/Set of date keys (from holidaysBetween).
 */
export function dayKind(key, schedule, holidays) {
  if (holidays?.has(key)) return 'holiday';
  return (schedule?.workDays ?? DEFAULT_SCHEDULE.workDays).includes(isoWeekday(key)) ? 'working' : 'day_off';
}

export async function isWorkingDay(key, schedule) {
  const holidays = await holidaysBetween(key, key);
  return dayKind(key, schedule, holidays) === 'working';
}

/** Number of working days from start to end (inclusive), skipping days off and holidays (BR-L9). */
export async function countWorkingDays(start, end, schedule = DEFAULT_SCHEDULE) {
  if (!isDateKey(start) || !isDateKey(end)) throw new ValidationError('Dates must look like 2026-12-01.');
  if (end < start) throw new ValidationError('The end date must be on or after the start date.');
  const holidays = await holidaysBetween(start, end);
  return eachDay(start, end).filter((key) => dayKind(key, schedule, holidays) === 'working').length;
}

export const workdayService = { DEFAULT_SCHEDULE, isoWeekday, eachDay, holidaysBetween, scheduleFor, dayKind, isWorkingDay, countWorkingDays };
