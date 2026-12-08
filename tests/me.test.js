import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startDb, stopDb, clearDb } from './helpers/db.js';
import { csrfFrom, login, newAgent } from './helpers/http.js';
import { createApp } from '../app.js';
import { Employee } from '../models/Employee.js';
import { User } from '../models/User.js';
import { AuditLog } from '../models/AuditLog.js';
import { hashPassword } from '../utils/password.js';
import { seedUsers, DEMO_PASSWORD } from '../seed/seed.js';
import { seedEmployees } from '../seed/seedEmployees.js';

let app;
let grace;
let sarah;

before(async () => {
  await startDb();
  app = createApp({ sessionSecret: 'test-secret', loginRateLimit: 1000 });
});
after(stopDb);

beforeEach(async () => {
  await clearDb();
  await seedUsers({ rounds: 4 });
  await seedEmployees();
  grace = await Employee.findOne({ workEmail: 'employee@staffhub.test' });
  sarah = await Employee.findOne({ workEmail: 'manager@staffhub.test' });
});

async function signedIn(email, password = DEMO_PASSWORD) {
  const agent = newAgent(app);
  const res = await login(agent, email, password);
  assert.equal(res.status, 302, `${email} should be able to sign in`);
  return agent;
}

const form = (extra = {}) => ({
  phone: '+256700000006',
  personalEmail: '',
  address: '',
  emergencyName: '',
  emergencyPhone: '',
  emergencyRelation: '',
  ...extra,
});

describe('GET /me', () => {
  test('an employee sees their own details, the contact form and links to their own pages', async () => {
    const res = await (await signedIn('employee@staffhub.test')).get('/me');
    assert.equal(res.status, 200);
    assert.match(res.text, /Grace Namuli/);
    assert.match(res.text, /Sales Executive/);
    assert.match(res.text, /name="phone"/);
    assert.match(res.text, /name="emergencyRelation"/);
    assert.match(res.text, new RegExp(`/employees/${grace._id}/compensation`));
    assert.doesNotMatch(res.text, /name="firstName"/); // name and job are NOT editable here
  });

  test('"My profile" is a live link in the employee menu', async () => {
    const res = await (await signedIn('employee@staffhub.test')).get('/');
    assert.match(res.text, /href="\/me"/);
  });

  test('every employee sees their own record, not someone else\'s', async () => {
    const res = await (await signedIn('manager@staffhub.test')).get('/me');
    assert.equal(res.status, 200);
    assert.match(res.text, /Sarah Achieng/);
    assert.doesNotMatch(res.text, /Grace Namuli/);
  });

  test('an account without the employee role gets 403', async () => {
    assert.equal((await (await signedIn('admin@staffhub.test')).get('/me')).status, 403);
  });

  test('an employee-role account with no employee record gets a 404 page', async () => {
    await User.create({
      email: 'orphan@staffhub.test',
      displayName: 'No Record',
      passwordHash: await hashPassword(DEMO_PASSWORD, 4),
      roles: ['employee'],
    });
    assert.equal((await (await signedIn('orphan@staffhub.test')).get('/me')).status, 404);
  });
});

describe('PATCH /me (form posts to /me with _method=PATCH)', () => {
  test('saves contact changes: redirect, flash message, new values shown, audit entry', async () => {
    const agent = await signedIn('employee@staffhub.test');
    const page = await agent.get('/me');
    const res = await agent
      .post('/me')
      .type('form')
      .send({ _method: 'PATCH', _csrf: csrfFrom(page.text), ...form({ phone: '+256 701 234 567', address: 'Bukoto Street 4', emergencyName: 'Brother' }) });
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, '/me');

    const after = await agent.get('/me');
    assert.match(after.text, /Your details were updated/);
    assert.match(after.text, /\+256 701 234 567/);
    assert.match(after.text, /Bukoto Street 4/);
    assert.equal(await AuditLog.countDocuments({ action: 'employee.update_contact' }), 1);
  });

  test('a mistake re-shows the form with the error and what was typed', async () => {
    const agent = await signedIn('employee@staffhub.test');
    const page = await agent.get('/me');
    const res = await agent
      .post('/me')
      .type('form')
      .send({ _method: 'PATCH', _csrf: csrfFrom(page.text), ...form({ phone: 'abc', personalEmail: 'nope' }) });
    assert.equal(res.status, 400);
    assert.match(res.text, /Phone is not valid/);
    assert.match(res.text, /Personal email is not a valid email address/);
    assert.match(res.text, /value="abc"/);
    assert.equal((await Employee.findById(grace._id).lean()).phone, '+256700000006');
  });

  test('WHITELIST over HTTP: a hand-made request cannot change name, job, department, status or someone else\'s record', async () => {
    const agent = await signedIn('employee@staffhub.test');
    const token = csrfFrom((await agent.get('/me')).text);
    const res = await agent.post('/me').type('form').send({
      _method: 'PATCH',
      _csrf: token,
      ...form({ phone: '+256700123123' }),
      firstName: 'Hacked',
      jobTitle: 'CEO',
      status: 'exited',
      workEmail: 'hacked@example.com',
      employee: String(sarah._id),
      id: String(sarah._id),
    });
    assert.equal(res.status, 302);

    const g = await Employee.findById(grace._id).lean();
    assert.equal(g.phone, '+256700123123');
    assert.equal(g.firstName, 'Grace');
    assert.equal(g.jobTitle, 'Sales Executive');
    assert.equal(g.status, 'active');
    assert.equal(g.workEmail, 'employee@staffhub.test');
    assert.equal((await Employee.findById(sarah._id).lean()).phone, '+256700000003'); // Sarah untouched
  });

  test('without a valid CSRF token the change is refused', async () => {
    const agent = await signedIn('employee@staffhub.test');
    const res = await agent.post('/me').type('form').send({ _method: 'PATCH', _csrf: 'forged', ...form({ phone: '+256700999000' }) });
    assert.equal(res.status, 403);
    assert.equal((await Employee.findById(grace._id).lean()).phone, '+256700000006');
  });

  test('an account without the employee role cannot PATCH /me', async () => {
    const agent = await signedIn('admin@staffhub.test');
    const token = csrfFrom((await agent.get('/')).text);
    const res = await agent.post('/me').type('form').send({ _method: 'PATCH', _csrf: token, ...form() });
    assert.equal(res.status, 403);
    assert.match(res.text, /permission/i);
  });
});