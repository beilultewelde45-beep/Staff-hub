import mongoose from 'mongoose';

// Public holidays: no check-in, not counted as leave days (BR-L4, BR-L9).
const holidaySchema = new mongoose.Schema(
  {
    date: { type: String, required: true, unique: true, match: [/^\d{4}-\d{2}-\d{2}$/, 'Date must look like 2026-12-25'] },
    name: { type: String, required: [true, 'Holiday name is required'], trim: true },
  },
  { timestamps: true },
);

export const Holiday = mongoose.models.Holiday || mongoose.model('Holiday', holidaySchema);

// Uganda public holidays 2026. Eid dates follow the moon sighting: confirm when announced.
export const UGANDA_HOLIDAYS_2026 = [
  { date: '2026-01-01', name: "New Year's Day" },
  { date: '2026-01-26', name: 'Liberation Day' },
  { date: '2026-02-16', name: 'Archbishop Janani Luwum Day' },
  { date: '2026-03-08', name: "International Women's Day" },
  { date: '2026-03-20', name: 'Eid al-Fitr' },
  { date: '2026-04-03', name: 'Good Friday' },
  { date: '2026-04-06', name: 'Easter Monday' },
  { date: '2026-05-01', name: 'Labour Day' },
  { date: '2026-05-27', name: 'Eid al-Adha' },
  { date: '2026-06-03', name: "Martyrs' Day" },
  { date: '2026-06-09', name: "National Heroes' Day" },
  { date: '2026-10-09', name: 'Independence Day' },
  { date: '2026-12-25', name: 'Christmas Day' },
  { date: '2026-12-26', name: 'Boxing Day' },
];
