import mongoose from 'mongoose';

export const OFFER_STATUSES = ['draft', 'pending_approval', 'approved', 'rejected', 'sent', 'accepted', 'declined'];
const offerSchema = new mongoose.Schema({
  application: { type: mongoose.Schema.Types.ObjectId, ref: 'Application', required: true, unique: true },
  jobTitle: { type: String, required: true, trim: true },
  department: { type: mongoose.Schema.Types.ObjectId, ref: 'Department', required: true },
  manager: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', default: null },
  basicSalary: { type: Number, required: true, min: 0, validate: Number.isInteger },
  startDate: { type: Date, required: true },
  status: { type: String, enum: OFFER_STATUSES, default: 'draft' },
  approval: { by: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }, at: Date, reason: { type: String, trim: true, default: '' } },
  sentAt: { type: Date, default: null },
  respondedAt: { type: Date, default: null },
  employee: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', default: null },
}, { timestamps: true });

export const Offer = mongoose.models.Offer || mongoose.model('Offer', offerSchema);
