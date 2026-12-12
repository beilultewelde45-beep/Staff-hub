import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { User } from '../models/User.js';
import { Employee } from '../models/Employee.js';
import { ROLE_KEYS, ROLE_LABELS, hasAnyRole } from '../config/roles.js';
import { ForbiddenError, NotFoundError, ValidationError } from '../utils/errors.js';
import { hashPassword } from '../utils/password.js';
import { log } from './auditService.js';

// Administrator tools for sign-in accounts (E-08): create users, assign roles, deactivate / reactivate.
// Admin only. Roles take effect immediately because loadUser re-reads the user on every request (BR-A7).

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const OBJECT_ID_RE = /^[0-9a-fA-F]{24}$/;
const str = (value) => (typeof value === 'string' ? value.trim() : '');

function requireAdmin(viewer) {
  if (!hasAnyRole(viewer, ['admin'])) throw new ForbiddenError();
}

/** Role checkboxes arrive as one string or a list of strings. Keep only real roles, once each, in a fixed order. */
export function normalizeRoles(value) {
  const list = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
  const chosen = new Set(list.filter((role) => typeof role === 'string' && ROLE_KEYS.includes(role)));
  return ROLE_KEYS.filter((role) => chosen.has(role));
}

/** Check the "new user" form. Returns clean values and a map of field -> error message. */
export function cleanNewUser(input = {}) {
  const errors = {};
  const email = str(input.email).toLowerCase();
  if (!email) errors.email = 'Email is required.';
  else if (!EMAIL_RE.test(email) || email.length > 120) errors.email = 'Email is not a valid email address.';

  const displayName = str(input.displayName);
  if (!displayName) errors.displayName = 'Name is required.';
  else if (displayName.length < 2 || displayName.length > 80) errors.displayName = 'Name must be 2-80 characters.';

  const roles = normalizeRoles(input.roles);
  if (roles.length === 0) errors.roles = 'Choose at least one role.';

  const employee = str(input.employee);
  if (employee && !OBJECT_ID_RE.test(employee)) errors.employee = 'Choose an employee from the list.';
  if (roles.includes('employee') && !employee && !errors.employee) {
    errors.employee = 'The Employee role needs a linked employee record. Pick one (create the employee first under Employees).';
  }
  return { values: { email, displayName, roles, employee }, errors };
}

const generateTemporaryPassword = () => crypto.randomBytes(9).toString('base64url'); // 12 random characters

function toRow(user, viewer) {
  const emp = user.employee && user.employee.firstName ? user.employee : null; // populated?
  return {
    _id: user._id,
    email: user.email,
    displayName: user.displayName,
    roles: user.roles,
    roleLabels: user.roles.map((r) => ROLE_LABELS[r] ?? r),
    isActive: user.isActive,
    lastLoginAt: user.lastLoginAt,
    employeeId: user.employee ? String(user.employee._id ?? user.employee) : '',
    employeeText: emp ? `${emp.firstName} ${emp.lastName} (${emp.employeeNo})` : '',
    isMe: String(user._id) === String(viewer._id),
  };
}

const otherActiveAdmins = (userId) => User.countDocuments({ roles: 'admin', isActive: true, _id: { $ne: userId } });

async function loadUserOrThrow(userId) {
  if (!OBJECT_ID_RE.test(String(userId))) throw new NotFoundError('User not found.');
  const user = await User.findById(userId);
  if (!user) throw new NotFoundError('User not found.');
  return user;
}

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** All accounts, with an optional search and an active/inactive filter. */
export async function listUsers(viewer, { q = '', status = '' } = {}) {
  requireAdmin(viewer);
  const filter = {};
  if (status === 'active') filter.isActive = true;
  if (status === 'inactive') filter.isActive = false;
  const text = String(q ?? '').trim().slice(0, 100);
  if (text) {
    const rx = new RegExp(escapeRegex(text), 'i');
    filter.$or = [{ email: rx }, { displayName: rx }];
  }
  const [users, total, active] = await Promise.all([
    User.find(filter).sort({ email: 1 }).limit(200).populate('employee', 'firstName lastName employeeNo').lean(),
    User.countDocuments(),
    User.countDocuments({ isActive: true }),
  ]);
  return { users: users.map((u) => toRow(u, viewer)), counts: { total, active, inactive: total - active } };
}

/** One account for the detail page. */
export async function getUserDetail(viewer, userId) {
  requireAdmin(viewer);
  if (!OBJECT_ID_RE.test(String(userId))) throw new NotFoundError('User not found.');
  const user = await User.findById(userId).populate('employee', 'firstName lastName employeeNo').lean();
  if (!user) throw new NotFoundError('User not found.');
  return toRow(user, viewer);
}

/** Employees who do not have a sign-in account yet (for the "link to employee" dropdown). */
export async function getFormOptions(viewer) {
  requireAdmin(viewer);
  const linked = await User.distinct('employee', { employee: { $ne: null } });
  const people = await Employee.find({ _id: { $nin: linked }, status: { $ne: 'exited' } })
    .sort({ firstName: 1, lastName: 1 })
    .select('firstName lastName employeeNo')
    .lean();
  return { employees: people.map((p) => ({ _id: p._id, label: `${p.firstName} ${p.lastName} (${p.employeeNo})` })) };
}

/** Create an account with a random temporary password, shown once. */
export async function createUser(viewer, input, { rounds } = {}) {
  requireAdmin(viewer);
  const { values, errors } = cleanNewUser(input);

  if (values.email && !errors.email && (await User.exists({ email: values.email }))) {
    errors.email = 'An account with this email already exists.';
  }
  if (values.employee && !errors.employee) {
    const employee = await Employee.findOne({ _id: values.employee, status: { $ne: 'exited' } }).select('_id').lean();
    if (!employee) errors.employee = 'Choose an employee from the list.';
    else if (await User.exists({ employee: values.employee })) errors.employee = 'That employee already has a sign-in account.';
  }
  if (Object.keys(errors).length) throw new ValidationError('Please fix the highlighted fields.', errors);

  const temporaryPassword = generateTemporaryPassword();
  const passwordHash = await hashPassword(temporaryPassword, rounds); // slow, so before the transaction

  try {
    return await mongoose.connection.transaction(async (session) => {
      const user = new User({
        email: values.email,
        displayName: values.displayName,
        passwordHash,
        roles: values.roles,
        employee: values.employee || null,
      });
      await user.save({ session });
      await log({
        actor: viewer,
        action: 'user.create',
        entity: 'User',
        entityId: user._id,
        after: { email: user.email, displayName: user.displayName, roles: user.roles, employee: user.employee },
        session,
      });
      return { user: { _id: user._id, email: user.email }, temporaryPassword };
    });
  } catch (err) {
    if (err?.code === 11000) {
      throw new ValidationError('Please fix the highlighted fields.', { email: 'An account with this email already exists.' });
    }
    throw err;
  }
}

/** Replace a user's roles. Guards against locking everyone out. */
export async function changeRoles(viewer, userId, input) {
  requireAdmin(viewer);
  const user = await loadUserOrThrow(userId);

  const roles = normalizeRoles(input?.roles);
  if (roles.length === 0) throw new ValidationError('Choose at least one role.');
  if (roles.includes('employee') && !user.employee) {
    throw new ValidationError('The Employee role needs a linked employee record, and this account has none.');
  }

  const before = ROLE_KEYS.filter((role) => user.roles.includes(role));
  if (before.join() === roles.join()) return { changed: false, roles };

  if (before.includes('admin') && !roles.includes('admin')) {
    if (String(user._id) === String(viewer._id)) throw new ValidationError('You cannot remove your own administrator role.');
    if (user.isActive && (await otherActiveAdmins(user._id)) === 0) {
      throw new ValidationError('This is the last active administrator. Make someone else an administrator first.');
    }
  }

  await mongoose.connection.transaction(async (session) => {
    const doc = await User.findById(userId).session(session);
    doc.roles = roles;
    await doc.save({ session });
    await log({
      actor: viewer,
      action: 'user.roles_change',
      entity: 'User',
      entityId: doc._id,
      before: { roles: before },
      after: { roles },
      session,
    });
  });
  return { changed: true, roles };
}

/** Deactivate (active = false) or reactivate (active = true) an account. A reason is required. */
export async function setActive(viewer, userId, active, reason) {
  requireAdmin(viewer);
  const user = await loadUserOrThrow(userId);

  if (user.isActive === active) {
    throw new ValidationError(active ? 'This account is already active.' : 'This account is already deactivated.');
  }
  const cleanReason = str(reason);
  if (!cleanReason) throw new ValidationError(`A reason is required to ${active ? 'reactivate' : 'deactivate'} an account.`);

  if (!active) {
    if (String(user._id) === String(viewer._id)) throw new ValidationError('You cannot deactivate your own account.');
    if (user.roles.includes('admin') && (await otherActiveAdmins(user._id)) === 0) {
      throw new ValidationError('This is the last active administrator. Make someone else an administrator first.');
    }
  }

  await mongoose.connection.transaction(async (session) => {
    const doc = await User.findById(userId).session(session);
    doc.isActive = active;
    await doc.save({ session });
    await log({
      actor: viewer,
      action: active ? 'user.reactivate' : 'user.deactivate',
      entity: 'User',
      entityId: doc._id,
      before: { isActive: !active },
      after: { isActive: active },
      reason: cleanReason,
      session,
    });
  });
  return { isActive: active, email: user.email };
}

export const userAdminService = { listUsers, getUserDetail, getFormOptions, createUser, changeRoles, setActive, cleanNewUser, normalizeRoles };