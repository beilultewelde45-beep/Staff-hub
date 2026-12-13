import mongoose from 'mongoose';

const requisitionSchema = new mongoose.Schema({
  requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true },
  department: { type: mongoose.Schema.Types.ObjectId, ref: 'Department', required: true },
  jobTitle: { type: String, required: true, trim: true, maxlength: 120 },
  headcount: { type: Number, required: true, min: 1, max: 100 },
  justification: { type: String, required: true, trim: true, maxlength: 1000 },
  budgetSalaryMin: { type: Number, min: 0, default: null },
  budgetSalaryMax: { type: Number, min: 0, default: null },
  status: { type: String, enum: ['submitted', 'approved', 'rejected'], default: 'submitted' },
  decision: { by: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }, at: Date, reason: { type: String, trim: true, default: '' } },
}, { timestamps: true });

requisitionSchema.index({ status: 1, createdAt: -1 });
export const Requisition = mongoose.models.Requisition || mongoose.model('Requisition', requisitionSchema);
