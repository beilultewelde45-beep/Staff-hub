import mongoose from 'mongoose';

export const CHANGE_FIELDS = ['legalName', 'bankDetails', 'nationalId'];
export const CHANGE_STATUSES = ['pending', 'approved', 'rejected'];

// An employee asks HR to change something they may not edit themselves (E-07).
const profileChangeRequestSchema = new mongoose.Schema(
  {
    employee: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true },
    field: { type: String, enum: CHANGE_FIELDS, required: true },
    currentValue: { type: mongoose.Schema.Types.Mixed, default: null }, // snapshot at request time, identifiers masked
    requestedValue: { type: mongoose.Schema.Types.Mixed, required: true }, // what HR applies if they approve
    requestNote: { type: String, trim: true, default: '', maxlength: 300 }, // the employee's explanation
    status: { type: String, enum: CHANGE_STATUSES, default: 'pending' },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    reviewedAt: { type: Date },
    reason: { type: String, trim: true, default: '' }, // the reviewer's reason (required when rejecting)
  },
  { timestamps: true },
);

// One OPEN request per employee per thing: the database itself refuses a second pending one.
profileChangeRequestSchema.index({ employee: 1, field: 1 }, { unique: true, partialFilterExpression: { status: 'pending' } });
profileChangeRequestSchema.index({ status: 1, createdAt: 1 });

export const ProfileChangeRequest =
  mongoose.models.ProfileChangeRequest || mongoose.model('ProfileChangeRequest', profileChangeRequestSchema);