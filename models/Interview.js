import mongoose from 'mongoose';

const interviewSchema = new mongoose.Schema({
  application: { type: mongoose.Schema.Types.ObjectId, ref: 'Application', required: true },
  scheduledAt: { type: Date, required: true },
  mode: { type: String, enum: ['in_person', 'phone', 'online'], required: true },
  panel: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
  outcome: { type: String, enum: ['pending', 'pass', 'fail'], default: 'pending' },
  notes: { type: String, trim: true, default: '', maxlength: 2000 },
}, { timestamps: true });

interviewSchema.index({ application: 1, scheduledAt: 1 });
export const Interview = mongoose.models.Interview || mongoose.model('Interview', interviewSchema);
