import mongoose from 'mongoose';

export const CORRECTION_STATUSES = ['pending', 'approved', 'rejected'];

const attendanceCorrectionSchema = new mongoose.Schema({
  employee: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true },
  attendance: { type: mongoose.Schema.Types.ObjectId, ref: 'Attendance', default: null },
  workDate: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
  requestedCheckIn: { type: Date, default: null },
  requestedCheckOut: { type: Date, default: null },
  reason: { type: String, required: true, trim: true, maxlength: 500 },
  status: { type: String, enum: CORRECTION_STATUSES, default: 'pending' },
  reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  reviewedAt: { type: Date, default: null },
  reviewReason: { type: String, trim: true, default: '' },
}, { timestamps: true });

attendanceCorrectionSchema.index(
  { employee: 1, workDate: 1 },
  { unique: true, partialFilterExpression: { status: 'pending' }, name: 'one_pending_correction_per_employee_day' },
);
attendanceCorrectionSchema.index({ status: 1, createdAt: 1 });

export const AttendanceCorrection = mongoose.models.AttendanceCorrection
  || mongoose.model('AttendanceCorrection', attendanceCorrectionSchema);
