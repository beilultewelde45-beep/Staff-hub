import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startDb, stopDb, clearDb } from './helpers/db.js';
import { csrfFrom, login, newAgent } from './helpers/http.js';
import { createApp } from '../app.js';
import { Employee } from '../models/Employee.js';
import { Compensation } from '../models/Compensation.js';
import { AuditLog } from '../models/AuditLog.js';
import { seedUsers, DEMO_PASSWORD } from '../seed/seed.js';
import { seedEmployees } from '../seed/seedEmployees.js';

let app;
let grace; // employee@, reports to Sarah, has pay details
let sarah; // manager@
let daniel; // payroll@, NOT in Sarah's team

before(async () => {
  await startDb();
  app = createApp({ sessionSecret: 'test-secret', loginRateLimit: 1000 });
});
after(stopDb);

beforeEach(async () => {
  await clearDb();
  await seedUsers({ rounds: 4 });
  await seedEmployees();
  await Employee.updateOne(
    { workEmail: 'employee@staffhub.test' },
    { personalEmail: 'grace.home@example.com', address: 'Ntinda Road 12' },
  );
  grace = await Employee.findOne({ workEmail: 'employee@staffhub.test' });
  sarah = await Employee.findOne({ workEmail: 'manager@staffhub.test' });
  daniel = await Employee.findOne({ workEmail: 'payroll@staffhub.test' });
});

async function signedIn(email) {
  const agent = newAgent(app);
  const res = await login(agent, email, DEMO_PASSWORD);
  assert.equal(res.status, 302, `${email} should be able to sign in`);
  return agent;
}

describe('profile pages: who can open them (T-A3, T-A4)', () => {
  test('an employee opens their OWN profile (all details) but not anyone else\'s', async () => {
    const agent = await signedIn('employee@staffhub.test');
    const own = await agent.get(`/employees/${grace._id}`);
    assert.equal(own.status, 200);
    assert.match(own.text, /Grace Namuli/);
    assert.match(own.text, /grace\.home@example\.com/);
    assert.match(own.text, /Ntinda Road 12/);
    assert.equal((await agent.get(`/employees/${sarah._id}`)).status, 403);
    assert.equal((await agent.get(`/employees/${sarah._id}/job`)).status, 403);
  });

  test('a manager sees a team member WITHOUT private details and WITHOUT a Compensation tab', async () => {
    const res = await (await signedIn('manager@staffhub.test')).get(`/employees/${grace._id}`);
    assert.equal(res.status, 200);
    assert.match(res.text, /Grace Namuli/);
    assert.doesNotMatch(res.text, /grace\.home@example\.com/);
    assert.doesNotMatch(res.text, /Ntinda Road 12/);
    assert.match(res.text, new RegExp(`/employees/${grace._id}/job"`));
    assert.doesNotMatch(res.text, /\/compensation"/);
    assert.doesNotMatch(res.text, /Edit details/);
  });

  test('a manager gets 403 on a team member\'s compensation URL (acceptance test)', async () => {
    const res = await (await signedIn('manager@staffhub.test')).get(`/employees/${grace._id}/compensation`);
    assert.equal(res.status, 403);
    assert.doesNotMatch(res.text, /1,800,000/);
  });

  test('a manager cannot open someone outside their team', async () => {
    const agent = await signedIn('manager@staffhub.test');
    assert.equal((await agent.get(`/employees/${daniel._id}`)).status, 403);
  });

  test('admin and asset officer see a trimmed profile; a recruiter sees nothing', async () => {
    const admin = await (await signedIn('admin@staffhub.test')).get(`/employees/${grace._id}`);
    assert.equal(admin.status, 200);
    assert.doesNotMatch(admin.text, /Ntinda Road 12/);
    const assets = await (await signedIn('assets@staffhub.test')).get(`/employees/${grace._id}`);
    assert.equal(assets.status, 200);
    assert.match(assets.text, /Grace Namuli/);
    assert.equal((await (await signedIn('recruiter@staffhub.test')).get(`/employees/${grace._id}`)).status, 403);
  });

  test('HR sees everything, with an Edit button and the Job tab details', async () => {
    const agent = await signedIn('hr@staffhub.test');
    const overview = await agent.get(`/employees/${grace._id}`);
    assert.match(overview.text, /Ntinda Road 12/);
    assert.match(overview.text, /Edit details/);
    assert.match(overview.text, /\/compensation"/);

    const job = await agent.get(`/employees/${grace._id}/job`);
    assert.equal(job.status, 200);
    assert.match(job.text, /Sales Executive/);
    assert.match(job.text, /Sarah Achieng \(SH-0003\)/);
    assert.match(job.text, /Mon, Tue, Wed, Thu, Fri/);
  });

  test('unknown and malformed ids give a 404 page', async () => {
    const agent = await signedIn('hr@staffhub.test');
    assert.equal((await agent.get('/employees/64b7f0f0f0f0f0f0f0f0f0f0')).status, 404);
    assert.equal((await agent.get('/employees/not-an-id')).status, 404);
  });

  test('names in the employee list link to the profile', async () => {
    const res = await (await signedIn('hr@staffhub.test')).get('/employees');
    assert.match(res.text, new RegExp(`href="/employees/${grace._id}"`));
  });
});

describe('compensation tab: who can read it (T-A4, T-A5)', () => {
  test('payroll can read pay details but gets no edit form', async () => {
    const res = await (await signedIn('payroll@staffhub.test')).get(`/employees/${grace._id}/compensation`);
    assert.equal(res.status, 200);
    assert.match(res.text, /UGX 1,800,000/);
    assert.match(res.text, /UGX 1,950,000/); // gross = basic + transport
    assert.match(res.text, /9030001106/);
    assert.doesNotMatch(res.text, /name="basicSalary"/);
  });

  test('an employee sees their OWN salary (read-only) but gets 403 on anyone else\'s', async () => {
    const agent = await signedIn('employee@staffhub.test');
    const own = await agent.get(`/employees/${grace._id}/compensation`);
    assert.equal(own.status, 200);
    assert.match(own.text, /UGX 1,800,000/);
    assert.match(own.text, /Only you, HR and Payroll can see this page/);
    assert.doesNotMatch(own.text, /name="basicSalary"/);
    assert.equal((await agent.get(`/employees/${sarah._id}/compensation`)).status, 403);
  });

  test('admin, asset officer and recruiter get 403', async () => {
    for (const email of ['admin@staffhub.test', 'assets@staffhub.test', 'recruiter@staffhub.test']) {
      const res = await (await signedIn(email)).get(`/employees/${grace._id}/compensation`);
      assert.equal(res.status, 403, email);
    }
  });

  test('HR sees the pay details and the edit form', async () => {
    const res = await (await signedIn('hr@staffhub.test')).get(`/employees/${grace._id}/compensation`);
    assert.equal(res.status, 200);
    assert.match(res.text, /UGX 1,800,000/);
    assert.match(res.text, /name="basicSalary"/);
    assert.match(res.text, /name="allowanceName0"/);
  });

  test('an employee with no pay record: HR sees an empty state and a form to record it', async () => {
    const fresh = await Employee.create({ firstName: 'New', lastName: 'Person' });
    const agent = await signedIn('hr@staffhub.test');
    const page = await agent.get(`/employees/${fresh._id}/compensation`);
    assert.equal(page.status, 200);
    assert.match(page.text, /No pay details have been recorded yet/);
    assert.match(page.text, /Record pay details/);

    const res = await agent
      .post(`/employees/${fresh._id}/compensation`)
      .type('form')
      .send({ _method: 'PATCH', _csrf: csrfFrom(page.text), basicSalary: '2,400,000', bankName: 'Stanbic Bank Uganda' });
    assert.equal(res.status, 302);
    assert.equal((await Compensation.findOne({ employee: fresh._id }).lean()).basicSalary, 2_400_000);
  });
});

describe('editing pay details (HR only, with a reason)', () => {
  async function hrOnPayPage() {
    const agent = await signedIn('hr@staffhub.test');
    const page = await agent.get(`/employees/${grace._id}/compensation`);
    return { agent, token: csrfFrom(page.text) };
  }

  test('HR saves a change with a reason: redirect, new amount shown, audit entry written', async () => {
    const { agent, token } = await hrOnPayPage();
    const res = await agent
      .post(`/employees/${grace._id}/compensation`)
      .type('form')
      .send({ _method: 'PATCH', _csrf: token, basicSalary: '2000000', reason: 'Annual review' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, `/employees/${grace._id}/compensation`);

    const page = await agent.get(res.headers.location);
    assert.match(page.text, /Pay details saved/);
    assert.match(page.text, /UGX 2,000,000/);
    const [row] = await AuditLog.find({ action: 'compensation.update' }).lean();
    assert.equal(row.reason, 'Annual review');
    assert.equal(row.before.basicSalary, 1_800_000);
    assert.equal(row.after.basicSalary, 2_000_000);
  });

  test('no reason: the form comes back with an error and what was typed; nothing is saved', async () => {
    const { agent, token } = await hrOnPayPage();
    const res = await agent
      .post(`/employees/${grace._id}/compensation`)
      .type('form')
      .send({ _method: 'PATCH', _csrf: token, basicSalary: '2500000', reason: '' });
    assert.equal(res.status, 400);
    assert.match(res.text, /reason is required/i);
    assert.match(res.text, /value="2500000"/);
    assert.equal((await Compensation.findOne({ employee: grace._id }).lean()).basicSalary, 1_800_000);
  });

  test('a salary with decimals is refused with a clear message', async () => {
    const { agent, token } = await hrOnPayPage();
    const res = await agent
      .post(`/employees/${grace._id}/compensation`)
      .type('form')
      .send({ _method: 'PATCH', _csrf: token, basicSalary: '1500.5', reason: 'Typo test' });
    assert.equal(res.status, 400);
    assert.match(res.text, /whole number of UGX/);
  });

  test('allowance rows replace the old allowances; blank rows are ignored; unsent fields stay unchanged', async () => {
    const { agent, token } = await hrOnPayPage();
    const res = await agent.post(`/employees/${grace._id}/compensation`).type('form').send({
      _method: 'PATCH',
      _csrf: token,
      basicSalary: '1800000',
      allowanceName0: 'Transport',
      allowanceAmount0: '200,000',
      allowanceName1: 'Airtime',
      allowanceAmount1: '50000',
      allowanceName2: '',
      allowanceAmount2: '',
      reason: 'Allowance review',
    });
    assert.equal(res.status, 302);
    const saved = await Compensation.findOne({ employee: grace._id }).lean();
    assert.deepEqual(saved.allowances.map((a) => [a.name, a.amount]), [['Transport', 200_000], ['Airtime', 50_000]]);
    assert.equal(saved.bankAccountNo, '9030001106'); // not in the form body, so untouched
  });

  test('payroll, a manager and the employee themselves cannot save pay changes', async () => {
    for (const email of ['payroll@staffhub.test', 'manager@staffhub.test', 'employee@staffhub.test']) {
      const agent = await signedIn(email);
      const token = csrfFrom((await agent.get('/')).text); // their OWN valid token: only the role rule can refuse
      const res = await agent
        .post(`/employees/${grace._id}/compensation`)
        .type('form')
        .send({ _method: 'PATCH', _csrf: token, basicSalary: '9999999', reason: 'Trying my luck' });
      assert.equal(res.status, 403, email);
      assert.match(res.text, /permission/i, email);
    }
    assert.equal((await Compensation.findOne({ employee: grace._id }).lean()).basicSalary, 1_800_000);
    assert.equal(await AuditLog.countDocuments({ action: 'compensation.update' }), 0);
  });
});