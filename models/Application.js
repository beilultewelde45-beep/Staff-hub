import mongoose from 'mongoose';

export const APPLICATION_STATUSES = ['submitted', 'shortlisted', 'interview', 'offered', 'hired', 'rejected'];
const applicationSchema = new mongoose.Schema({
  vacancy: { type: mongoose.Schema.Types.ObjectId, ref: 'Vacancy', required: true },
  fullName: { type: String, required: true, trim: true, maxlength: 160 },
  email: { type: String, required: true, trim: true, lowercase: true, maxlength: 160 },
  phone: { type: String, trim: true, default: '', maxlength: 40 },
  coverLetter: { type: String, trim: true, default: '', maxlength: 5000 },
  cvUrl: { type: String, trim: true, default: '', maxlength: 500 },
  status: { type: String, enum: APPLICATION_STATUSES, default: 'submitted' },
  rejectionReason: { type: String, trim: true, default: '' },
  employee: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', default: null },
}, { timestamps: true });

applicationSchema.index({ vacancy: 1, email: 1 }, { unique: true });
applicationSchema.index({ vacancy: 1, status: 1, createdAt: 1 });
export const Application = mongoose.models.Application || mongoose.model('Application', applicationSchema);
