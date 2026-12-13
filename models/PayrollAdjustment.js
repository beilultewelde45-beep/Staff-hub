import mongoose from 'mongoose';

const payrollAdjustmentSchema = new mongoose.Schema({
  employee: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true },
  targetRun: { type: mongoose.Schema.Types.ObjectId, ref: 'PayrollRun', required: true },
  amount: { type: Number, required: true, validate: Number.isInteger },
  reason: { type: String, required: true, trim: true, maxlength: 500 },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  appliedInRun: { type: mongoose.Schema.Types.ObjectId, ref: 'PayrollRun', default: null },
}, { timestamps: true });

payrollAdjustmentSchema.index({ targetRun: 1, approvedBy: 1, appliedInRun: 1 });
export const PayrollAdjustment = mongoose.models.PayrollAdjustment || mongoose.model('PayrollAdjustment', payrollAdjustmentSchema);
