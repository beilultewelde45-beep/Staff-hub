import mongoose from 'mongoose';
import { PayrollRun } from './PayrollRun.js';
import { protectFromDeletion } from '../utils/retentionGuard.js';

const allowanceSchema = new mongoose.Schema({ name: String, amount: { type: Number, min: 0 } }, { _id: false });
const payslipSchema = new mongoose.Schema({
  run: { type: mongoose.Schema.Types.ObjectId, ref: 'PayrollRun', required: true },
  employee: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true },
  basic: { type: Number, required: true, min: 0 },
  allowances: { type: [allowanceSchema], default: [] },
  gross: { type: Number, required: true, min: 0 },
  workingDays: { type: Number, default: 0 }, present: { type: Number, default: 0 }, late: { type: Number, default: 0 },
  absent: { type: Number, default: 0 }, onLeave: { type: Number, default: 0 }, unpaidDays: { type: Number, default: 0 },
  absenceDeduction: { type: Number, default: 0, min: 0 },
  paye: { type: Number, default: 0, min: 0 },
  nssfEmployee: { type: Number, default: 0, min: 0 }, nssfEmployer: { type: Number, default: 0, min: 0 },
  loanDeduction: { type: Number, default: 0, min: 0 },
  adjustments: { type: Number, default: 0 },
  net: { type: Number, required: true },
  published: { type: Boolean, default: false },
}, { timestamps: true });

payslipSchema.index({ run: 1, employee: 1 }, { unique: true });
async function blockLockedEdit(next) {
  try {
    const runIds = this instanceof mongoose.Query
      ? await this.model.find(this.getFilter()).distinct('run')
      : [this.run].filter(Boolean);
    if (runIds.length && await PayrollRun.exists({ _id: { $in: runIds }, status: 'locked' })) return next(new Error('A locked payslip cannot be changed.'));
    next();
  } catch (err) { next(err); }
}
payslipSchema.pre('save', blockLockedEdit);
protectFromDeletion(payslipSchema, 'Payslip');
for (const op of ['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne', 'findOneAndReplace']) {
  payslipSchema.pre(op, { document: true, query: true }, blockLockedEdit);
}

export const Payslip = mongoose.models.Payslip || mongoose.model('Payslip', payslipSchema);
