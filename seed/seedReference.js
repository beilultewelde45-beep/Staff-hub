// Reference data every installation needs (holidays, …). Safe to run repeatedly.
import { Holiday, UGANDA_HOLIDAYS_2026 } from '../models/Holiday.js';

export async function seedHolidays() {
  let created = 0;
  for (const h of UGANDA_HOLIDAYS_2026) {
    const res = await Holiday.updateOne({ date: h.date }, { $setOnInsert: h }, { upsert: true });
    created += res.upsertedCount;
  }
  return { created, total: UGANDA_HOLIDAYS_2026.length };
}

export async function seedReference() {
  const holidays = await seedHolidays();
  return { holidays };
}
