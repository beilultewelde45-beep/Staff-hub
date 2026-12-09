import mongoose from 'mongoose';
import { Employee } from '../models/Employee.js';
import { User } from '../models/User.js';
import { ProfileChangeRequest, CHANGE_FIELDS } from '../models/ProfileChangeRequest.js';
import { hasAnyRole } from '../config/roles.js';
import { ForbiddenError, NotFoundError, ValidationError } from '../utils/errors.js';
import { log, maskValue } from './auditService.js';
import { getFor, update as updateCompensation } from './compensationService.js';

// Profile change requests (E-07, BR-G2, BR-G3, BR-G4):
//   employee submits  ->  HR approves (change is applied) or rejects (reason required)  ->  everything is audited.

export const FIELD_LABELS = Object.freeze({
  legalName: 'Legal name',
  bankDetails: 'Bank details',
  nationalId: 'National ID (NIN)',
});

const OBJECT_ID_RE = /^[0-9a-fA-F]{24}$/;
const ACCOUNT_RE = /^[0-9A-Za-z]{5,30}$/;
const NIN_RE = /^[A-Z0-9]{8,20}$/;
const str = (value) => (typeof value === 'string' ? value.trim() : '');
const normAccount = (value) => String(value ?? '').replace(/[\s-]/g, '').toUpperCase();

/** Check the request form. Returns the field, the requested value, the note, and a map of field -> error. */
export function cleanRequest(input = {}) {
  const errors = {};
  const field = str(input.field);
  const note = str(input.requestNote);
  if (!CHANGE_FIELDS.includes(field)) return { field, requested: null, note, errors: { field: 'Choose what you want to change.' } };
  if (note.length > 300) errors.requestNote = 'The note is too long (max 300 characters).';

  let requested;
  if (field === 'legalName') {
    const firstName = str(input.firstName);
    const lastName = str(input.lastName);
    const otherNames = str(input.otherNames);
    if (!firstName) errors.firstName = 'First name is required.';
    else if (firstName.length > 60) errors.firstName = 'First name is too long (max 60 characters).';
    if (!lastName) errors.lastName = 'Last name is required.';
    else if (lastName.length > 60) errors.lastName = 'Last name is too long (max 60 characters).';
    if (otherNames.length > 100) errors.otherNames = 'Other names are too long (max 100 characters).';
    requested = { firstName, lastName, otherNames };
  } else if (field === 'bankDetails') {
    const bankName = str(input.bankName);
    const bankAccountNo = str(input.bankAccountNo);
    if (!bankName) errors.bankName = 'Bank name is required.';
    else if (bankName.length > 100) errors.bankName = 'Bank name is too long (max 100 characters).';
    const account = bankAccountNo.replace(/[\s-]/g, ''); // spaces and dashes are ignored: 3100 0999-99 -> 3100099999
    if (!bankAccountNo) errors.bankAccountNo = 'Account number is required.';
    else if (!ACCOUNT_RE.test(account)) errors.bankAccountNo = 'Account number is not valid (5-30 letters or digits; spaces and dashes are ignored).';
    requested = { bankName, bankAccountNo: account };
  } else {
    const nationalId = str(input.nationalId).replace(/\s+/g, '').toUpperCase();
    if (!nationalId) errors.nationalId = 'National ID is required.';
    else if (!NIN_RE.test(nationalId)) errors.nationalId = 'National ID must be 8-20 letters and digits.';
    requested = { nationalId };
  }
  return { field, requested, note, errors };
}

/** A stored value as readable text for the pages. */
export function describeValue(field, value) {
  if (!value) return '—';
  if (field === 'legalName') return [value.firstName, value.otherNames, value.lastName].filter(Boolean).join(' ') || '—';
  if (field === 'bankDetails') return [value.bankName, value.bankAccountNo].filter(Boolean).join(' · ') || '—';
  return value.nationalId || '—';
}

function toRow(request, viewer) {
  const employee = request.employee && request.employee.firstName ? request.employee : null; // populated?
  return {
    _id: request._id,
    field: request.field,
    fieldLabel: FIELD_LABELS[request.field],
    status: request.status,
    currentText: describeValue(request.field, request.currentValue),
    requestedText: describeValue(request.field, request.requestedValue),
    requestNote: request.requestNote,
    reason: request.reason,
    createdAt: request.createdAt,
    reviewedAt: request.reviewedAt,
    reviewerName: request.reviewedBy?.displayName ?? '',
    employeeName: employee ? `${employee.firstName} ${employee.lastName}` : '',
    employeeNo: employee?.employeeNo ?? '',
    isMine: Boolean(viewer?.employee) && String(request.employee?._id ?? request.employee) === String(viewer.employee),
  };
}

function ownEmployeeId(viewer) {
  if (!viewer?.employee) throw new NotFoundError('No employee record is linked to your account.');
  return viewer.employee;
}

const NO_PAY_MESSAGE = 'HR has not recorded your pay details yet, so bank details and national ID cannot be changed here. Please contact HR.';

/** An employee asks HR for a change. Nothing is changed until HR approves. */
export async function submit(viewer, input) {
  const employeeId = ownEmployeeId(viewer);
  const { field, requested, note, errors } = cleanRequest(input);
  if (Object.keys(errors).length) throw new ValidationError('Please fix the highlighted fields.', errors);

  const employee = await Employee.findById(employeeId).lean();
  if (!employee) throw new NotFoundError('No employee record is linked to your account.');

  let current;
  if (field === 'legalName') {
    current = { firstName: employee.firstName, lastName: employee.lastName, otherNames: employee.otherNames ?? '' };
    if (current.firstName === requested.firstName && current.lastName === requested.lastName && current.otherNames === requested.otherNames) {
      throw new ValidationError('Those names are already on your record.');
    }
  } else {
    const pay = await getFor(viewer, employeeId); // allowed: it is the employee's own pay record
    if (!pay) throw new ValidationError(NO_PAY_MESSAGE);
    if (field === 'bankDetails') {
      if (normAccount(pay.bankAccountNo) === normAccount(requested.bankAccountNo) && (pay.bankName ?? '').toLowerCase() === requested.bankName.toLowerCase()) {
        throw new ValidationError('Those bank details are already on your record.');
      }
      current = { bankName: pay.bankName, bankAccountNo: maskValue(pay.bankAccountNo) };
    } else {
      if ((pay.nationalId ?? '').toUpperCase() === requested.nationalId) throw new ValidationError('That national ID is already on your record.');
      current = { nationalId: maskValue(pay.nationalId) };
    }
  }

  try {
    return await mongoose.connection.transaction(async (session) => {
      const request = new ProfileChangeRequest({ employee: employeeId, field, currentValue: current, requestedValue: requested, requestNote: note });
      await request.save({ session });
      await log({
        actor: viewer,
        action: 'profile_change.submit',
        entity: 'ProfileChangeRequest',
        entityId: request._id,
        after: { employee: employeeId, field, requestedValue: requested, status: 'pending' }, // account/ID numbers are masked by the audit service
        session,
      });
      return toRow(request, viewer);
    });
  } catch (err) {
    if (err?.code === 11000) {
      throw new ValidationError(`You already have a pending request to change your ${FIELD_LABELS[field].toLowerCase()}. Wait for HR to review it.`);
    }
    throw err;
  }
}

/** The signed-in employee's own requests, newest first. */
export async function listMine(viewer) {
  const employeeId = ownEmployeeId(viewer);
  const requests = await ProfileChangeRequest.find({ employee: employeeId })
    .sort({ createdAt: -1 })
    .limit(30)
    .populate('reviewedBy', 'displayName')
    .lean();
  return requests.map((r) => toRow(r, viewer));
}

/** HR's queue. Pending requests are oldest first (fair order); decided ones newest first. */
export async function listForReview(viewer, { status = 'pending' } = {}) {
  if (!hasAnyRole(viewer, ['hr'])) throw new ForbiddenError();
  const filter = ['pending', 'approved', 'rejected'].includes(status) ? { status } : {};
  const [requests, grouped] = await Promise.all([
    ProfileChangeRequest.find(filter)
      .sort({ createdAt: status === 'pending' ? 1 : -1 })
      .limit(100)
      .populate('employee', 'firstName lastName employeeNo')
      .populate('reviewedBy', 'displayName')
      .lean(),
    ProfileChangeRequest.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]),
  ]);
  const counts = { pending: 0, approved: 0, rejected: 0 };
  for (const g of grouped) counts[g._id] = g.n;
  counts.all = counts.pending + counts.approved + counts.rejected;
  return { requests: requests.map((r) => toRow(r, viewer)), counts };
}

// Make the approved change happen, inside the review transaction (so it all succeeds or all fails).
async function applyChange(viewer, request, session) {
  if (request.field === 'legalName') {
    const employee = await Employee.findById(request.employee).session(session);
    if (!employee) throw new NotFoundError('Employee not found.');
    const names = (e) => ({ firstName: e.firstName, lastName: e.lastName, otherNames: e.otherNames ?? '' });
    const before = names(employee);
    const { firstName, lastName, otherNames } = request.requestedValue;
    employee.set({ firstName, lastName, otherNames });
    await employee.save({ session });
    await User.updateOne({ employee: employee._id }, { $set: { displayName: `${firstName} ${lastName}` } }, { session });
    await log({
      actor: viewer,
      action: 'employee.update',
      entity: 'Employee',
      entityId: employee._id,
      before,
      after: names(employee),
      reason: 'Approved legal name change request',
      session,
    });
    return;
  }
  // Bank details and national ID live in Compensation, which only compensationService may change.
  const changes = request.field === 'bankDetails'
    ? { bankName: request.requestedValue.bankName, bankAccountNo: request.requestedValue.bankAccountNo }
    : { nationalId: request.requestedValue.nationalId };
  await updateCompensation(viewer, request.employee, changes, { reason: 'Approved profile change request', session });
}

/** HR approves (the change is applied) or rejects (a reason is required). */
export async function review(viewer, requestId, { decision, reason = '' } = {}) {
  if (!hasAnyRole(viewer, ['hr'])) throw new ForbiddenError();
  if (!['approve', 'reject'].includes(decision)) throw new ValidationError('Choose approve or reject.');
  if (!OBJECT_ID_RE.test(String(requestId))) throw new NotFoundError('Request not found.');

  const existing = await ProfileChangeRequest.findById(requestId).lean();
  if (!existing) throw new NotFoundError('Request not found.');
  if (viewer.employee && String(viewer.employee) === String(existing.employee)) {
    throw new ForbiddenError('You cannot review your own request. Ask another HR colleague.'); // BR-G2
  }
  if (existing.status !== 'pending') throw new ValidationError('This request has already been reviewed.');

  const cleanReason = String(reason ?? '').trim();
  if (decision === 'reject' && !cleanReason) throw new ValidationError('A reason is required to reject a request.'); // BR-G3

  if (decision === 'approve' && existing.field !== 'legalName' && !(await getFor(viewer, existing.employee))) {
    throw new ValidationError('This employee has no pay record yet. Record their pay details first (Compensation tab), then approve.');
  }

  const status = decision === 'approve' ? 'approved' : 'rejected';
  const employee = await Employee.findById(existing.employee).select('firstName lastName').lean();

  await mongoose.connection.transaction(async (session) => {
    // "Claim" the request: this only succeeds if it is STILL pending, so two reviewers can never both decide it.
    const claimed = await ProfileChangeRequest.findOneAndUpdate(
      { _id: requestId, status: 'pending' },
      { $set: { status, reviewedBy: viewer._id, reviewedAt: new Date(), reason: cleanReason } },
      { new: true, session },
    );
    if (!claimed) throw new ValidationError('This request has already been reviewed.');

    if (decision === 'approve') await applyChange(viewer, claimed, session);

    await log({
      actor: viewer,
      action: `profile_change.${decision}`,
      entity: 'ProfileChangeRequest',
      entityId: claimed._id,
      before: { status: 'pending' },
      after: { status, field: claimed.field, requestedValue: claimed.requestedValue },
      reason: cleanReason,
      session,
    });
  });

  return {
    status,
    fieldLabel: FIELD_LABELS[existing.field],
    employeeName: employee ? `${employee.firstName} ${employee.lastName}` : 'the employee',
  };
}

export const changeRequestService = { submit, listMine, listForReview, review, cleanRequest, describeValue, FIELD_LABELS };