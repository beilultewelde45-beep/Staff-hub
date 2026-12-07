import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { Employee } from '../models/Employee.js';
import { Department } from '../models/Department.js';
import { WorkSchedule } from '../models/WorkSchedule.js';
import { User } from '../models/User.js';
import { hasAnyRole } from '../config/roles.js';
import { ForbiddenError, NotFoundError, ValidationError } from '../utils/errors.js';
import { hashPassword } from '../utils/password.js';
import { fmt, isDateKey, startOfDayKampala } from '../utils/time.js';
import { log } from './auditService.js';

// HR creates and edits employee records (E-04). Reading is in employeeService.js.
// Every rule lives here, not in the route, so it can be tested without a browser.

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE = /^\+?[0-9 ()-]{7,20}$/;
const OBJECT_ID_RE = /^[0-9a-fA-F]{24}$/;

// Every field on the employee form, as a plain string (what a browser sends).
const FORM_KEYS = [
  'firstName', 'lastName', 'otherNames', 'personalEmail', 'phone', 'address',
  'workEmail', 'department', 'jobTitle', 'manager', 'schedule', 'hireDate',
  'emergencyName', 'emergencyPhone', 'emergencyRelation',
];
export const EMPTY_FORM = Object.freeze({ ...Object.fromEntries(FORM_KEYS.map((k) => [k, ''])), createLogin: '' });

function requireHr(viewer) {
  if (!hasAnyRole(viewer, ['hr'])) throw new ForbiddenError();
}

const str = (value) => (typeof value === 'string' ? value.trim() : '');

/** Check the form input. Returns clean strings plus a map of field -> error message. */
export function cleanInput(input = {}) {
  const errors = {};
  const values = {};

  const text = (key, label, { required = false, max = 100 } = {}) => {
    const v = str(input[key]);
    if (required && !v) errors[key] = `${label} is required.`;
    else if (v.length > max) errors[key] = `${label} is too long (max ${max} characters).`;
    values[key] = v;
  };
  const email = (key, label) => {
    const v = str(input[key]).toLowerCase();
    if (v && (!EMAIL_RE.test(v) || v.length > 120)) errors[key] = `${label} is not a valid email address.`;
    values[key] = v;
  };
  const phone = (key, label) => {
    const v = str(input[key]);
    if (v && !PHONE_RE.test(v)) errors[key] = `${label} is not valid (use digits, +, spaces, brackets or dashes).`;
    values[key] = v;
  };
  const choice = (key, label, required) => {
    const v = str(input[key]);
    if (!v) {
      if (required) errors[key] = `Choose a ${label}.`;
    } else if (!OBJECT_ID_RE.test(v)) errors[key] = `Choose a valid ${label}.`;
    values[key] = v;
  };

  text('firstName', 'First name', { required: true, max: 60 });
  text('lastName', 'Last name', { required: true, max: 60 });
  text('otherNames', 'Other names');
  email('personalEmail', 'Personal email');
  phone('phone', 'Phone');
  text('address', 'Address', { max: 200 });
  email('workEmail', 'Work email');
  choice('department', 'department', true);
  text('jobTitle', 'Job title', { required: true });
  choice('manager', 'manager', false);
  choice('schedule', 'work schedule', true);
  text('emergencyName', 'Emergency contact name');
  phone('emergencyPhone', 'Emergency contact phone');
  text('emergencyRelation', 'Relationship', { max: 50 });

  const hire = str(input.hireDate);
  if (!hire) errors.hireDate = 'Hire date is required.';
  else if (!isDateKey(hire) || hire < '1970-01-01' || hire > '2100-12-31') errors.hireDate = 'Hire date must be a real date.';
  values.hireDate = hire;

  const createLogin = ['on', 'true', '1'].includes(str(input.createLogin));
  if (createLogin && !values.workEmail && !errors.workEmail) {
    errors.workEmail = 'A work email is needed to create a sign-in account.';
  }
  return { values, errors, createLogin };
}

/** Would making `managerId` the manager of `employeeId` create a loop (A manages B manages A)? */
async function wouldCreateCycle(employeeId, managerId) {
  const target = String(employeeId);
  let current = String(managerId);
  for (let depth = 0; depth < 50; depth += 1) {
    if (current === target) return true;
    const row = await Employee.findById(current).select('manager').lean();
    if (!row?.manager) return false;
    current = String(row.manager);
  }
  return true; // an absurdly long chain: refuse rather than loop forever
}

/** Checks that need the database: do the chosen records exist, is the email free? */
async function checkReferences(values, errors, { createLogin, excludeId } = {}) {
  if (values.department && !errors.department && !(await Department.exists({ _id: values.department }))) {
    errors.department = 'Choose a department from the list.';
  }
  if (values.schedule && !errors.schedule && !(await WorkSchedule.exists({ _id: values.schedule }))) {
    errors.schedule = 'Choose a work schedule from the list.';
  }
  if (values.manager && !errors.manager) {
    if (!(await Employee.exists({ _id: values.manager, status: { $ne: 'exited' } }))) {
      errors.manager = 'Choose a manager from the list.';
    } else if (excludeId && (await wouldCreateCycle(excludeId, values.manager))) {
      errors.manager = 'That would create a reporting loop (nobody can manage themselves, directly or indirectly).';
    }
  }
  if (values.workEmail && !errors.workEmail) {
    const filter = { workEmail: values.workEmail };
    if (excludeId) filter._id = { $ne: excludeId };
    if (await Employee.exists(filter)) errors.workEmail = 'Another employee already has this work email.';
    else if (createLogin && (await User.exists({ email: values.workEmail }))) {
      errors.workEmail = 'A sign-in account with this email already exists.';
    }
  }
}

const refId = (value) => (value ? String(value._id ?? value) : '');

/** An employee (document or plain object) as the same flat strings the form uses. */
function flatten(e) {
  return {
    firstName: e.firstName ?? '',
    lastName: e.lastName ?? '',
    otherNames: e.otherNames ?? '',
    personalEmail: e.personalEmail ?? '',
    phone: e.phone ?? '',
    address: e.address ?? '',
    workEmail: e.workEmail ?? '',
    department: refId(e.department),
    jobTitle: e.jobTitle ?? '',
    manager: refId(e.manager),
    schedule: refId(e.schedule),
    hireDate: e.hireDate ? fmt(e.hireDate, 'YYYY-MM-DD') : '',
    emergencyName: e.emergencyContact?.name ?? '',
    emergencyPhone: e.emergencyContact?.phone ?? '',
    emergencyRelation: e.emergencyContact?.relation ?? '',
  };
}

const snapshot = (e) => ({ employeeNo: e.employeeNo, status: e.status, ...flatten(e) });

/** Form strings -> the shape the Employee model stores. */
function toFields(v) {
  return {
    firstName: v.firstName,
    lastName: v.lastName,
    otherNames: v.otherNames,
    personalEmail: v.personalEmail,
    phone: v.phone,
    address: v.address,
    workEmail: v.workEmail,
    department: v.department,
    jobTitle: v.jobTitle,
    manager: v.manager || null,
    schedule: v.schedule,
    hireDate: startOfDayKampala(v.hireDate),
    emergencyContact: { name: v.emergencyName, phone: v.emergencyPhone, relation: v.emergencyRelation },
  };
}

function generateTemporaryPassword() {
  return crypto.randomBytes(9).toString('base64url'); // 12 random characters
}

function toFormError(err) {
  if (err?.code === 11000) {
    return new ValidationError('Please fix the highlighted fields.', { workEmail: 'That email address is already in use.' });
  }
  return err;
}

// A new login always starts with the Employee role only: giving more roles is the administrator's job (E-08).
async function addLogin(session, viewer, employee, values, passwordHash) {
  const user = new User({
    email: values.workEmail,
    displayName: `${values.firstName} ${values.lastName}`,
    passwordHash,
    roles: ['employee'],
    employee: employee._id,
  });
  await user.save({ session });
  await log({
    actor: viewer,
    action: 'user.create',
    entity: 'User',
    entityId: user._id,
    after: { email: user.email, roles: user.roles, employee: employee._id },
    session,
  });
  return user;
}

/** Dropdown lists for the form (HR only). `excludeId` keeps someone from being offered as their own manager. */
export async function getFormOptions(viewer, { excludeId } = {}) {
  requireHr(viewer);
  const managerFilter = { status: { $ne: 'exited' } };
  if (excludeId) managerFilter._id = { $ne: excludeId };
  const [departments, schedules, people] = await Promise.all([
    Department.find().sort({ name: 1 }).lean(),
    WorkSchedule.find().sort({ name: 1 }).lean(),
    Employee.find(managerFilter).sort({ firstName: 1, lastName: 1 }).select('firstName lastName employeeNo').lean(),
  ]);
  return {
    departments,
    schedules,
    managers: people.map((p) => ({ _id: p._id, label: `${p.firstName} ${p.lastName} (${p.employeeNo})` })),
  };
}

/** Department names for the list-page filter. Not sensitive, so any signed-in role may use it. */
export function listDepartments() {
  return Department.find().sort({ name: 1 }).lean();
}

/** HR creates an employee, optionally with a sign-in account. */
export async function createEmployee(viewer, input, { rounds } = {}) {
  requireHr(viewer);
  const { values, errors, createLogin } = cleanInput(input);
  await checkReferences(values, errors, { createLogin });
  if (Object.keys(errors).length) throw new ValidationError('Please fix the highlighted fields.', errors);

  const fields = toFields(values);
  const temporaryPassword = createLogin ? generateTemporaryPassword() : null;
  const passwordHash = temporaryPassword ? await hashPassword(temporaryPassword, rounds) : null; // slow, so before the transaction

  try {
    return await mongoose.connection.transaction(async (session) => {
      const employee = new Employee({ ...fields, status: 'active' });
      employee.$session(session); // lets the employeeNo counter join this transaction
      await employee.save({ session });

      await log({
        actor: viewer,
        action: 'employee.create',
        entity: 'Employee',
        entityId: employee._id,
        after: snapshot(employee),
        session,
      });
      const user = createLogin ? await addLogin(session, viewer, employee, values, passwordHash) : null;

      return {
        employee: { _id: employee._id, employeeNo: employee.employeeNo, fullName: `${employee.firstName} ${employee.lastName}` },
        user: user ? { _id: user._id, email: user.email } : null,
        temporaryPassword,
      };
    });
  } catch (err) {
    throw toFormError(err);
  }
}

/** The values to pre-fill the edit form, plus whether this person already has a sign-in account. */
export async function getEmployeeForEdit(viewer, employeeId) {
  requireHr(viewer);
  if (!OBJECT_ID_RE.test(String(employeeId))) throw new NotFoundError('Employee not found.');
  const employee = await Employee.findById(employeeId).lean();
  if (!employee) throw new NotFoundError('Employee not found.');
  const user = await User.findOne({ employee: employee._id }).select('email').lean();
  return {
    id: String(employee._id),
    employeeNo: employee.employeeNo,
    status: employee.status,
    hasLogin: Boolean(user),
    loginEmail: user?.email ?? '',
    values: { ...EMPTY_FORM, ...flatten(employee) },
  };
}

/** HR edits an employee. Only changed fields are written, and the change is audited. */
export async function updateEmployee(viewer, employeeId, input, { rounds } = {}) {
  requireHr(viewer);
  if (!OBJECT_ID_RE.test(String(employeeId))) throw new NotFoundError('Employee not found.');
  const employee = await Employee.findById(employeeId);
  if (!employee) throw new NotFoundError('Employee not found.');

  const hasLogin = Boolean(await User.exists({ employee: employee._id }));
  const cleaned = cleanInput(input);
  const { values, errors } = cleaned;
  const createLogin = cleaned.createLogin && !hasLogin;
  await checkReferences(values, errors, { createLogin, excludeId: employee._id });
  if (Object.keys(errors).length) throw new ValidationError('Please fix the highlighted fields.', errors);

  const before = snapshot(employee);
  const current = flatten(employee);
  const changedFields = FORM_KEYS.filter((key) => current[key] !== values[key]);
  if (changedFields.length === 0 && !createLogin) return { changed: false, changedFields: [], user: null, temporaryPassword: null };

  const temporaryPassword = createLogin ? generateTemporaryPassword() : null;
  const passwordHash = temporaryPassword ? await hashPassword(temporaryPassword, rounds) : null;

  try {
    return await mongoose.connection.transaction(async (session) => {
      if (changedFields.length) {
        employee.set(toFields(values)); // status and employeeNo are deliberately NOT editable here
        await employee.save({ session });
        if (changedFields.includes('firstName') || changedFields.includes('lastName')) {
          await User.updateOne(
            { employee: employee._id },
            { $set: { displayName: `${values.firstName} ${values.lastName}` } },
            { session },
          );
        }
        await log({
          actor: viewer,
          action: 'employee.update',
          entity: 'Employee',
          entityId: employee._id,
          before,
          after: snapshot(employee),
          session,
        });
      }
      const user = createLogin ? await addLogin(session, viewer, employee, values, passwordHash) : null;
      return { changed: true, changedFields, user: user ? { _id: user._id, email: user.email } : null, temporaryPassword };
    });
  } catch (err) {
    throw toFormError(err);
  }
}

export const employeeAdminService = { createEmployee, updateEmployee, getEmployeeForEdit, getFormOptions, listDepartments, cleanInput };