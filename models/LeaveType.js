import mongoose from 'mongoose';

const leaveTypeSchema = new mongoose.Schema(
  {
    code: { type: String, required: true, unique: true, uppercase: true, trim: true },
    name: { type: String, required: [true, 'Leave type name is required'], trim: true },
    annualAllowance: { type: Number, default: null, min: 0 }, // working days per year; null = no limit
    paid: { type: Boolean, default: true },
    requiresHrApproval: { type: Boolean, default: false }, // HR approves after the manager, whatever the length
    active: { type: Boolean, default: true },
  },
  { timestamps: true },
);

export const LeaveType = mongoose.models.LeaveType || mongoose.model('LeaveType', leaveTypeSchema);

// Uganda Employment Act 2006: 21 working days annual leave, 60 working days maternity, 4 working days paternity.
export const DEFAULT_LEAVE_TYPES = [
  { code: 'ANNUAL', name: 'Annual leave', annualAllowance: 21, paid: true, requiresHrApproval: false },
  { code: 'SICK', name: 'Sick leave', annualAllowance: 30, paid: true, requiresHrApproval: false },
  { code: 'MATERNITY', name: 'Maternity leave', annualAllowance: 60, paid: true, requiresHrApproval: true },
  { code: 'PATERNITY', name: 'Paternity leave', annualAllowance: 4, paid: true, requiresHrApproval: false },
  { code: 'COMPASSIONATE', name: 'Compassionate leave', annualAllowance: 5, paid: true, requiresHrApproval: false },
  { code: 'UNPAID', name: 'Unpaid leave', annualAllowance: null, paid: false, requiresHrApproval: true },
];
