import mongoose from 'mongoose';
import { protectFromDeletion } from '../utils/retentionGuard.js';

const totalsSchema = new mongoose.Schema({
  gross: { type: Number, default: 0 }, paye: { type: Number, default: 0 },
  nssfEmployee: { type: Number, default: 0 }, nssfEmployer: { type: Number, default: 0 },
  absenceDeduction: { type: Number, default: 0 }, loanDeduction: { type: Number, default: 0 },
  adjustments: { type: Number, default: 0 }, deductions: { type: Number, default: 0 }, net: { type: Number, default: 0 },
}, { _id: false });

const payrollRunSchema = new mongoose.Schema({
  year: { type: Number, required: true, min: 2000, max: 2100 },
  month: { type: Number, required: true, min: 1, max: 12 },
  type: { type: String, enum: ['regular', 'adjustment'], default: 'regular' },
  status: { type: String, enum: ['draft', 'submitted', 'rejected', 'approved', 'locked'], default: 'draft' },
  preparedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  lockedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  lockedAt: { type: Date, default: null },
  attendanceMonth: { type: mongoose.Schema.Types.ObjectId, ref: 'AttendanceMonth', required: true },
  totals: { type: totalsSchema, default: () => ({}) },
  rejectionReason: { type: String, trim: true, default: '' },
}, { timestamps: true });

payrollRunSchema.index({ year:  1, month: 1, type: 1 }, { unique: true });
protectFromDeletion(payrollRunSchema, 'Payroll run');

async function rejectLockedRunMutation(next) {
  try {
    if (this instanceof mongoose.Query) {
      const matched = await this.model.find(this.getFilter()).select('status').lean();
      if (matched.some((r) => r.status === 'locked')) return next(new Error('A locked payroll run cannot be changed.'));
      return next();
    }
    if (!this.isNew) {
      const prior = await mongoose.model('PayrollRun').findById(this._id).select('status').lean();
      if (prior?.status === 'locked') return next(new Error('A locked payroll run cannot be changed.'));
    }
    next();
  } catch (err) { next(err); }
}
payrollRunSchema.pre('save', rejectLockedRunMutation);
for (const op of ['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne', 'findOneAndReplace']) payrollRunSchema.pre(op, rejectLockedRunMutation);

export const PayrollRun = mongoose.models.PayrollRun || mongoose.model('PayrollRun', payrollRunSchema);
