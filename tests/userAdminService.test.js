import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { startDb, stopDb, clearDb } from './helpers/db.js';
import { Employee } from '../models/Employee.js';
import { User } from '../models/User.js';
import { AuditLog } from '../models/AuditLog.js';
import {
  listUsers,
  getUserDetail,
  getFormOptions,
  createUser,
  changeRoles,
  setActive,
} from '../services/userAdminService.js';

before(startDb);
after(stopDb);

const FAST = { rounds: 4 };
const viewer = (roles) => ({ _id: new mongoose.Types.ObjectId(), roles, employee: null });

let admin; // the administrator doing the work (a real account, so "self" rules can be tested)
let adminV;
let admin2; // a second active administrator
let graceUser;
let graceEmp;
let joan; // an employee with NO account yet

beforeEach(async () => {
  await clearDb();
  admin = await User.create({ email: 'admin@staffhub.test', displayName: 'System Admin', passwordHash: 'x', roles: ['admin'] });
  admin2 = await User.create({ email: 'admin2@staffhub.test', displayName: 'Second Admin', passwordHash: 'x', roles: ['admin'] });
  graceEmp = await Employee.create({ firstName: 'Grace', lastName: 'Namuli' });
  joan = await Employee.create({ firstName: 'Joan', lastName: 'Auma' });
  graceUser = await User.create({
    email: 'grace@staffhub.test',
    displayName: 'Grace Namuli',
    passwordHash: 'x',
    roles: ['employee'],
    employee: graceEmp._id,
  });
  adminV = { _id: admin._id, roles: ['admin'], employee: null };
});

const newUser = (extra = {}) => ({ email: 'joan@staffhub.test', displayName: 'Joan Auma', roles: ['employee'], employee: String(joan._id), ...extra });

describe('createUser', () => {
  test('creates an account with a working temporary password, a linked employee and an audit entry', async () => {
    const r = await createUser(adminV, newUser({ email: ' Joan@Staffhub.TEST ', roles: ['manager', 'employee'] }), FAST);
    assert.ok(r.temporaryPassword.length >= 10);
    assert.equal(r.user.email, 'joan@staffhub.test');

    const user = await User.findOne({ email: 'joan@staffhub.test' }).select('+passwordHash');
    assert.deepEqual([...user.roles], ['manager', 'employee']);
    assert.equal(String(user.employee), String(joan._id));
    assert.equal(user.isActive, true);
    assert.equal(await user.checkPassword(r.temporaryPassword), true);

    const [entry] = await AuditLog.find({ action: 'user.create' }).lean();
    assert.equal(String(entry.actor), String(admin._id));
    assert.deepEqual(entry.after.roles, ['manager', 'employee']);
    const everything = JSON.stringify(await AuditLog.find().lean());
    assert.ok(!everything.includes(user.passwordHash), 'password hash must never reach the audit log');
    assert.ok(!everything.includes(r.temporaryPassword), 'temporary password must never reach the audit log');
  });

  test('a pure administrator account needs no employee record', async () => {
    await createUser(adminV, { email: 'it@staffhub.test', displayName: 'IT Admin', roles: ['admin'] }, FAST);
    const user = await User.findOne({ email: 'it@staffhub.test' }).lean();
    assert.equal(user.employee, null);
  });

  test('only administrators may create accounts', async () => {
    for (const roles of [['hr', 'employee'], ['manager', 'employee'], ['payroll'], ['employee']]) {
      await assert.rejects(() => createUser(viewer(roles), newUser(), FAST), { name: 'ForbiddenError' });
    }
    assert.equal(await User.countDocuments({ email: 'joan@staffhub.test' }), 0);
  });

  test('missing or bad input is refused field by field and nothing is saved (T-G1)', async () => {
    await assert.rejects(() => createUser(adminV, {}, FAST), (e) => Boolean(e.details.email && e.details.displayName && e.details.roles));
    await assert.rejects(() => createUser(adminV, newUser({ email: 'nope', displayName: 'J', employee: '' }), FAST), (e) => Boolean(e.details.email && e.details.displayName));
    assert.equal(await User.countDocuments(), 3); // admin, admin2 and Grace: nothing was added
  });

  test('a duplicate email is refused, whatever the letter case', async () => {
    await assert.rejects(() => createUser(adminV, newUser({ email: 'GRACE@staffhub.test' }), FAST), (e) => Boolean(e.details.email));
  });

  test('the Employee role needs a linked employee; the link must exist, be free, and not be an ex-employee', async () => {
    await assert.rejects(() => createUser(adminV, newUser({ employee: '' }), FAST), (e) => Boolean(e.details.employee));
    await assert.rejects(() => createUser(adminV, newUser({ employee: String(new mongoose.Types.ObjectId()) }), FAST), (e) => Boolean(e.details.employee));
    await assert.rejects(() => createUser(adminV, newUser({ employee: String(graceEmp._id) }), FAST), (e) => /already has/.test(e.details.employee));
    const gone = await Employee.create({ firstName: 'Gone', lastName: 'Away', status: 'exited' });
    await assert.rejects(() => createUser(adminV, newUser({ employee: String(gone._id) }), FAST), (e) => Boolean(e.details.employee));
  });

  test('made-up role names are ignored (whitelist); only made-up roles means "choose a role"', async () => {
    await createUser(adminV, newUser({ roles: ['employee', 'superuser'] }), FAST);
    assert.deepEqual([...(await User.findOne({ email: 'joan@staffhub.test' })).roles], ['employee']);
    await assert.rejects(() => createUser(adminV, { email: 'x@staffhub.test', displayName: 'Xavier', roles: ['superuser'] }, FAST), (e) => Boolean(e.details.roles));
  });
});

describe('changeRoles', () => {
  test('changes the roles and audits before/after', async () => {
    const r = await changeRoles(adminV, graceUser._id, { roles: ['employee', 'manager'] });
    assert.equal(r.changed, true);
    assert.deepEqual([...(await User.findById(graceUser._id)).roles], ['manager', 'employee']);
    const [entry] = await AuditLog.find({ action: 'user.roles_change' }).lean();
    assert.deepEqual(entry.before.roles, ['employee']);
    assert.deepEqual(entry.after.roles, ['manager', 'employee']);
    assert.equal(String(entry.actor), String(admin._id));
  });

  test('the same roles again change nothing and write no audit row', async () => {
    const r = await changeRoles(adminV, graceUser._id, { roles: 'employee' });
    assert.equal(r.changed, false);
    assert.equal(await AuditLog.countDocuments(), 0);
  });

  test('at least one real role is needed; made-up roles are ignored', async () => {
    await assert.rejects(() => changeRoles(adminV, graceUser._id, { roles: [] }), /at least one role/);
    await assert.rejects(() => changeRoles(adminV, graceUser._id, { roles: ['superuser'] }), /at least one role/);
    await changeRoles(adminV, graceUser._id, { roles: ['employee', 'superuser', 'hr'] });
    assert.deepEqual([...(await User.findById(graceUser._id)).roles], ['hr', 'employee']);
  });

  test('the Employee role cannot be given to an account with no employee record', async () => {
    await assert.rejects(() => changeRoles(adminV, admin2._id, { roles: ['admin', 'employee'] }), /linked employee record/);
  });

  test('an administrator cannot remove their OWN administrator role', async () => {
    await assert.rejects(() => changeRoles(adminV, admin._id, { roles: ['hr'] }), /own administrator role/);
    assert.deepEqual([...(await User.findById(admin._id)).roles], ['admin']);
  });

  test('another administrator can lose the role while someone else remains', async () => {
    await changeRoles(adminV, admin2._id, { roles: ['hr'] });
    assert.deepEqual([...(await User.findById(admin2._id)).roles], ['hr']);
  });

  test('the LAST active administrator can never lose the role', async () => {
    await User.updateOne({ _id: admin2._id }, { isActive: false });
    const stale = viewer(['admin']); // an admin session with no active account behind it
    await assert.rejects(() => changeRoles(stale, admin._id, { roles: ['hr'] }), /last active administrator/);
    assert.deepEqual([...(await User.findById(admin._id)).roles], ['admin']);
  });

  test('only administrators; unknown or malformed ids are "not found"', async () => {
    for (const roles of [['hr', 'employee'], ['manager'], ['employee']]) {
      await assert.rejects(() => changeRoles(viewer(roles), graceUser._id, { roles: ['hr'] }), { name: 'ForbiddenError' });
    }
    await assert.rejects(() => changeRoles(adminV, new mongoose.Types.ObjectId(), { roles: ['hr'] }), { name: 'NotFoundError' });
    await assert.rejects(() => changeRoles(adminV, 'not-an-id', { roles: ['hr'] }), { name: 'NotFoundError' });
  });
});

describe('setActive (deactivate / reactivate)', () => {
  test('deactivating needs a reason; with one the account is switched off and audited', async () => {
    await assert.rejects(() => setActive(adminV, graceUser._id, false, '   '), /reason is required/i);
    assert.equal((await User.findById(graceUser._id)).isActive, true);

    await setActive(adminV, graceUser._id, false, 'Left the company');
    assert.equal((await User.findById(graceUser._id)).isActive, false);
    const [entry] = await AuditLog.find({ action: 'user.deactivate' }).lean();
    assert.equal(entry.reason, 'Left the company');
    assert.equal(entry.before.isActive, true);
    assert.equal(entry.after.isActive, false);
  });

  test('reactivating needs a reason too, and switches the account back on', async () => {
    await setActive(adminV, graceUser._id, false, 'On sabbatical');
    await assert.rejects(() => setActive(adminV, graceUser._id, true, ''), /reason is required/i);
    await setActive(adminV, graceUser._id, true, 'Back from sabbatical');
    assert.equal((await User.findById(graceUser._id)).isActive, true);
    assert.equal(await AuditLog.countDocuments({ action: 'user.reactivate' }), 1);
  });

  test('doing it twice is refused', async () => {
    await assert.rejects(() => setActive(adminV, graceUser._id, true, 'x'), /already active/);
    await setActive(adminV, graceUser._id, false, 'x');
    await assert.rejects(() => setActive(adminV, graceUser._id, false, 'x'), /already deactivated/);
  });

  test('an administrator cannot deactivate their own account', async () => {
    await assert.rejects(() => setActive(adminV, admin._id, false, 'Oops'), /own account/);
    assert.equal((await User.findById(admin._id)).isActive, true);
  });

  test('the LAST active administrator can never be deactivated', async () => {
    await User.updateOne({ _id: admin2._id }, { isActive: false });
    await assert.rejects(() => setActive(viewer(['admin']), admin._id, false, 'x'), /last active administrator/);
    assert.equal((await User.findById(admin._id)).isActive, true);
  });

  test('another administrator can be deactivated while someone else remains', async () => {
    await setActive(adminV, admin2._id, false, 'Left');
    assert.equal((await User.findById(admin2._id)).isActive, false);
  });

  test('only administrators; unknown ids are "not found"', async () => {
    await assert.rejects(() => setActive(viewer(['hr', 'employee']), graceUser._id, false, 'x'), { name: 'ForbiddenError' });
    await assert.rejects(() => setActive(adminV, new mongoose.Types.ObjectId(), false, 'x'), { name: 'NotFoundError' });
  });
});

describe('lists and form options', () => {
  test('listUsers: counts, search, status filter, employee text, "isMe"; admin only', async () => {
    await setActive(adminV, admin2._id, false, 'Left');
    const all = await listUsers(adminV);
    assert.deepEqual([all.counts.total, all.counts.active, all.counts.inactive], [3, 2, 1]);
    assert.equal(all.users.find((u) => u.email === 'admin@staffhub.test').isMe, true);
    const grace = all.users.find((u) => u.email === 'grace@staffhub.test');
    assert.match(grace.employeeText, /Grace Namuli \(SH-/);
    assert.deepEqual(grace.roleLabels, ['Employee']);

    assert.equal((await listUsers(adminV, { q: 'GRACE' })).users.length, 1);
    assert.equal((await listUsers(adminV, { q: '.*' })).users.length, 0); // special characters are plain text
    assert.equal((await listUsers(adminV, { status: 'inactive' })).users.length, 1);
    assert.equal((await listUsers(adminV, { status: 'active' })).users.length, 2);
    await assert.rejects(() => listUsers(viewer(['hr', 'employee'])), { name: 'ForbiddenError' });
  });

  test('getUserDetail returns one account; bad ids are "not found"', async () => {
    const d = await getUserDetail(adminV, graceUser._id);
    assert.equal(d.email, 'grace@staffhub.test');
    assert.equal(d.isMe, false);
    await assert.rejects(() => getUserDetail(adminV, 'not-an-id'), { name: 'NotFoundError' });
  });

  test('getFormOptions lists only employees without an account (and not ex-employees)', async () => {
    await Employee.create({ firstName: 'Gone', lastName: 'Away', status: 'exited' });
    const { employees } = await getFormOptions(adminV);
    assert.deepEqual(employees.map((e) => e.label.split(' (')[0]), ['Joan Auma']);
    await assert.rejects(() => getFormOptions(viewer(['hr'])), { name: 'ForbiddenError' });
  });
});