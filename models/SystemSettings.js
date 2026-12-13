import mongoose from 'mongoose';

const payeBandSchema = new mongoose.Schema({
  from: { type: Number, required: true, min: 0 },
  to: { type: Number, default: null, min: 0 },
  rate: { type: Number, required: true, min: 0, max: 1 },
  base: { type: Number, required: true, min: 0 },
}, { _id: false });

const systemSettingsSchema = new mongoose.Schema({
  key: { type: String, default: 'global', unique: true },
  graceMinutesDefault: { type: Number, default: 15, min: 0, max: 240 },
  hrApprovalThresholdDays: { type: Number, default: 5, min: 1, max: 365 },
  payeBands: { type: [payeBandSchema], default: [
    { from: 0, to: 235000, rate: 0, base: 0 },
    { from: 235000, to: 335000, rate: 0.1, base: 0 },
    { from: 335000, to: 410000, rate: 0.2, base: 10000 },
    { from: 410000, to: 10000000, rate: 0.3, base: 25000 },
    { from: 10000000, to: null, rate: 0.4, base: 2902000 },
  ] },
  nssfEmployeeRate: { type: Number, default: 0.05, min: 0, max: 1 },
  nssfEmployerRate: { type: Number, default: 0.10, min: 0, max: 1 },
  absenceDeductionEnabled: { type: Boolean, default: true },
}, { timestamps: true });

export const SystemSettings = mongoose.models.SystemSettings || mongoose.model('SystemSettings', systemSettingsSchema);
