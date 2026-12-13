import mongoose from 'mongoose';
import { protectFromDeletion } from '../utils/retentionGuard.js';

export const LEAVE_STATUSES = ['pending_manager', 'pending_hr', 'approved', 'rejected', 'cancelled'];
export const OPEN_LEAVE_STATUSES = ['pending_manager', 'pending_hr', 'approved']; // count for overlap checks (BR-L7)

const decisionSchema = new mongoose.Schema(
  {
    by: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    at: Date,
    decision: { type: String, enum: ['approved', 'rejected'] },
    reason: { type: String, trim: true, default: '' },
  },
  { _id: false },
);

const leaveRequestSchema = new mongoose.Schema(
  {
    employee: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true },
    leaveType: { type: mongoose.Schema.Types.ObjectId, ref: 'LeaveType', required: true },
    startDate: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ }, // Kampala dates, inclusive
    endDate: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
    workingDays: { type: Number, required: true, min: 1 }, // computed on the server (BR-L9)
    reason: { type: String, trim: true, default: '' },
    status: { type: String, enum: LEAVE_STATUSES, required: true },
    needsHr: { type: Boolean, default: false },
    managerDecision: { type: decisionSchema, default: null },
    hrDecision: { type: decisionSchema, default: null },
    cancelledAt: { type: Date, default: null },
  },
  { timestamps: true },
);

leaveRequestSchema.index({ employee: 1, status: 1, startDate: 1 });
protectFromDeletion(leaveRequestSchema, 'Leave request');

export const LeaveRequest = mongoose.models.LeaveRequest || mongoose.model('LeaveRequest', leaveRequestSchema);
