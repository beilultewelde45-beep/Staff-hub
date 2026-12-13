import mongoose from 'mongoose';
import { protectFromDeletion } from '../utils/retentionGuard.js';

const wholeShillings = { validator: Number.isInteger, message: 'Amount must be a whole number of UGX' };

// RESTRICTED data (BR-A4, BR-A5). Never load this model directly from a route:
// only compensationService (E-03) may read it, after checking the viewer's role.
const compensationSchema = new mongoose.Schema(
  {
    employee: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true, unique: true },
    basicSalary: { type: Number, required: [true, 'Basic salary is required'], min: [0, 'Salary cannot be negative'], validate: wholeShillings },
    allowances: [
      {
        _id: false,
        name: { type: String, required: true, trim: true },
        amount: { type: Number, required: true, min: 0, validate: wholeShillings },
      },
    ],
    bankName: { type: String, trim: true, default: '' },
    bankAccountNo: { type: String, trim: true, default: '' },
    nationalId: { type: String, trim: true, default: '' }, // NIN
    tin: { type: String, trim: true, default: '' },
    nssfNo: { type: String, trim: true, default: '' },
    effectiveFrom: { type: Date, default: Date.now },
  },
  { timestamps: true },
);

protectFromDeletion(compensationSchema, 'Compensation');

export const Compensation = mongoose.models.Compensation || mongoose.model('Compensation', compensationSchema);
