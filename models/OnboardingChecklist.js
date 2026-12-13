import mongoose from 'mongoose';

const taskSchema = new mongoose.Schema({
  title: { type: String, required: true, trim: true },
  assigneeRole: { type: String, enum: ['hr', 'manager', 'employee', 'asset'], required: true },
  assignee: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  done: { type: Boolean, default: false },
  doneBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  doneAt: { type: Date, default: null },
}, { _id: true });

const onboardingChecklistSchema = new mongoose.Schema({
  employee: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true, unique: true },
  tasks: { type: [taskSchema], default: [] },
}, { timestamps: true });

export const OnboardingChecklist = mongoose.models.OnboardingChecklist || mongoose.model('OnboardingChecklist', onboardingChecklistSchema);
