import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startDb, stopDb, clearDb } from './helpers/db.js';
import { Department } from '../models/Department.js';
import { Employee } from '../models/Employee.js';
import { getProfile, listEmployees } from '../services/employeeService.js';

before(startDb);
after(stopDb);

// A "viewer" is just what req.user holds: roles + the id of their own Employee record.
const as = (roles, employee = null) => ({ roles, employee });

let sales;
let finance;
let boss; // Sarah, manager of Sales
let grace; // reports to Sarah
let daniel; // Finance, not in Sarah's team
let florence; // HR

beforeEach(async () => {
  await clearDb();
  sales = await Department.create({ name: 'Sales' });
  finance = await Department.create({ name: 'Finance' });
  boss = await Employee.create({
    firstName: 'Sarah', lastName: 'Achieng', department: sales._id, jobTitle: 'Sales Manager',
    workEmail: 'sarah@staffhub.test', phone: '0700000001',
  });
  grace = await Employee.create({
    firstName: 'Grace', lastName: 'Namuli', department: sales._id, jobTitle: 'Sales Executive',
    workEmail: 'grace@staffhub.test', phone: '0700000002', manager: boss._id,
    personalEmail: 'grace.home@example.com', address: 'Ntinda, Kampala',
    emergencyContact: { name: 'Mum', phone: '0700000009', relation: 'Mother' },
  });
  daniel = await Employee.create({
    firstName: 'Daniel', lastName: 'Okello', department: finance._id, jobTitle: 'Payroll Officer',
    workEmail: 'daniel@staffhub.test', phone: '0700000003', personalEmail: 'daniel.home@example.com', address: 'Bugolobi',
  });
  florence = await Employee.create({
    firstName: 'Florence', lastName: 'Kato', department: finance._id, jobTitle: 'HR Manager',
    workEmail: 'florence@staffhub.test',
  });
});

describe('getProfile: who sees what (T-A3, T-A4)', () => {
  test('an employee sees ALL of their own profile', async () => {
    const p = await getProfile(as(['employee'], grace._id), grace._id);
    assert.equal(p.access, 'full');
    assert.equal(p.fullName, 'Grace Namuli');
    assert.equal(p.personalEmail, 'grace.home@example.com');
    assert.equal(p.address, 'Ntinda, Kampala');
    assert.equal(p.emergencyContact.name, 'Mum');
    assert.equal(p.department.name, 'Sales');
  });

  test("an employee cannot open someone else's profile", async () => {
    await assert.rejects(() => getProfile(as(['employee'], grace._id), daniel._id), { name: 'ForbiddenError' });
  });

  test('a manager sees a team member, but not private contact details', async () => {
    const p = await getProfile(as(['manager', 'employee'], boss._id), grace._id);
    assert.equal(p.access, 'team');
    assert.equal(p.jobTitle, 'Sales Executive');
    assert.equal(p.phone, '0700000002');
    assert.equal(p.workEmail, 'grace@staffhub.test');
    for (const hidden of ['personalEmail', 'address', 'emergencyContact', 'hireDate']) {
      assert.equal(hidden in p, false, `${hidden} must be hidden from a manager`);
    }
  });

  test('a manager cannot open someone outside their team', async () => {
    await assert.rejects(() => getProfile(as(['manager', 'employee'], boss._id), daniel._id), { name: 'ForbiddenError' });
  });

  test('HR sees everything about anyone', async () => {
    const p = await getProfile(as(['hr', 'employee'], florence._id), daniel._id);
    assert.equal(p.access, 'full');
    assert.equal(p.personalEmail, 'daniel.home@example.com');
    assert.equal(p.address, 'Bugolobi');
  });

  test('payroll and admin see staff details but not private contact details', async () => {
    for (const roles of [['payroll', 'employee'], ['admin']]) {
      const p = await getProfile(as(roles), grace._id);
      assert.equal(p.access, 'staff');
      assert.equal(p.jobTitle, 'Sales Executive');
      assert.equal('personalEmail' in p, false);
      assert.equal('address' in p, false);
    }
  });

  test('an asset officer sees only name, number and department', async () => {
    const p = await getProfile(as(['asset', 'employee']), grace._id);
    assert.equal(p.access, 'basic');
    assert.equal(p.firstName, 'Grace');
    assert.equal(p.department.name, 'Sales');
    assert.equal('phone' in p, false);
    assert.equal('workEmail' in p, false);
  });

  test('a recruiter has no access to employee profiles', async () => {
    await assert.rejects(() => getProfile(as(['recruiter']), grace._id), { name: 'ForbiddenError' });
  });

  test('a manager with no employee record cannot see anyone as "team"', async () => {
    await assert.rejects(() => getProfile(as(['manager']), grace._id), { name: 'ForbiddenError' });
  });

  test('bad or unknown ids give "not found"', async () => {
    await assert.rejects(() => getProfile(as(['hr']), 'not-an-id'), { name: 'NotFoundError' });
    await assert.rejects(() => getProfile(as(['hr']), '64b7f0f0f0f0f0f0f0f0f0f0'), { name: 'NotFoundError' });
  });
});

describe('listEmployees: scoping, search, filters, paging', () => {
  test('HR sees everyone', async () => {
    const r = await listEmployees(as(['hr'], florence._id));
    assert.equal(r.total, 4);
    assert.equal(r.access, 'full');
  });

  test('a manager sees ONLY their own team', async () => {
    const r = await listEmployees(as(['manager', 'employee'], boss._id));
    assert.equal(r.total, 1);
    assert.equal(r.employees[0].firstName, 'Grace');
    assert.equal('personalEmail' in r.employees[0], false);
    assert.equal('address' in r.employees[0], false);
  });

  test('a manager with no employee record gets an empty list, not everyone', async () => {
    const r = await listEmployees(as(['manager']));
    assert.equal(r.total, 0);
  });

  test('a plain employee cannot list employees', async () => {
    await assert.rejects(() => listEmployees(as(['employee'], grace._id)), { name: 'ForbiddenError' });
  });

  test('list rows are trimmed per role', async () => {
    const payroll = await listEmployees(as(['payroll']));
    assert.equal(payroll.total, 4);
    assert.ok(payroll.employees.every((e) => !('address' in e) && !('personalEmail' in e)));

    const asset = await listEmployees(as(['asset']));
    assert.ok(asset.employees.every((e) => !('phone' in e) && !('workEmail' in e)));
  });

  test('search matches name, number or email, ignoring case', async () => {
    assert.equal((await listEmployees(as(['hr']), { q: 'GRACE' })).total, 1);
    assert.equal((await listEmployees(as(['hr']), { q: 'sh-0003' })).employees[0].firstName, 'Daniel');
    assert.equal((await listEmployees(as(['hr']), { q: 'florence@' })).total, 1);
  });

  test('special characters in the search box are treated as plain text', async () => {
    assert.equal((await listEmployees(as(['hr']), { q: '.*' })).total, 0);
  });

  test('filters by department and by status; unknown status is ignored', async () => {
    assert.equal((await listEmployees(as(['hr']), { department: String(sales._id) })).total, 2);
    await Employee.updateOne({ _id: daniel._id }, { status: 'exited' });
    assert.equal((await listEmployees(as(['hr']), { status: 'exited' })).total, 1);
    assert.equal((await listEmployees(as(['hr']), { status: 'hacker' })).total, 4);
  });

  test('paging: 25 employees, 10 per page', async () => {
    for (let i = 0; i < 21; i += 1) await Employee.create({ firstName: `Extra${i}`, lastName: 'Staff' });
    const r = await listEmployees(as(['hr']), { page: 3, pageSize: 10 });
    assert.equal(r.total, 25);
    assert.equal(r.pages, 3);
    assert.equal(r.employees.length, 5);
  });
});