import mongoose from 'mongoose';
import { nextSequence } from './Counter.js';
import { protectFromDeletion } from '../utils/retentionGuard.js';

export const EMPLOYEE_STATUSES = ['onboarding', 'active', 'exiting', 'exited'];

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Optional email: empty is fine, but if given it must look like an email.
const optionalEmail = {
  type: String,
  trim: true,
  lowercase: true,
  default: '',
  validate: { validator: (v) => !v || EMAIL_RE.test(v), message: 'Email is not valid' },
};

const employeeSchema = new mongoose.Schema(
  {
    employeeNo: { type: String, unique: true, trim: true, required: true }, // SH-0001, set automatically

    // Legal name: changing it later goes through a change request (E-07).
    firstName: { type: String, required: [true, 'First name is required'], trim: true },
    lastName: { type: String, required: [true, 'Last name is required'], trim: true },
    otherNames: { type: String, trim: true, default: '' },

    workEmail: optionalEmail,
    personalEmail: optionalEmail,
    phone: { type: String, trim: true, default: '' },
    address: { type: String, trim: true, default: '' },
    emergencyContact: {
      name: { type: String, trim: true, default: '' },
      phone: { type: String, trim: true, default: '' },
      relation: { type: String, trim: true, default: '' },
    },

    department: { type: mongoose.Schema.Types.ObjectId, ref: 'Department', default: null },
    jobTitle: { type: String, trim: true, default: '' },
    // The team of a manager = every employee whose `manager` is that manager.
    manager: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', default: null },
    schedule: { type: mongoose.Schema.Types.ObjectId, ref: 'WorkSchedule', default: null },
    hireDate: { type: Date },

    status: { type: String, enum: EMPLOYEE_STATUSES, default: 'active' },
    lastWorkingDay: { type: Date }, // set by an exit case (E8)
    sourceApplication: { type: mongoose.Schema.Types.ObjectId, ref: 'Application', default: null }, // set on hiring (E5)
  },
  { timestamps: true },
);

employeeSchema.index({ manager: 1 });
employeeSchema.index({ status: 1 });
protectFromDeletion(employeeSchema, 'Employee');

employeeSchema.virtual('fullName').get(function fullName() {
  return `${this.firstName} ${this.lastName}`.trim();
});

// Runs just before validation: give every new employee the next number (SH-0001, SH-0002, …).
employeeSchema.pre('validate', async function assignEmployeeNo() {
  if (this.isNew && !this.employeeNo) {
    const seq = await nextSequence('employee', this.$session());
    this.employeeNo = `SH-${String(seq).padStart(4, '0')}`;
  }
});

export const Employee = mongoose.models.Employee || mongoose.model('Employee', employeeSchema);
