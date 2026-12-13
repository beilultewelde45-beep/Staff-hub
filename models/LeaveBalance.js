import mongoose from 'mongoose';
import { protectFromDeletion } from '../utils/retentionGuard.js';

// Available = allocated − used − pending (BR-L8).
const leaveBalanceSchema = new mongoose.Schema(
  {
    employee: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true },
    leaveType: { type: mongoose.Schema.Types.ObjectId, ref: 'LeaveType', required: true },
    year: { type: Number, required: true },
    allocated: { type: Number, required: true, min: 0 },
    used: { type: Number, default: 0, min: 0 },
    pending: { type: Number, default: 0, min: 0 },
  },
  { timestamps: true },
);

leaveBalanceSchema.index({ employee: 1, leaveType: 1, year: 1 }, { unique: true });
protectFromDeletion(leaveBalanceSchema, 'Leave balance');

leaveBalanceSchema.virtual('available').get(function available() {
  return this.allocated - this.used - this.pending;
});

export const LeaveBalance = mongoose.models.LeaveBalance || mongoose.model('LeaveBalance', leaveBalanceSchema);
