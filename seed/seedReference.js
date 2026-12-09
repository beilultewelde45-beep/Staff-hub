// Reference data every installation needs (holidays, leave types, …). Safe to run repeatedly.
import { Holiday, UGANDA_HOLIDAYS_2026 } from '../models/Holiday.js';
import { LeaveType, DEFAULT_LEAVE_TYPES } from '../models/LeaveType.js';

async function upsertAll(Model, key, rows) {
  let created = 0;
  for (const row of rows) {
    const res = await Model.updateOne({ [key]: row[key] }, { $setOnInsert: row }, { upsert: true });
    created += res.upsertedCount;
  }
  return { created, total: rows.length };
}

export const seedHolidays = () => upsertAll(Holiday, 'date', UGANDA_HOLIDAYS_2026);
export const seedLeaveTypes = () => upsertAll(LeaveType, 'code', DEFAULT_LEAVE_TYPES);

export async function seedReference() {
  const holidays = await seedHolidays();
  const leaveTypes = await seedLeaveTypes();
  return { holidays, leaveTypes };
}
