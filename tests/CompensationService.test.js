import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { startDb, stopDb, clearDb } from './helpers/db.js';
import { Employee } from '../models/Employee.js';
import { Compensation } from '../models/Compensation.js';
import { AuditLog } from '../models/AuditLog.js';
import { getFor, update, canViewCompensation } from '../services/compensationService.js';

before(startDb);
after(stopDb);

// A "viewer" is what req.user holds: an id, roles, and the id of their own Employee record.
const as = (roles, employee = null) => ({ _id: new mongoose.Types.ObjectId(), roles, employee });

let boss; // Sarah, manager
let grace; // Sarah's direct report
let daniel; // unrelated employee
let hr;
let payroll;

beforeEach(async () => {
  await clearDb();
  boss = await Employee.create({ firstName: 'Sarah', lastName: 'Achieng' });
  grace = await Employee.create({ firstName: 'Grace', lastName: 'Namuli', manager: boss._id });
  daniel = await Employee.create({ firstName: 'Daniel', lastName: 'Okello' });
  await Compensation.create({
    employee: grace._id,
    basicSalary: 1_800_000,
    allowances: [{ name: 'Transport', amount: 150_000 }],
    bankName: 'Stanbic Bank Uganda',
    bankAccountNo: '9030001106',
  });
  hr = as(['hr', 'employee'], daniel._id);
  payroll = as(['payroll', 'employee'], daniel._id);
});

describe('getFor: who may read pay details (BR-A5, T-A4, T-A5)', () => {
  test('HR can read anyone, including gross pay', async () => {
    const c = await getFor(hr, grace._id);
    assert.equal(c.basicSalary, 1_800_000);
    assert.equal(c.gross, 1_950_000);
    assert.equal(c.bankAccountNo, '9030001106');
    assert.equal(c.access, 'hr');
    assert.equal(c.canEdit, true);
  });

  test('Payroll can read but not edit', async () => {
    const c = await getFor(payroll, grace._id);
    assert.equal(c.basicSalary, 1_800_000);
    assert.equal(c.access, 'payroll');
    assert.equal(c.canEdit, false);
  });

  test('an employee can read their OWN pay details, read-only', async () => {
    const c = await getFor(as(['employee'], grace._id), grace._id);
    assert.equal(c.basicSalary, 1_800_000);
    assert.equal(c.access, 'self');
    assert.equal(c.canEdit, false);
  });

  test("an employee cannot read someone else's pay", async () => {
    await assert.rejects(() => getFor(as(['employee'], daniel._id), grace._id), { name: 'ForbiddenError' });
  });

  test("a manager cannot read even a direct report's pay", async () => {
    await assert.rejects(() => getFor(as(['manager', 'employee'], boss._id), grace._id), { name: 'ForbiddenError' });
  });

  test('admin, asset officer and recruiter cannot read pay details', async () => {
    for (const roles of [['admin'], ['asset', 'employee'], ['recruiter', 'employee']]) {
      await assert.rejects(() => getFor(as(roles, daniel._id), grace._id), { name: 'ForbiddenError' });
    }
  });

  test('permission is checked before existence, so outsiders learn nothing', async () => {
    const unknown = new mongoose.Types.ObjectId();
    await assert.rejects(() => getFor(as(['employee'], daniel._id), unknown), { name: 'ForbiddenError' });
    await assert.rejects(() => getFor(hr, unknown), { name: 'NotFoundError' });
    await assert.rejects(() => getFor(hr, 'not-an-id'), { name: 'NotFoundError' });
  });

  test('an employee with no pay record yet gives null', async () => {
    assert.equal(await getFor(hr, boss._id), null);
  });

  test('canViewCompensation matches the rule without touching the database', () => {
    assert.equal(canViewCompensation(hr, grace._id), true);
    assert.equal(canViewCompensation(payroll, grace._id), true);
    assert.equal(canViewCompensation(as(['employee'], grace._id), grace._id), true);
    assert.equal(canViewCompensation(as(['manager', 'employee'], boss._id), grace._id), false);
    assert.equal(canViewCompensation(as(['admin']), grace._id), false);
  });
});

describe('update: HR only, audited, validated', () => {
  test('HR creates a first record: no reason needed, audit entry written', async () => {
    const r = await update(hr, boss._id, { basicSalary: '4,000,000', bankAccountNo: '1234567890' });
    assert.equal(r.changed, true);
    const saved = await Compensation.findOne({ employee: boss._id }).lean();
    assert.equal(saved.basicSalary, 4_000_000);
    const [row] = await AuditLog.find({ entity: 'Compensation' }).lean();
    assert.equal(row.action, 'compensation.create');
    assert.equal(String(row.actor), String(hr._id));
    assert.equal(row.after.bankAccountNo, '****7890'); // masked in the audit log
  });

  test('changing an existing record needs a reason (BR-G3) and nothing is saved without it', async () => {
    await assert.rejects(() => update(hr, grace._id, { basicSalary: 2_000_000 }, { reason: '   ' }), { name: 'ValidationError' });
    assert.equal((await Compensation.findOne({ employee: grace._id }).lean()).basicSalary, 1_800_000);
    assert.equal(await AuditLog.countDocuments(), 0);
  });

  test('a change with a reason is saved and audited with before/after (T-A6)', async () => {
    const r = await update(hr, grace._id, { basicSalary: 2_000_000, bankAccountNo: '9030009999' }, { reason: 'Annual review' });
    assert.deepEqual(r.changedFields.sort(), ['bankAccountNo', 'basicSalary']);
    const [row] = await AuditLog.find({ entity: 'Compensation' }).lean();
    assert.equal(row.action, 'compensation.update');
    assert.equal(row.reason, 'Annual review');
    assert.equal(row.before.basicSalary, 1_800_000);
    assert.equal(row.after.basicSalary, 2_000_000);
    assert.equal(row.before.bankAccountNo, '****1106');
    assert.equal(row.after.bankAccountNo, '****9999');
  });

  test('only HR may update: payroll, manager, the employee themselves and admin are refused', async () => {
    const attempts = [payroll, as(['manager', 'employee'], boss._id), as(['employee'], grace._id), as(['admin'])];
    for (const viewer of attempts) {
      await assert.rejects(() => update(viewer, grace._id, { basicSalary: 9_999_999 }, { reason: 'x' }), { name: 'ForbiddenError' });
    }
    assert.equal((await Compensation.findOne({ employee: grace._id }).lean()).basicSalary, 1_800_000);
  });

  test('saving identical values changes nothing and writes no audit row', async () => {
    const r = await update(hr, grace._id, { basicSalary: '1800000', bankName: 'Stanbic Bank Uganda' });
    assert.equal(r.changed, false);
    assert.equal(await AuditLog.countDocuments(), 0);
  });

  test('bad money is rejected and nothing is saved', async () => {
    for (const bad of ['1500.5', '-5', 'abc', '']) {
      await assert.rejects(() => update(hr, grace._id, { basicSalary: bad }, { reason: 'x' }), { name: 'ValidationError' });
    }
    await assert.rejects(
      () => update(hr, grace._id, { allowances: [{ name: 'Airtime', amount: '10.5' }] }, { reason: 'x' }),
      { name: 'ValidationError' },
    );
    await assert.rejects(
      () => update(hr, grace._id, { allowances: [{ name: '', amount: '5000' }] }, { reason: 'x' }),
      { name: 'ValidationError' },
    );
    const saved = await Compensation.findOne({ employee: grace._id }).lean();
    assert.equal(saved.basicSalary, 1_800_000);
    assert.equal(saved.allowances.length, 1);
  });

  test('a first record needs a basic salary', async () => {
    await assert.rejects(() => update(hr, boss._id, { bankName: 'Stanbic' }), { name: 'ValidationError' });
    assert.equal(await Compensation.countDocuments({ employee: boss._id }), 0);
  });

  test('blank allowance rows are ignored; allowances can be replaced', async () => {
    await update(hr, grace._id, {
      allowances: [{ name: 'Transport', amount: '200000' }, { name: '', amount: '' }, { name: 'Airtime', amount: '50,000' }],
    }, { reason: 'New allowances' });
    const saved = await Compensation.findOne({ employee: grace._id }).lean();
    assert.deepEqual(saved.allowances.map((a) => [a.name, a.amount]), [['Transport', 200_000], ['Airtime', 50_000]]);
  });

  test('extra fields in the form (employee, roles, _id) are ignored', async () => {
    await update(hr, grace._id, { basicSalary: 2_100_000, employee: daniel._id, _id: new mongoose.Types.ObjectId(), roles: ['admin'] }, { reason: 'Raise' });
    assert.equal(await Compensation.countDocuments({ employee: daniel._id }), 0);
    assert.equal((await Compensation.findOne({ employee: grace._id }).lean()).basicSalary, 2_100_000);
  });

  test('effective date: a real date is accepted, an impossible one is refused', async () => {
    await update(hr, grace._id, { effectiveFrom: '2026-12-01' }, { reason: 'Raise starts December' });
    const saved = await Compensation.findOne({ employee: grace._id }).lean();
    assert.equal(saved.effectiveFrom.toISOString(), '2026-11-30T21:00:00.000Z'); // midnight Kampala = 21:00 UTC
    await assert.rejects(() => update(hr, grace._id, { effectiveFrom: '2026-02-31' }, { reason: 'x' }), { name: 'ValidationError' });
  });

  test('unknown employee gives "not found"', async () => {
    await assert.rejects(() => update(hr, new mongoose.Types.ObjectId(), { basicSalary: 1 }), { name: 'NotFoundError' });
  });
});