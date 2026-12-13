import mongoose from 'mongoose';

const loanSchema = new mongoose.Schema({
  employee: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true },
  principal: { type: Number, required: true, min: 1, validate: Number.isInteger },
  monthlyInstalment: { type: Number, required: true, min: 1, validate: Number.isInteger },
  balance: { type: Number, required: true, min: 0, validate: Number.isInteger },
  status: { type: String, enum: ['active', 'settled'], default: 'active' },
  reason: { type: String, trim: true, default: '' },
}, { timestamps: true });

loanSchema.index({ employee: 1, status: 1 });
export const Loan = mongoose.models.Loan || mongoose.model('Loan', loanSchema);
