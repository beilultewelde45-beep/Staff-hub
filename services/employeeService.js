import mongoose from 'mongoose';
import '../models/Department.js'; // registers the models that populate() needs
import '../models/WorkSchedule.js';
import { Employee, EMPLOYEE_STATUSES } from '../models/Employee.js';
import { hasAnyRole } from '../config/roles.js';
import { ForbiddenError, NotFoundError } from '../utils/errors.js';

// What each kind of viewer may see. Each level adds to the one before it.
// Salary, bank and ID numbers are NOT here: they live in Compensation (E-03).
const BASIC = ['employeeNo', 'firstName', 'lastName', 'department'];
const TEAM = [...BASIC, 'jobTitle', 'phone', 'workEmail', 'schedule', 'status'];
const STAFF = [...TEAM, 'otherNames', 'manager', 'hireDate', 'lastWorkingDay'];
const FULL = [...STAFF, 'personalEmail', 'address', 'emergencyContact', 'sourceApplication'];

export const FIELDS_FOR = Object.freeze({
  basic: Object.freeze(BASIC),
  team: Object.freeze(TEAM),
  staff: Object.freeze(STAFF),
  full: Object.freeze(FULL),
});

const toId = (value) => (value ? String(value._id ?? value) : null);

/** Is this employee record the viewer's own? */
export function isSelf(viewer, employee) {
  const mine = toId(viewer?.employee);
  return Boolean(mine) && mine === toId(employee._id);
}

/** Does this employee report directly to the viewer? (the viewer's "team") */
export function isTeamMember(viewer, employee) {
  const mine = toId(viewer?.employee);
  const boss = toId(employee.manager);
  return Boolean(mine) && Boolean(boss) && mine === boss;
}

/** How much of ONE employee's profile may this viewer see? null = nothing (BR-A3, BR-A4). */
export function accessLevel(viewer, employee) {
  if (!viewer) return null;
  if (hasAnyRole(viewer, ['hr']) || isSelf(viewer, employee)) return 'full';
  if (hasAnyRole(viewer, ['admin', 'payroll'])) return 'staff';
  if (hasAnyRole(viewer, ['manager']) && isTeamMember(viewer, employee)) return 'team';
  if (hasAnyRole(viewer, ['asset'])) return 'basic';
  return null;
}

/** Which rows (all, or only the team) and how much detail may this viewer get in the LIST? */
function listScope(viewer) {
  if (hasAnyRole(viewer, ['hr'])) return { level: 'full', teamOnly: false };
  if (hasAnyRole(viewer, ['admin', 'payroll'])) return { level: 'staff', teamOnly: false };
  if (hasAnyRole(viewer, ['asset'])) return { level: 'basic', teamOnly: false };
  if (hasAnyRole(viewer, ['manager'])) return { level: 'team', teamOnly: true };
  return null;
}

function pick(source, fields) {
  const out = { _id: source._id };
  for (const field of fields) {
    if (source[field] !== undefined) out[field] = source[field];
  }
  return out;
}

const withFullName = (row) => ({ ...row, fullName: `${row.firstName ?? ''} ${row.lastName ?? ''}`.trim() });

/** One employee's profile, trimmed to what this viewer may see. */
export async function getProfile(viewer, employeeId) {
  if (!mongoose.isValidObjectId(employeeId)) throw new NotFoundError('Employee not found.');

  const employee = await Employee.findById(employeeId)
    .populate('department', 'name')
    .populate('manager', 'firstName lastName employeeNo')
    .populate('schedule', 'name workDays startTime endTime graceMinutes')
    .lean();
  if (!employee) throw new NotFoundError('Employee not found.');

  const level = accessLevel(viewer, employee);
  if (!level) throw new ForbiddenError();

  return { ...withFullName(pick(employee, FIELDS_FOR[level])), access: level };
}

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Employee list with search, filters and paging, scoped to what this viewer may see. */
export async function listEmployees(viewer, { q = '', department, status, page = 1, pageSize = 20 } = {}) {
  const scope = listScope(viewer);
  if (!scope) throw new ForbiddenError();

  const size = Math.min(100, Math.max(1, Number.parseInt(pageSize, 10) || 20));
  const pageNo = Math.max(1, Number.parseInt(page, 10) || 1);
  const empty = { employees: [], total: 0, page: pageNo, pages: 1, pageSize: size, access: scope.level };

  const filter = {};
  if (scope.teamOnly) {
    const mine = toId(viewer.employee);
    if (!mine) return empty; // a manager with no employee record has no team (never "everyone")
    filter.manager = mine;
  }
  if (mongoose.isValidObjectId(department)) filter.department = department;
  if (EMPLOYEE_STATUSES.includes(status)) filter.status = status;

  const text = String(q ?? '').trim().slice(0, 100);
  if (text) {
    const rx = new RegExp(escapeRegex(text), 'i');
    filter.$or = [{ firstName: rx }, { lastName: rx }, { employeeNo: rx }, { workEmail: rx }];
  }

  const [rows, total] = await Promise.all([
    Employee.find(filter)
      .select(FIELDS_FOR[scope.level].join(' '))
      .populate('department', 'name')
      .sort({ employeeNo: 1 })
      .skip((pageNo - 1) * size)
      .limit(size)
      .lean(),
    Employee.countDocuments(filter),
  ]);

  return {
    employees: rows.map(withFullName),
    total,
    page: pageNo,
    pages: Math.max(1, Math.ceil(total / size)),
    pageSize: size,
    access: scope.level,
  };
}

export const employeeService = { getProfile, listEmployees, accessLevel, isSelf, isTeamMember, FIELDS_FOR };