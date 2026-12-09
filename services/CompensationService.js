import mongoose from 'mongoose';
import { Employee } from '../models/Employee.js';
import { Compensation } from '../models/Compensation.js';
import { hasAnyRole } from '../config/roles.js';
import { ForbiddenError, NotFoundError, ValidationError } from '../utils/errors.js';
import { log } from './auditService.js';
import { isSelf } from './employeeService.js';

// The ONLY door to salary, bank and ID data (BR-A4, BR-A5).
// Read:  HR, Payroll, or the employee themselves.   Write: HR only.

const TEXT_FIELDS = {
  bankName: { label: 'Bank name', max: 100 },
  bankAccountNo: { label: 'Bank account number', max: 40 },
  nationalId: { label: 'National ID (NIN)', max: 40 },
  tin: { label: 'TIN', max: 40 },
  nssfNo: { label: 'NSSF number', max: 40 },
};

/** Can this viewer read this employee's pay details? (no database needed, so pages can use it too) */
export function canViewCompensation(viewer, employeeId) {
  return hasAnyRole(viewer, ['hr', 'payroll']) || isSelf(viewer, { _id: employeeId });
}

async function assertEmployeeExists(employeeId) {
  if (!mongoose.isValidObjectId(employeeId) || !(await Employee.exists({ _id: employeeId }))) {
    throw new NotFoundError('Employee not found.');
  }
}

const sumAllowances = (allowances = []) => allowances.reduce((total, a) => total + a.amount, 0);

/** Read one employee's pay details. Returns null when none have been recorded yet. */
export async function getFor(viewer, employeeId) {
  // Permission first: an unauthorised person learns nothing, not even whether the employee exists.
  if (!canViewCompensation(viewer, employeeId)) throw new ForbiddenError();
  await assertEmployeeExists(employeeId);

  const doc = await Compensation.findOne({ employee: employeeId }).lean();
  if (!doc) return null;

  const access = hasAnyRole(viewer, ['hr']) ? 'hr' : hasAnyRole(viewer, ['payroll']) ? 'payroll' : 'self';
  return {
    _id: doc._id,
    employee: doc.employee,
    basicSalary: doc.basicSalary,
    allowances: (doc.allowances ?? []).map((a) => ({ name: a.name, amount: a.amount })),
    gross: doc.basicSalary + sumAllowances(doc.allowances),
    bankName: doc.bankName,
    bankAccountNo: doc.bankAccountNo,
    nationalId: doc.nationalId,
    tin: doc.tin,
    nssfNo: doc.nssfNo,
    effectiveFrom: doc.effectiveFrom,
    access,
    canEdit: access === 'hr',
  };
}

// ---------- cleaning and validating what HR types in ----------

function parseUGX(value, label) {
  const text = String(value ?? '').replace(/[,\s]/g, ''); // allow "1,500,000"
  if (!/^\d+$/.test(text)) throw new ValidationError(`${label} must be a whole number of UGX (digits only).`);
  const amount = Number(text);
  if (!Number.isSafeInteger(amount)) throw new ValidationError(`${label} is too large.`);
  return amount;
}

function parseDay(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
  const text = String(value).trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (match) {
    const [year, month, day] = match.slice(1).map(Number);
    // JavaScript silently turns 2026-02-31 into 2 March, so check the day really exists.
    const probe = new Date(Date.UTC(year, month - 1, day));
    if (probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day) {
      return new Date(`${text}T00:00:00+03:00`); // midnight in Kampala
    }
  }
  throw new ValidationError('Effective date must be a real date like 2026-12-01.');
}

function cleanAllowances(list) {
  const rows = Array.isArray(list) ? list : [];
  const out = [];
  for (const row of rows) {
    const name = String(row?.name ?? '').trim();
    const rawAmount = String(row?.amount ?? '').trim();
    if (!name && !rawAmount) continue; // an empty row on the form
    if (!name) throw new ValidationError('Each allowance needs a name.');
    if (name.length > 60) throw new ValidationError(`Allowance name "${name.slice(0, 20)}..." is too long (max 60 characters).`);
    out.push({ name, amount: parseUGX(rawAmount, `Allowance "${name}"`) });
  }
  if (out.length > 20) throw new ValidationError('Too many allowances (max 20).');
  return out;
}

/** Keep only the fields HR may set, validated. Anything else in the input is ignored. */
export function cleanChanges(changes) {
  const input = changes ?? {};
  const patch = {};
  if (input.basicSalary !== undefined) patch.basicSalary = parseUGX(input.basicSalary, 'Basic salary');
  if (input.allowances !== undefined) patch.allowances = cleanAllowances(input.allowances);
  for (const [key, { label, max }] of Object.entries(TEXT_FIELDS)) {
    if (input[key] === undefined) continue;
    const text = String(input[key] ?? '').trim();
    if (text.length > max) throw new ValidationError(`${label} is too long (max ${max} characters).`);
    patch[key] = text;
  }
  if (input.effectiveFrom !== undefined && input.effectiveFrom !== '') patch.effectiveFrom = parseDay(input.effectiveFrom);
  return patch;
}

function snapshot(doc) {
  return {
    basicSalary: doc.basicSalary,
    allowances: (doc.allowances ?? []).map((a) => ({ name: a.name, amount: a.amount })),
    bankName: doc.bankName,
    bankAccountNo: doc.bankAccountNo,
    nationalId: doc.nationalId,
    tin: doc.tin,
    nssfNo: doc.nssfNo,
    effectiveFrom: doc.effectiveFrom,
  };
}

function comparable(key, value) {
  if (key === 'allowances') return JSON.stringify((value ?? []).map((a) => ({ name: a.name, amount: a.amount })));
  if (key === 'effectiveFrom') return value ? new Date(value).getTime() : null;
  return value ?? '';
}

/**
 * Create or change pay details (HR only).
 * Changing an existing record needs a reason (BR-G3). The change and its audit entry are saved
 * together in one transaction, so there is never a change without a record of it (BR-G4).
 * Pass `session` to join a transaction that the caller already started.
 * @returns {{changed: boolean, changedFields?: string[], compensation: object}}
 */
export async function update(viewer, employeeId, changes, { reason = '', session: outerSession } = {}) { // <-- CHANGED (E-07)
  if (!hasAnyRole(viewer, ['hr'])) throw new ForbiddenError();
  await assertEmployeeExists(employeeId);

  const patch = cleanChanges(changes);
  const cleanReason = String(reason ?? '').trim();

  const work = async (session) => { // <-- CHANGED (E-07)
    let doc = await Compensation.findOne({ employee: employeeId }).session(session);
    const isNew = !doc;
    if (isNew) {
      if (patch.basicSalary === undefined) throw new ValidationError('Basic salary is required.');
      doc = new Compensation({ employee: employeeId });
    }

    const before = isNew ? null : snapshot(doc);
    const changedFields = Object.keys(patch).filter((key) => isNew || comparable(key, doc[key]) !== comparable(key, patch[key]));
    if (changedFields.length === 0) return { changed: false, compensation: snapshot(doc) };
    if (!isNew && !cleanReason) throw new ValidationError('A reason is required to change pay details.');

    doc.set(Object.fromEntries(changedFields.map((key) => [key, patch[key]])));
    await doc.save({ session });
    const after = snapshot(doc);

    await log({
      actor: viewer,
      action: isNew ? 'compensation.create' : 'compensation.update',
      entity: 'Compensation',
      entityId: doc._id,
      before,
      after,
      reason: cleanReason,
      session,
    });
    return { changed: true, changedFields, compensation: after };
  };
  // Inside someone else's transaction (e.g. approving a change request)? Join it. Otherwise start our own. <-- CHANGED (E-07)
  return outerSession ? work(outerSession) : mongoose.connection.transaction(work);
}

export const compensationService = { getFor, update, canViewCompensation, cleanChanges };