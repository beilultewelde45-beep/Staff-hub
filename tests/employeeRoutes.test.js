import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startDb, stopDb, clearDb } from './helpers/db.js';
import { csrfFrom, login, newAgent } from './helpers/http.js';
import { createApp } from '../app.js';
import { Employee } from '../models/Employee.js';
import { Department } from '../models/Department.js';
import { WorkSchedule } from '../models/WorkSchedule.js';
import { seedUsers, DEMO_PASSWORD } from '../seed/seed.js';
import { seedEmployees } from '../seed/seedEmployees.js';


let app;

before(async () => {
  await startDb();
  app = createApp({ sessionSecret: 'test-secret', loginRateLimit: 1000 });
});
after(stopDb);
beforeEach(async () => {
  await clearDb();
  await seedUsers({ rounds: 4 });
  await seedEmployees();
});

async function signedIn(email) {
  const agent = newAgent(app);
  const res = await login(agent, email, DEMO_PASSWORD);
  assert.equal(res.status, 302, `${email} should be able to sign in`);
  return agent;
}

async function formFields(overrides = {}) {
  const sales = await Department.findOne({ name: 'Sales' });
  const schedule = await WorkSchedule.findOne();
  return {
    firstName: 'Joan',
    lastName: 'Auma',
    department: String(sales._id),
    jobTitle: 'Sales Executive',
    schedule: String(schedule._id),
    hireDate: '2026-12-01',
    ...overrides,
  };
}

describe('GET /employees: who can open the list', () => {
  test('employee, recruiter, asset officer and admin get 403', async () => {
    for (const email of ['employee@staffhub.test', 'recruiter@staffhub.test', 'assets@staffhub.test', 'admin@staffhub.test']) {
      const res = await (await signedIn(email)).get('/employees');
      assert.equal(res.status, 403, email);
    }
  });

  test('HR sees everyone, with "New employee" and Edit buttons', async () => {
    const res = await (await signedIn('hr@staffhub.test')).get('/employees');
    assert.equal(res.status, 200);
    for (const name of ['Florence Kato', 'Sarah Achieng', 'Grace Namuli', 'Daniel Okello']) assert.match(res.text, new RegExp(name));
    assert.match(res.text, /\+ New employee/);
    assert.match(res.text, /\/edit"/);
    assert.match(res.text, /href="\/employees"/); // menu item is switched on
  });

  test('payroll can read the list but cannot create or edit', async () => {
    const res = await (await signedIn('payroll@staffhub.test')).get('/employees');
    assert.equal(res.status, 200);
    assert.match(res.text, /Grace Namuli/);
    assert.doesNotMatch(res.text, /New employee/);
    assert.doesNotMatch(res.text, /\/edit"/);
  });

  test('a manager sees only their own team', async () => {
    const res = await (await signedIn('manager@staffhub.test')).get('/employees');
    assert.equal(res.status, 200);
    assert.match(res.text, /Grace Namuli/);
    assert.doesNotMatch(res.text, /Daniel Okello/);
    assert.doesNotMatch(res.text, /Florence Kato/);
  });

  test('search narrows the list', async () => {
    const res = await (await signedIn('hr@staffhub.test')).get('/employees?q=grace');
    assert.match(res.text, /Grace Namuli/);
    assert.doesNotMatch(res.text, /Daniel Okello/);
  });
});

describe('creating employees', () => {
  test('non-HR users cannot open the form or post to it', async () => {
    for (const email of ['payroll@staffhub.test', 'manager@staffhub.test', 'employee@staffhub.test']) {
      const agent = await signedIn(email);
      assert.equal((await agent.get('/employees/new')).status, 403, email);

      // Use this user's OWN valid CSRF token, so only the role check can stop the request.
      const token = csrfFrom((await agent.get('/')).text);
      const res = await agent.post('/employees').type('form').send({ ...(await formFields()), _csrf: token });
      assert.equal(res.status, 403, email);
      assert.match(res.text, /permission/i, `${email} should be refused by the role check, not the CSRF check`);
    }
    assert.equal(await Employee.countDocuments({ firstName: 'Joan' }), 0);
  });

  test('HR creates an employee: redirect, flash message, new person in the list', async () => {
    const agent = await signedIn('hr@staffhub.test');
    const page = await agent.get('/employees/new');
    assert.equal(page.status, 200);
    const res = await agent.post('/employees').type('form').send({ ...(await formFields()), _csrf: csrfFrom(page.text) });
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, '/employees');

    const list = await agent.get('/employees');
    assert.match(list.text, /Joan Auma was added as SH-0007/);
    assert.match(list.text, /Joan Auma/);
  });

  test('a mistake re-shows the form with the error and what was typed', async () => {
    const agent = await signedIn('hr@staffhub.test');
    const page = await agent.get('/employees/new');
    const res = await agent
      .post('/employees')
      .type('form')
      .send({ ...(await formFields({ lastName: '', firstName: 'Joan', hireDate: '2026-02-31' })), _csrf: csrfFrom(page.text) });
    assert.equal(res.status, 400);
    assert.match(res.text, /Last name is required/);
    assert.match(res.text, /Hire date must be a real date/);
    assert.match(res.text, /value="Joan"/);
    assert.equal(await Employee.countDocuments({ firstName: 'Joan' }), 0);
  });

  test('"create sign-in" shows a temporary password once, and it really works', async () => {
    const agent = await signedIn('hr@staffhub.test');
    const page = await agent.get('/employees/new');
    await agent
      .post('/employees')
      .type('form')
      .send({ ...(await formFields({ workEmail: 'joan@staffhub.test', createLogin: 'on' })), _csrf: csrfFrom(page.text) });

    const list = await agent.get('/employees');
    const match = /Temporary password \(shown once, copy it now\): ([A-Za-z0-9_-]+)</.exec(list.text);
    assert.ok(match, 'the temporary password should be shown');
    assert.doesNotMatch((await agent.get('/employees')).text, /Temporary password/); // gone after one view

    const joan = newAgent(app);
    const res = await login(joan, 'joan@staffhub.test', match[1]);
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, '/');
  });
});

describe('editing employees', () => {
  test('HR opens the edit form, changes a job title, and sees it in the list', async () => {
    const grace = await Employee.findOne({ workEmail: 'employee@staffhub.test' });
    const agent = await signedIn('hr@staffhub.test');
    const page = await agent.get(`/employees/${grace._id}/edit`);
    assert.equal(page.status, 200);
    assert.match(page.text, /value="Grace"/);
    assert.match(page.text, /Signs in as/);

    const sales = await Department.findOne({ name: 'Sales' });
    const res = await agent.post(`/employees/${grace._id}`).type('form').send({
      _method: 'PATCH',
      _csrf: csrfFrom(page.text),
      firstName: 'Grace',
      lastName: 'Namuli',
      department: String(sales._id),
      jobTitle: 'Senior Sales Executive',
      schedule: String(grace.schedule),
      manager: String(grace.manager),
      hireDate: '2024-03-01',
      workEmail: 'employee@staffhub.test',
      phone: '+256700000006',
    });
    assert.equal(res.status, 302);
    const list = await agent.get('/employees');
    assert.match(list.text, /Employee updated/);
    assert.match(list.text, /Senior Sales Executive/);
  });

  test('a manager or payroll cannot open or submit an edit', async () => {
    const grace = await Employee.findOne({ workEmail: 'employee@staffhub.test' });
    for (const email of ['manager@staffhub.test', 'payroll@staffhub.test']) {
      const agent = await signedIn(email);
      assert.equal((await agent.get(`/employees/${grace._id}/edit`)).status, 403, email);

      const token = csrfFrom((await agent.get('/')).text);
      const res = await agent
        .post(`/employees/${grace._id}`)
        .type('form')
        .send({ _method: 'PATCH', _csrf: token, ...(await formFields({ firstName: 'Hacked' })) });
      assert.equal(res.status, 403, email);
      assert.match(res.text, /permission/i);
    }
    assert.equal((await Employee.findById(grace._id)).firstName, 'Grace');
  });

  test('an unknown employee gives a 404 page', async () => {
    const res = await (await signedIn('hr@staffhub.test')).get('/employees/64b7f0f0f0f0f0f0f0f0f0f0/edit');
    assert.equal(res.status, 404);
  });
});