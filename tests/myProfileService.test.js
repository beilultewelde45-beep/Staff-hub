import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { startDb, stopDb, clearDb } from './helpers/db.js';
import { Department } from '../models/Department.js';
import { Employee } from '../models/Employee.js';
import { AuditLog } from '../models/AuditLog.js';
import { getMyProfile, updateMyContact } from '../services/myProfileService.js';

before(startDb);
after(stopDb);

let sales;
let grace;
let sarah;
let graceUser; // what req.user looks like for Grace
let adminUser; // an administrator: no employee record

beforeEach(async () => {
  await clearDb();
  sales = await Department.create({ name: 'Sales' });
  sarah = await Employee.create({ firstName: 'Sarah', lastName: 'Achieng', phone: '0700000001' });
  grace = await Employee.create({
    firstName: 'Grace',
    lastName: 'Namuli',
    department: sales._id,
    jobTitle: 'Sales Executive',
    workEmail: 'grace@staffhub.test',
    manager: sarah._id,
    phone: '0700000002',
    personalEmail: 'grace.home@example.com',
    address: 'Ntinda',
    emergencyContact: { name: 'Mum', phone: '0700000009', relation: 'Mother' },
  });
  graceUser = { _id: new mongoose.Types.ObjectId(), roles: ['employee'], employee: grace._id };
  adminUser = { _id: new mongoose.Types.ObjectId(), roles: ['admin'], employee: null };
});

const fullForm = (extra = {}) => ({
  phone: '0700000002',
  personalEmail: 'grace.home@example.com',
  address: 'Ntinda',
  emergencyName: 'Mum',
  emergencyPhone: '0700000009',
  emergencyRelation: 'Mother',
  ...extra,
});

describe('getMyProfile', () => {
  test('returns the signed-in employee\'s own full profile and the form values', async () => {
    const { profile, values } = await getMyProfile(graceUser);
    assert.equal(profile.fullName, 'Grace Namuli');
    assert.equal(profile.access, 'full');
    assert.equal(profile.department.name, 'Sales');
    assert.deepEqual(values, fullForm());
  });

  test('an account with no employee record gets "not found"', async () => {
    await assert.rejects(() => getMyProfile(adminUser), { name: 'NotFoundError' });
    await assert.rejects(() => updateMyContact(adminUser, fullForm()), { name: 'NotFoundError' });
  });
});

describe('updateMyContact', () => {
  test('saves the new details (trimmed) and writes an audit entry with before/after', async () => {
    const r = await updateMyContact(graceUser, fullForm({ phone: ' +256 700 111 222 ', address: 'Bukoto', personalEmail: ' Grace.New@Example.com ' }));
    assert.equal(r.changed, true);
    assert.deepEqual(r.changedFields.sort(), ['address', 'personalEmail', 'phone']);

    const saved = await Employee.findById(grace._id).lean();
    assert.equal(saved.phone, '+256 700 111 222');
    assert.equal(saved.address, 'Bukoto');
    assert.equal(saved.personalEmail, 'grace.new@example.com');

    const [row] = await AuditLog.find({ action: 'employee.update_contact' }).lean();
    assert.equal(String(row.actor), String(graceUser._id));
    assert.equal(row.before.phone, '0700000002');
    assert.equal(row.after.phone, '+256 700 111 222');
  });

  test('saving the same details changes nothing and writes no audit row', async () => {
    const r = await updateMyContact(graceUser, fullForm());
    assert.equal(r.changed, false);
    assert.equal(await AuditLog.countDocuments(), 0);
  });

  test('a field can be cleared by leaving it empty', async () => {
    await updateMyContact(graceUser, fullForm({ address: '', emergencyName: '' }));
    const saved = await Employee.findById(grace._id).lean();
    assert.equal(saved.address, '');
    assert.equal(saved.emergencyContact.name, '');
    assert.equal(saved.emergencyContact.phone, '0700000009');
  });

  test('bad details are refused field by field and nothing is saved', async () => {
    await assert.rejects(
      () => updateMyContact(graceUser, fullForm({ phone: 'abc', personalEmail: 'nope', address: 'x'.repeat(201) })),
      (err) => err.name === 'ValidationError' && ['phone', 'personalEmail', 'address'].every((k) => err.details[k]),
    );
    assert.equal((await Employee.findById(grace._id).lean()).phone, '0700000002');
    assert.equal(await AuditLog.countDocuments(), 0);
  });

  test('WHITELIST: name, job, department, manager, status and email in the request are ignored (BR-A2)', async () => {
    await updateMyContact(
      graceUser,
      fullForm({
        phone: '0700999999',
        firstName: 'Hacked',
        lastName: 'Hacked',
        jobTitle: 'CEO',
        department: String(new mongoose.Types.ObjectId()),
        manager: String(grace._id),
        status: 'exited',
        workEmail: 'hacked@example.com',
        employeeNo: 'HACK-1',
        hireDate: '1999-01-01',
      }),
    );
    const saved = await Employee.findById(grace._id).lean();
    assert.equal(saved.phone, '0700999999'); // the allowed field changed
    assert.equal(saved.firstName, 'Grace');
    assert.equal(saved.lastName, 'Namuli');
    assert.equal(saved.jobTitle, 'Sales Executive');
    assert.equal(String(saved.department), String(sales._id));
    assert.equal(String(saved.manager), String(sarah._id));
    assert.equal(saved.status, 'active');
    assert.equal(saved.workEmail, 'grace@staffhub.test');
    assert.equal(saved.employeeNo, grace.employeeNo);
  });

  test('a request can only ever change the signed-in user\'s own record', async () => {
    await updateMyContact(graceUser, fullForm({ phone: '0700555555', employee: String(sarah._id), id: String(sarah._id), _id: String(sarah._id) }));
    assert.equal((await Employee.findById(grace._id).lean()).phone, '0700555555');
    assert.equal((await Employee.findById(sarah._id).lean()).phone, '0700000001'); // untouched
  });
});