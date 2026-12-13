// Exit, clearance and account deactivation. Employee history is retained.
import mongoose from 'mongoose';
import { AssetAssignment } from '../models/AssetAssignment.js';
import { Employee } from '../models/Employee.js';
import { ExitCase } from '../models/ExitCase.js';
import { Loan } from '../models/Loan.js';
import { User } from '../models/User.js';
import { ForbiddenError, NotFoundError, ValidationError } from '../utils/errors.js';
import { hasAnyRole } from '../config/roles.js';
import { isDateKey, startOfDayKampala, todayKey } from '../utils/time.js';
import { log } from './auditService.js';

const ID_RE = /^[0-9a-fA-F]{24}$/;
const sameId = (a, b) => Boolean(a) && Boolean(b) && String(a) === String(b);
const str = (v) => typeof v === 'string' ? v.trim() : '';
const EXITED = ['open', 'clearance_in_progress'];

function requireRole(viewer, ...roles) {
  if (!hasAnyRole(viewer, roles)) throw new ForbiddenError();
}

async function assigneeFor(role, employee, session) {
  if (role === 'manager' && employee.manager) return User.findOne({ employee: employee.manager, roles: 'manager', isActive: true }).session(session).lean();
  if (role === 'employee') return User.findOne({ employee: employee._id, isActive: true }).session(session).lean();
  return User.findOne({ roles: role, isActive: true }).session(session).lean();
}

export async function openExitCase(viewer, input) {
  requireRole(viewer, 'hr');
  const employeeId = str(input.employee);
  const lastDate = str(input.lastWorkingDay);
  const type = str(input.type) || 'resignation';
  const reason = str(input.reason);
  if (!ID_RE.test(employeeId)) throw new ValidationError('Choose an employee.');
  if (!isDateKey(lastDate) || lastDate < todayKey()) throw new ValidationError('Last working day must be today or later.');
  if (!['resignation', 'termination', 'contract_end', 'retirement', 'other'].includes(type)) throw new ValidationError('Choose a valid exit type.');
  if (!reason || reason.length > 1000) throw new ValidationError('A reason is required (maximum 1,000 characters).');
  const employee = await Employee.findById(employeeId).lean();
  if (!employee || ['exited', 'exiting'].includes(employee.status)) throw new ValidationError('Choose an employee who has not already started an exit.');
  if (await ExitCase.exists({ employee: employee._id, status: { $in: EXITED } })) throw new ValidationError('An open exit case already exists for this employee.');

  return mongoose.connection.transaction(async (session) => {
    const cases = [
      { key: 'assets', title: 'Return all company assets', ownerRole: 'asset', automatic: true },
      { key: 'handover', title: 'Complete team handover', ownerRole: 'manager' },
      { key: 'employee_handover', title: 'Complete employee handover', ownerRole: 'employee' },
      { key: 'loan', title: 'Settle outstanding loans', ownerRole: 'payroll', automatic: true },
      { key: 'final_pay', title: 'Check and settle final pay', ownerRole: 'payroll' },
      { key: 'it_access', title: 'Review access after departure', ownerRole: 'admin' },
    ];
    const clearance = [];
    for (const item of cases) {
      const assignee = await assigneeFor(item.ownerRole, employee, session);
      clearance.push({ ...item, assignee: assignee?._id ?? null });
    }
    const [exitCase] = await ExitCase.create([{ employee: employee._id, type, noticeDate: new Date(), lastWorkingDay: startOfDayKampala(lastDate), reason, openedBy: viewer._id, status: 'clearance_in_progress', clearance }], { session });
    const changed = await Employee.updateOne({ _id: employee._id, status: { $in: ['active', 'onboarding'] } }, { $set: { status: 'exiting', lastWorkingDay: startOfDayKampala(lastDate) } }, { session });
    if (!changed.modifiedCount) throw new ValidationError('This employee has already started an exit process.');
    await log({ actor: viewer, action: 'exit.open', entity: 'ExitCase', entityId: exitCase._id, after: { employee: employee._id, lastWorkingDay: lastDate, status: exitCase.status }, reason, session });
    return exitCase.toObject();
  });
}

async function autoStatus(exitCase) {
  const [openAssets, loans] = await Promise.all([
    AssetAssignment.countDocuments({ employee: exitCase.employee, open: true }),
    Loan.countDocuments({ employee: exitCase.employee, status: 'active', balance: { $gt: 0 } }),
  ]);
  return { assets: openAssets === 0, loan: loans === 0, openAssets, loans };
}

async function renderCase(row) {
  const status = await autoStatus(row);
  return { ...row, clearance: row.clearance.map((i) => i.automatic ? { ...i, liveDone: status[i.key] } : { ...i, liveDone: i.done }), auto: status };
}

function canSee(viewer, c) {
  if (hasAnyRole(viewer, ['hr'])) return true;
  if (hasAnyRole(viewer, ['employee']) && sameId(viewer.employee, c.employee._id ?? c.employee)) return true;
  if (hasAnyRole(viewer, ['manager']) && sameId(c.employee.manager, viewer.employee)) return true;
  if (hasAnyRole(viewer, ['asset', 'payroll', 'admin'])) return true;
  return false;
}

export async function listExitCases(viewer) {
  requireRole(viewer, 'hr', 'manager', 'asset', 'payroll', 'employee', 'admin');
  const rows = await ExitCase.find().sort({ createdAt: -1 }).populate('employee', 'firstName lastName employeeNo manager status lastWorkingDay').populate('openedBy', 'displayName').lean();
  return Promise.all(rows.filter((c) => canSee(viewer, c)).map(renderCase));
}

export async function getExitCase(viewer, id) {
  if (!ID_RE.test(String(id))) throw new NotFoundError('Exit case not found.');
  const row = await ExitCase.findById(id).populate('employee', 'firstName lastName employeeNo manager status lastWorkingDay').populate('clearance.assignee', 'displayName').lean();
  if (!row) throw new NotFoundError('Exit case not found.');
  if (!canSee(viewer, row)) throw new ForbiddenError();
  const rendered = await renderCase(row);
  return { ...rendered, canClose: hasAnyRole(viewer, ['hr']) && rendered.clearance.every((i) => i.liveDone) };
}

export async function completeClearance(viewer, caseId, key, { notes = '' } = {}) {
  if (!ID_RE.test(String(caseId))) throw new NotFoundError('Exit case not found.');
  const c = await ExitCase.findById(caseId).populate('employee', 'firstName lastName employeeNo manager').lean();
  if (!c) throw new NotFoundError('Exit case not found.');
  const item = c.clearance.find((i) => i.key === key);
  if (!item) throw new NotFoundError('Clearance item not found.');
  if (item.automatic) throw new ValidationError('This item is completed automatically when no open asset or loan remains.');
  const assigned = !item.assignee || sameId(item.assignee, viewer._id);
  const managerOwns = item.ownerRole === 'manager' && hasAnyRole(viewer, ['manager']) && sameId(c.employee.manager, viewer.employee);
  if (!hasAnyRole(viewer, [item.ownerRole]) || (!assigned && !managerOwns && !hasAnyRole(viewer, ['hr']))) throw new ForbiddenError('This clearance item is assigned to another role or person.');
  if (c.status === 'closed') throw new ValidationError('This exit case is already closed.');
  if (item.done) throw new ValidationError('This clearance item is already complete.');
  const cleanNotes = str(notes).slice(0, 500);
  await ExitCase.updateOne({ _id: c._id, 'clearance.key': key, 'clearance.done': false }, { $set: { 'clearance.$.done': true, 'clearance.$.doneBy': viewer._id, 'clearance.$.doneAt': new Date(), 'clearance.$.notes': cleanNotes } });
  await log({ actor: viewer, action: 'exit.clearance.complete', entity: 'ExitCase', entityId: c._id, after: { key, done: true }, reason: cleanNotes });
}

export async function closeExitCase(viewer, id) {
  requireRole(viewer, 'hr');
  const c = await getExitCase(viewer, id);
  if (c.status === 'closed') throw new ValidationError('This exit case is already closed.');
  const outstanding = c.clearance.filter((i) => !i.liveDone);
  if (outstanding.length) throw new ValidationError(`Clearance is incomplete: ${outstanding.map((i) => i.title).join(', ')}.`);
  const updated = await ExitCase.findOneAndUpdate({ _id: id, status: { $in: EXITED } }, { $set: { status: 'closed', closedBy: viewer._id, closedAt: new Date() } }, { new: true });
  if (!updated) throw new ValidationError('This exit case has already been closed.');
  await log({ actor: viewer, action: 'exit.close', entity: 'ExitCase', entityId: id, before: { status: c.status }, after: { status: 'closed' } });
  return updated.toObject();
}

export async function deactivateLeavers({ now = new Date(), viewer = null } = {}) {
  if (viewer && !hasAnyRole(viewer, ['admin'])) throw new ForbiddenError();
  const today = todayKey(now);
  const employees = await Employee.find({ status: 'exiting', lastWorkingDay: { $lt: startOfDayKampala(today) } }).lean();
  let deactivated = 0;
  for (const employee of employees) {
    await mongoose.connection.transaction(async (session) => {
      await Employee.updateOne({ _id: employee._id, status: 'exiting', lastWorkingDay: { $lt: startOfDayKampala(today) } }, { $set: { status: 'exited' } }, { session });
      const user = await User.findOneAndUpdate({ employee: employee._id, isActive: true }, { $set: { isActive: false } }, { new: true, session });
      await log({ actor: viewer, action: 'employee.deactivate', entity: 'Employee', entityId: employee._id, before: { status: 'exiting', isActive: Boolean(user) }, after: { status: 'exited', isActive: false }, session });
      deactivated += 1;
    });
  }
  return { today, deactivated };
}

export async function employeesForExit(viewer) {
  requireRole(viewer, 'hr');
  return Employee.find({ status: { $in: ['active', 'onboarding'] } }).select('firstName lastName employeeNo').sort({ firstName: 1 }).lean();
}

export const offboardingService = { openExitCase, listExitCases, getExitCase, completeClearance, closeExitCase, deactivateLeavers, employeesForExit };
