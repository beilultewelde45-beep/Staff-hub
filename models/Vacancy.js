import mongoose from 'mongoose';

const vacancySchema = new mongoose.Schema({
  requisition: { type: mongoose.Schema.Types.ObjectId, ref: 'Requisition', required: true },
  title: { type: String, required: true, trim: true, maxlength: 120 },
  description: { type: String, required: true, trim: true, maxlength: 5000 },
  requirements: { type: String, trim: true, default: '', maxlength: 5000 },
  location: { type: String, trim: true, default: 'Uganda', maxlength: 120 },
  closingDate: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
  status: { type: String, enum: ['draft', 'published', 'closed'], default: 'draft' },
  publishedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
}, { timestamps: true });

vacancySchema.index({ status: 1, closingDate: 1 });
export const Vacancy = mongoose.models.Vacancy || mongoose.model('Vacancy', vacancySchema);
