import mongoose from 'mongoose';
import { protectFromDeletion } from '../utils/retentionGuard.js';

export const ATTENDANCE_STATUSES = ['present', 'late', 'absent', 'on_leave', 'holiday', 'day_off'];
export const ATTENDANCE_SOURCES = ['self', 'correction', 'system'];

const attendanceSchema = new mongoose.Schema(
  {
    employee: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true },
    workDate: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ }, // Kampala calendar day
    checkInAt: { type: Date, default: null },
    checkOutAt: { type: Date, default: null },
    status: { type: String, enum: ATTENDANCE_STATUSES, required: true },
    lateMinutes: { type: Number, default: 0, min: 0 },
    source: { type: String, enum: ATTENDANCE_SOURCES, default: 'self' },
    leaveRequest: { type: mongoose.Schema.Types.ObjectId, ref: 'LeaveRequest', default: null },
  },
  { timestamps: true },
);

// BR-L1: one record per employee per working day, guaranteed by the database.
attendanceSchema.index({ employee: 1, workDate: 1 }, { unique: true });
attendanceSchema.index({ workDate: 1 });
protectFromDeletion(attendanceSchema, 'Attendance');

export const Attendance = mongoose.models.Attendance || mongoose.model('Attendance', attendanceSchema);
