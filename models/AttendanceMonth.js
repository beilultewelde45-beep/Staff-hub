import mongoose from 'mongoose';

const summaryRow = new mongoose.Schema({
  employee: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true },
  workingDays: { type: Number, default: 0, min: 0 },
  present: { type: Number, default: 0, min: 0 },
  late: { type: Number, default: 0, min: 0 },
  absent: { type: Number, default: 0, min: 0 },
  onLeave: { type: Number, default: 0, min: 0 },
  unpaidLeave: { type: Number, default: 0, min: 0 },
}, { _id: false });

const attendanceMonthSchema = new mongoose.Schema({
  year: { type: Number, required: true, min: 2000, max: 2100 },
  month: { type: Number, required: true, min: 1, max: 12 },
  status: { type: String, enum: ['open', 'locked'], default: 'open' },
  lockedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  lockedAt: { type: Date, default: null },
  summary: { type: [summaryRow], default: [] },
}, { timestamps: true });

attendanceMonthSchema.index({ year: 1, month: 1 }, { unique: true });

export const AttendanceMonth = mongoose.models.AttendanceMonth
  || mongoose.model('AttendanceMonth', attendanceMonthSchema);
