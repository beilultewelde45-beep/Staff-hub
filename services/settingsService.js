import { SystemSettings } from '../models/SystemSettings.js';
import { ForbiddenError, ValidationError } from '../utils/errors.js';
import { hasAnyRole } from '../config/roles.js';
import { log } from './auditService.js';
import { validatePayeBands } from '../utils/paye.js';

export async function getSettings() {
  return SystemSettings.findOneAndUpdate({ key: 'global' }, { $setOnInsert: { key: 'global' } }, { upsert: true, new: true }).lean();
}

export async function updateSettings(viewer, input) {
  if (!hasAnyRole(viewer, ['admin'])) throw new ForbiddenError();
  const graceMinutesDefault = Number(input.graceMinutesDefault);
  const hrApprovalThresholdDays = Number(input.hrApprovalThresholdDays);
  const nssfEmployeeRate = Number(input.nssfEmployeeRate);
  const nssfEmployerRate = Number(input.nssfEmployerRate);
  const bands = Array.isArray(input.payeBands) ? input.payeBands : [];
  const errors = [];
  if (!Number.isInteger(graceMinutesDefault) || graceMinutesDefault < 0 || graceMinutesDefault > 240) errors.push('Grace period must be 0–240 whole minutes.');
  if (!Number.isInteger(hrApprovalThresholdDays) || hrApprovalThresholdDays < 1 || hrApprovalThresholdDays > 365) errors.push('HR approval threshold must be 1–365 days.');
  if (![nssfEmployeeRate, nssfEmployerRate].every((r) => Number.isFinite(r) && r >= 0 && r <= 1)) errors.push('NSSF rates must be decimals from 0 to 1.');
  let payeBands;
  try { payeBands = validatePayeBands(bands); }
  catch (err) { errors.push(err.message); }
  if (errors.length) throw new ValidationError(errors.join(' '));
  const before = await getSettings();
  const updated = await SystemSettings.findOneAndUpdate({ key: 'global' }, { $set: {
    graceMinutesDefault, hrApprovalThresholdDays, nssfEmployeeRate, nssfEmployerRate,
    absenceDeductionEnabled: ['on', 'true', '1'].includes(String(input.absenceDeductionEnabled)), payeBands,
  } }, { upsert: true, new: true, runValidators: true }).lean();
  await log({ actor: viewer, action: 'settings.update', entity: 'SystemSettings', entityId: updated._id, before, after: updated, reason: 'System settings updated.' });
  return updated;
}

export const settingsService = { getSettings, updateSettings };
