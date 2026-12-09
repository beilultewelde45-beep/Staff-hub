import mongoose from 'mongoose';

export const RETURN_CONDITIONS = ['good', 'damaged', 'lost'];

// One row per issue of an asset to an employee (BR-S2).
const assetAssignmentSchema = new mongoose.Schema(
  {
    asset: { type: mongoose.Schema.Types.ObjectId, ref: 'Asset', required: true },
    employee: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true },
    issuedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    issuedAt: { type: Date, required: true },
    issueNotes: { type: String, trim: true, default: '' },
    acknowledgedAt: { type: Date, default: null }, // BR-S3: set by the employee
    open: { type: Boolean, default: true }, // true until returned
    returnedAt: { type: Date, default: null },
    receivedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    returnCondition: { type: String, enum: [...RETURN_CONDITIONS, null], default: null },
    returnNotes: { type: String, trim: true, default: '' },
  },
  { timestamps: true },
);

// BR-S1: at most one OPEN assignment per asset, guaranteed by the database.
assetAssignmentSchema.index({ asset: 1 }, { unique: true, partialFilterExpression: { open: true }, name: 'one_open_assignment_per_asset' });
assetAssignmentSchema.index({ employee: 1, open: 1 });

export const AssetAssignment = mongoose.models.AssetAssignment || mongoose.model('AssetAssignment', assetAssignmentSchema);
