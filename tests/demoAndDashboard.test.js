import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startDb, stopDb, clearDb } from './helpers/db.js';
import { login, newAgent } from './helpers/http.js';
import { createApp } from '../app.js';
import { Employee } from '../models/Employee.js';
import { LeaveRequest } from '../models/LeaveRequest.js';
import { LeaveBalance } from '../models/LeaveBalance.js';
import { Asset } from '../models/Asset.js';
import { AssetAssignment } from '../models/AssetAssignment.js';
import { Attendance } from '../models/Attendance.js';
import { seedUsers, DEMO_PASSWORD, DEMO_USERS } from '../seed/seed.js';
import { seedEmployees } from '../seed/seedEmployees.js';
import { seedReference } from '../seed/seedReference.js';
import { seedDemo } from '../seed/seedDemo.js';

let app;

before(async () => {
  await startDb();
  await clearDb();
  await seedUsers({ rounds: 4 });
  await seedReference();
  await seedEmployees();
  app = createApp({ sessionSecret: 'test-secret', loginRateLimit: 1000 });
});
after(stopDb);

describe('demo data (H-04)', () => {
  test('creates the demo once and is skipped the second time', async () => {
    const first = await seedDemo();
    assert.equal(first.skipped, false);
    const counts = [await Employee.countDocuments(), await Asset.countDocuments(), await LeaveRequest.countDocuments()];
    assert.equal((await seedDemo()).skipped, true);
    assert.deepEqual([await Employee.countDocuments(), await Asset.countDocuments(), await LeaveRequest.countDocuments()], counts);
    assert.equal(counts[0], 12);
  });

  test('the manager has a team of five, and there is something in every inbox', async () => {
    const sarah = await Employee.findOne({ workEmail: 'manager@staffhub.test' }).lean();
    assert.equal(await Employee.countDocuments({ manager: sarah._id }), 5);
    assert.ok(await LeaveRequest.exists({ status: 'pending_manager' }));
    assert.ok(await LeaveRequest.exists({ status: 'pending_hr' }));
    assert.ok(await Attendance.exists({ status: 'late' }));
  });

  test('balances agree with the leave requests (used = approved days, pending = waiting days)', async () => {
    const requests = await LeaveRequest.find().populate('leaveType').lean();
    for (const r of requests.filter((x) => x.leaveType.annualAllowance !== null)) {
      const year = Number(r.startDate.slice(0, 4));
      const b = await LeaveBalance.findOne({ employee: r.employee, leaveType: r.leaveType._id, year }).lean();
      const same = requests.filter((x) => String(x.employee) === String(r.employee) && String(x.leaveType._id) === String(r.leaveType._id) && x.startDate.startsWith(String(year)));
      const sum = (statuses) => same.filter((x) => statuses.includes(x.status)).reduce((n, x) => n + x.workingDays, 0);
      assert.equal(b.used, sum(['approved']), `used for ${r._id}`);
      assert.equal(b.pending, sum(['pending_manager', 'pending_hr']), `pending for ${r._id}`);
    }
  });

  test('every assigned asset has exactly one open assignment', async () => {
    for (const a of await Asset.find({ status: 'assigned' }).lean()) {
      assert.equal(await AssetAssignment.countDocuments({ asset: a._id, open: true }), 1, a.tag);
    }
    assert.equal(await AssetAssignment.countDocuments({ open: true, asset: { $in: await Asset.find({ status: { $ne: 'assigned' } }).distinct('_id') } }), 0);
  });
});

describe('dashboard (H-01)', () => {
  test('renders for every demo account, with the right widgets', async () => {
    const expect = {
      'admin@staffhub.test': [/Active accounts/],
      'hr@staffhub.test': [/Change requests/, /Organisation today/, /Attendance today/],
      'manager@staffhub.test': [/Leave waiting for you/, /My team today/, /Attendance today/],
      'payroll@staffhub.test': [/Headcount/, /Attendance today/],
      'assets@staffhub.test': [/Assets out/, /Not acknowledged/],
      'employee@staffhub.test': [/Attendance today/, /Annual leave left/, /Assets to acknowledge/],
      'recruiter@staffhub.test': [/Attendance today/],
    };
    for (const { email } of DEMO_USERS) {
      const agent = newAgent(app);
      await login(agent, email, DEMO_PASSWORD);
      const res = await agent.get('/');
      assert.equal(res.status, 200, email);
      for (const re of expect[email]) assert.match(res.text, re, `${email} should see ${re}`);
    }
  });

  test('an employee does not see management counters', async () => {
    const agent = newAgent(app);
    await login(agent, 'employee@staffhub.test', DEMO_PASSWORD);
    const res = await agent.get('/');
    assert.doesNotMatch(res.text, /Organisation today|My team today|Leave waiting for you|Headcount/);
  });
});
