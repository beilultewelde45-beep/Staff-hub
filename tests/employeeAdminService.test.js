import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { startDb, stopDb, clearDb } from './helpers/db.js';
import { Department } from '../models/Department.js';
import { WorkSchedule } from '../models/WorkSchedule.js';
import { Employee } from '../models/Employee.js';
import { User } from '../models/User.js';
import { AuditLog } from '../models/AuditLog.js';
import { createEmployee, updateEmployee, getEmployeeForEdit, getFormOptions } from '../services/employeeAdminService.js';

before(startDb);
after(stopDb);

const FAST = { rounds: 4 }; // quick password hashing in tests
const as = (roles) => ({ _id: new mongoose.Types.ObjectId(), roles, employee: null });
const hr = as(['hr', 'employee']);

let sales;
let finance;
let schedule;
let boss;

const form = (extra = {}) => ({
  firstName: 'Joan',
  lastName: 'Auma',
  department: String(sales._id),
  jobTitle: 'Sales Executive',
  schedule: String(schedule._id),
  hireDate: '2026-12-01',
  ...extra,
});

beforeEach(async () => {
  await clearDb();
  sales = await Department.create({ name: 'Sales' });
  finance = await Department.create({ name: 'Finance' });
  schedule = await WorkSchedule.create({ name: 'Standard' });
  boss = await Employee.create({ firstName: 'Sarah', lastName: 'Achieng', workEmail: 'sarah@staffhub.test' });
});

describe('createEmployee', () => {
  test('creates an active, numbered employee and writes an audit entry', async () => {
    const r = await createEmployee(hr, form({ manager: String(boss._id), phone: '+256 700 000 111' }), FAST);
    assert.equal(r.employee.employeeNo, 'SH-0002'); // Sarah in the fixture is SH-0001
    assert.equal(r.employee.fullName, 'Joan Auma');
    assert.equal(r.user, null);
    assert.equal(r.temporaryPassword, null);

    const saved = await Employee.findById(r.employee._id).lean();
    assert.equal(saved.status, 'active');
    assert.equal(String(saved.manager), String(boss._id));
    assert.equal(saved.hireDate.toISOString(), '2026-11-30T21:00:00.000Z'); // midnight Kampala = 21:00 UTC

    const [row] = await AuditLog.find({ action: 'employee.create' }).lean();
    assert.equal(String(row.actor), String(hr._id));
    assert.equal(row.after.firstName, 'Joan');
    assert.equal(await User.countDocuments(), 0);
  });

  test('with "create sign-in": a linked user with ONLY the employee role and a working temporary password', async () => {
    const r = await createEmployee(hr, form({ workEmail: ' Joan@Staffhub.test ', createLogin: 'on' }), FAST);
    assert.ok(r.temporaryPassword.length >= 10);
    assert.equal(r.user.email, 'joan@staffhub.test');

    const user = await User.findOne({ email: 'joan@staffhub.test' }).select('+passwordHash');
    assert.deepEqual([...user.roles], ['employee']);
    assert.equal(String(user.employee), String(r.employee._id));
    assert.equal(user.displayName, 'Joan Auma');
    assert.equal(await user.checkPassword(r.temporaryPassword), true);

    const actions = (await AuditLog.find().lean()).map((a) => a.action).sort();
    assert.deepEqual(actions, ['employee.create', 'user.create']);
    const everything = JSON.stringify(await AuditLog.find().lean());
    assert.ok(!everything.includes(user.passwordHash), 'password hash must never reach the audit log');
    assert.ok(!everything.includes(r.temporaryPassword), 'temporary password must never reach the audit log');
  });

  test('only HR may create employees', async () => {
    for (const roles of [['admin'], ['manager', 'employee'], ['payroll', 'employee'], ['recruiter', 'employee'], ['employee']]) {
      await assert.rejects(() => createEmployee(as(roles), form(), FAST), { name: 'ForbiddenError' });
    }
    assert.equal(await Employee.countDocuments(), 1); // just Sarah
  });

  test('missing required fields: one message per field, nothing saved (T-G1)', async () => {
    await assert.rejects(
      () => createEmployee(hr, {}, FAST),
      (err) =>
        err.name === 'ValidationError' &&
        Object.keys(err.details).sort().join() === 'department,firstName,hireDate,jobTitle,lastName,schedule',
    );
    assert.equal(await Employee.countDocuments(), 1);
  });

  test('bad email, phone, date and ids are refused', async () => {
    await assert.rejects(
      () => createEmployee(hr, form({ personalEmail: 'nope', phone: 'abc', hireDate: '2026-02-31', manager: 'zzz' }), FAST),
      (err) => ['personalEmail', 'phone', 'hireDate', 'manager'].every((k) => err.details[k]),
    );
    assert.equal(await Employee.countDocuments(), 1);
  });

  test('a department, schedule or manager that does not exist is refused', async () => {
    const ghost = String(new mongoose.Types.ObjectId());
    await assert.rejects(
      () => createEmployee(hr, form({ department: ghost, schedule: ghost, manager: ghost }), FAST),
      (err) => ['department', 'schedule', 'manager'].every((k) => err.details[k]),
    );
  });

  test('a work email already used by another employee is refused', async () => {
    await assert.rejects(
      () => createEmployee(hr, form({ workEmail: 'SARAH@staffhub.test' }), FAST),
      (err) => Boolean(err.details.workEmail),
    );
  });

  test('"create sign-in" needs a work email, and the email must not already have an account', async () => {
    await assert.rejects(() => createEmployee(hr, form({ createLogin: 'on' }), FAST), (err) => Boolean(err.details.workEmail));
    await User.create({ email: 'taken@staffhub.test', displayName: 'Taken', passwordHash: 'x', roles: ['employee'] });
    await assert.rejects(
      () => createEmployee(hr, form({ workEmail: 'taken@staffhub.test', createLogin: 'on' }), FAST),
      (err) => Boolean(err.details.workEmail),
    );
    assert.equal(await Employee.countDocuments({ firstName: 'Joan' }), 0);
  });
});

describe('updateEmployee', () => {
  let joan;
  beforeEach(async () => {
    joan = (await createEmployee(hr, form({ workEmail: 'joan@staffhub.test', createLogin: 'on' }), FAST)).employee;
    await AuditLog.collection.deleteMany({}); // start each test with a clean audit trail
  });

  test('saves the change and audits before/after', async () => {
    const edit = (await getEmployeeForEdit(hr, joan._id)).values;
    const r = await updateEmployee(hr, joan._id, { ...edit, jobTitle: 'Senior Sales Executive', department: String(finance._id) }, FAST);
    assert.equal(r.changed, true);
    assert.deepEqual(r.changedFields.sort(), ['department', 'jobTitle']);

    const saved = await Employee.findById(joan._id).lean();
    assert.equal(saved.jobTitle, 'Senior Sales Executive');
    assert.equal(String(saved.department), String(finance._id));

    const [row] = await AuditLog.find({ action: 'employee.update' }).lean();
    assert.equal(row.before.jobTitle, 'Sales Executive');
    assert.equal(row.after.jobTitle, 'Senior Sales Executive');
  });

  test('saving the form unchanged writes nothing and no audit row', async () => {
    const edit = (await getEmployeeForEdit(hr, joan._id)).values;
    const r = await updateEmployee(hr, joan._id, edit, FAST);
    assert.equal(r.changed, false);
    assert.equal(await AuditLog.countDocuments(), 0);
  });

  test('changing the name also updates the name on the sign-in account', async () => {
    const edit = (await getEmployeeForEdit(hr, joan._id)).values;
    await updateEmployee(hr, joan._id, { ...edit, lastName: 'Akello' }, FAST);
    const user = await User.findOne({ employee: joan._id }).lean();
    assert.equal(user.displayName, 'Joan Akello');
  });

  test('status and employeeNo cannot be changed from the form', async () => {
    const edit = (await getEmployeeForEdit(hr, joan._id)).values;
    await updateEmployee(hr, joan._id, { ...edit, jobTitle: 'Lead', status: 'exited', employeeNo: 'HACK-1' }, FAST);
    const saved = await Employee.findById(joan._id).lean();
    assert.equal(saved.status, 'active');
    assert.equal(saved.employeeNo, joan.employeeNo);
  });

  test('nobody can be their own manager, and two people cannot manage each other', async () => {
    const edit = (await getEmployeeForEdit(hr, joan._id)).values;
    await assert.rejects(() => updateEmployee(hr, joan._id, { ...edit, manager: String(joan._id) }, FAST), (e) => Boolean(e.details.manager));

    await Employee.updateOne({ _id: boss._id }, { manager: joan._id }); // Sarah reports to Joan
    await assert.rejects(() => updateEmployee(hr, joan._id, { ...edit, manager: String(boss._id) }, FAST), (e) => Boolean(e.details.manager));
  });

  test('an invalid edit changes nothing', async () => {
    const edit = (await getEmployeeForEdit(hr, joan._id)).values;
    await assert.rejects(() => updateEmployee(hr, joan._id, { ...edit, firstName: '', jobTitle: 'Lead' }, FAST), { name: 'ValidationError' });
    assert.equal((await Employee.findById(joan._id).lean()).jobTitle, 'Sales Executive');
  });

  test('HR can add a sign-in account to an employee who has none; it is not added twice', async () => {
    const sarah = (await getEmployeeForEdit(hr, boss._id)).values;
    const r = await updateEmployee(hr, boss._id, { ...sarah, department: String(sales._id), jobTitle: 'Sales Manager', schedule: String(schedule._id), hireDate: '2021-09-01', createLogin: 'on' }, FAST);
    assert.equal(r.user.email, 'sarah@staffhub.test');
    assert.ok(r.temporaryPassword);
    const again = await updateEmployee(hr, boss._id, { ...(await getEmployeeForEdit(hr, boss._id)).values, createLogin: 'on' }, FAST);
    assert.equal(again.user, null);
    assert.equal(await User.countDocuments({ employee: boss._id }), 1);
  });

  test('only HR may edit; unknown or malformed ids are "not found"', async () => {
    const edit = (await getEmployeeForEdit(hr, joan._id)).values;
    for (const roles of [['admin'], ['manager', 'employee'], ['payroll', 'employee']]) {
      await assert.rejects(() => updateEmployee(as(roles), joan._id, edit, FAST), { name: 'ForbiddenError' });
      await assert.rejects(() => getEmployeeForEdit(as(roles), joan._id), { name: 'ForbiddenError' });
    }
    await assert.rejects(() => updateEmployee(hr, new mongoose.Types.ObjectId(), edit, FAST), { name: 'NotFoundError' });
    await assert.rejects(() => updateEmployee(hr, 'not-an-id', edit, FAST), { name: 'NotFoundError' });
  });
});

describe('form helpers', () => {
  test('getEmployeeForEdit pre-fills values, including the hire date as YYYY-MM-DD', async () => {
    const { employee } = await createEmployee(hr, form({ emergencyName: 'Mum', emergencyPhone: '0700000009' }), FAST);
    const e = await getEmployeeForEdit(hr, employee._id);
    assert.equal(e.values.hireDate, '2026-12-01');
    assert.equal(e.values.emergencyName, 'Mum');
    assert.equal(e.hasLogin, false);
  });

  test('getFormOptions never offers the person as their own manager, and is HR-only', async () => {
    const opts = await getFormOptions(hr, { excludeId: boss._id });
    assert.equal(opts.managers.length, 0);
    assert.equal(opts.departments.length, 2);
    assert.equal(opts.schedules.length, 1);
    await assert.rejects(() => getFormOptions(as(['payroll'])), { name: 'ForbiddenError' });
  });
});