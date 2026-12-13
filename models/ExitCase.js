import mongoose from 'mongoose';
import { protectFromDeletion } from '../utils/retentionGuard.js';

const clearanceSchema = new mongoose.Schema({
  key: { type: String, required: true },
  title: { type: String, required: true, trim: true },
  ownerRole: { type: String, enum: ['hr', 'manager', 'employee', 'asset', 'payroll', 'admin'], required: true },
  assignee: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  automatic: { type: Boolean, default: false },
  done: { type: Boolean, default: false },
  doneBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  doneAt: { type: Date, default: null },
  notes: { type: String, trim: true, default: '', maxlength: 500 },
}, { _id: false });

const exitCaseSchema = new mongoose.Schema({
  employee: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true },
  type: { type: String, enum: ['resignation', 'termination', 'contract_end', 'retirement', 'other'], default: 'resignation' },
  noticeDate: { type: Date, default: Date.now },
  lastWorkingDay: { type: Date, required: true },
  reason: { type: String, required: true, trim: true, maxlength: 1000 },
  status: { type: String, enum: ['open', 'clearance_in_progress', 'closed'], default: 'open' },
  openedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  clearance: { type: [clearanceSchema], default: [] },
  closedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  closedAt: { type: Date, default: null },
}, { timestamps: true });

exitCaseSchema.index({ employee: 1, createdAt: -1 });
exitCaseSchema.index({ status: 1, lastWorkingDay: 1 });
protectFromDeletion(exitCaseSchema, 'Exit case');
export const ExitCase = mongoose.models.ExitCase || mongoose.model('ExitCase', exitCaseSchema);
