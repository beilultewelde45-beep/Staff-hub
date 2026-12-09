import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startDb, stopDb, clearDb } from './helpers/db.js';
import { csrfFrom, login, newAgent } from './helpers/http.js';
import { createApp } from '../app.js';
import { Employee } from '../models/Employee.js';
import { Compensation } from '../models/Compensation.js';
import { ProfileChangeRequest } from '../models/ProfileChangeRequest.js';
import { seedUsers, DEMO_PASSWORD } from '../seed/seed.js';
import { seedEmployees } from '../seed/seedEmployees.js';

let app;
let grace;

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
});

async function signedIn(email) {
  const agent = newAgent(app);
  const res = await login(agent, email, DEMO_PASSWORD);
  assert.equal(res.status, 302, `${email} should be able to sign in`);
  return agent;
}

// Employee sends a request through the real form; returns the agent and the response.
async function sendRequest(email, fields) {
  const agent = await signedIn(email);
  const page = await agent.get('/me/change-requests');
  const res = await agent.post('/me/change-requests').type('form').send({ _csrf: csrfFrom(page.text), ...fields });
  return { agent, res };
}

const legalName = (extra = {}) => ({ field: 'legalName', firstName: 'Grace', lastName: 'Akello', otherNames: '', requestNote: 'Married', ...extra });

describe('employee side: /me/change-requests', () => {
  test('an employee sees the three forms and an empty history', async () => {
    const res = await (await signedIn('employee@staffhub.test')).get('/me/change-requests');
    assert.equal(res.status, 200);
    for (const field of ['legalName', 'bankDetails', 'nationalId']) assert.match(res.text, new RegExp(`name="field" value="${field}"`));
    assert.match(res.text, /Nothing changes until HR approves it/);
    assert.match(res.text, /You have not sent any requests yet/);
    assert.match(res.text, /value="Namuli"/); // the legal-name form starts with the current names
  });

  test('an account without the employee role gets 403', async () => {
    assert.equal((await (await signedIn('admin@staffhub.test')).get('/me/change-requests')).status, 403);
  });

  test('sending a request: redirect, message, shown as pending; the employee record is NOT changed', async () => {
    const { agent, res } = await sendRequest('employee@staffhub.test', legalName());
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, '/me/change-requests');

    const page = await agent.get('/me/change-requests');
    assert.match(page.text, /Your request was sent to HR/);
    assert.match(page.text, /Grace Akello/);
    assert.match(page.text, /pending/);
    assert.match(page.text, /You already have a pending request for this/); // the form for it is replaced by a notice
    assert.doesNotMatch(page.text, /name="field" value="legalName"/);
    assert.equal((await Employee.findById(grace._id).lean()).lastName, 'Namuli');
  });

  test('a mistake re-shows the form with the error and what was typed', async () => {
    const { res } = await sendRequest('employee@staffhub.test', { field: 'bankDetails', bankName: 'Centenary Bank', bankAccountNo: '12' });
    assert.equal(res.status, 400);
    assert.match(res.text, /Account number is not valid/);
    assert.match(res.text, /value="Centenary Bank"/);
    assert.equal(await ProfileChangeRequest.countDocuments(), 0);
  });

  test('a second pending request for the same thing is refused with a clear message', async () => {
    const { agent } = await sendRequest('employee@staffhub.test', legalName());
    const token = csrfFrom((await agent.get('/me/change-requests')).text);
    const res = await agent.post('/me/change-requests').type('form').send({ _csrf: token, ...legalName({ lastName: 'Other' }) });
    assert.equal(res.status, 400);
    assert.match(res.text, /already have a pending request/);
    assert.equal(await ProfileChangeRequest.countDocuments(), 1);
  });

  test('"Request a change" is linked from /me', async () => {
    const res = await (await signedIn('employee@staffhub.test')).get('/me');
    assert.match(res.text, /href="\/me\/change-requests"/);
  });

  test('without a valid CSRF token nothing is saved', async () => {
    const agent = await signedIn('employee@staffhub.test');
    const res = await agent.post('/me/change-requests').type('form').send({ _csrf: 'forged', ...legalName() });
    assert.equal(res.status, 403);
    assert.equal(await ProfileChangeRequest.countDocuments(), 0);
  });
});

describe('HR side: /change-requests', () => {
  test('only HR can open the queue', async () => {
    for (const email of ['employee@staffhub.test', 'manager@staffhub.test', 'payroll@staffhub.test', 'admin@staffhub.test']) {
      assert.equal((await (await signedIn(email)).get('/change-requests')).status, 403, email);
    }
  });

  test('HR sees the pending request with employee, current -> requested, note and Approve / Reject buttons', async () => {
    await sendRequest('employee@staffhub.test', legalName());
    const hr = await signedIn('hr@staffhub.test');
    const res = await hr.get('/change-requests');
    assert.equal(res.status, 200);
    assert.match(res.text, /Grace Namuli/);
    assert.match(res.text, /Grace Akello/);
    assert.match(res.text, /Married/);
    assert.match(res.text, /value="approve"/);
    assert.match(res.text, /value="reject"/);
    assert.match(res.text, /Pending \(1\)/);

    const dash = await hr.get('/');
    assert.match(dash.text, /href="\/change-requests"/); // menu item for HR
  });

  test('approve: the change is applied, the employee page shows it, the queue is empty', async () => {
    await sendRequest('employee@staffhub.test', legalName());
    const hr = await signedIn('hr@staffhub.test');
    const page = await hr.get('/change-requests');
    const id = (await ProfileChangeRequest.findOne())._id;
    const res = await hr.post(`/change-requests/${id}/review`).type('form').send({ _csrf: csrfFrom(page.text), decision: 'approve' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, '/change-requests');

    const after = await hr.get('/change-requests');
    assert.match(after.text, /Approved: Legal name request for Grace Namuli/);
    assert.match(after.text, /Pending \(0\)/);
    const profile = await hr.get(`/employees/${grace._id}`);
    assert.match(profile.text, /Grace Akello/);
    assert.equal((await Employee.findById(grace._id).lean()).lastName, 'Akello');
  });

  test('approving a bank change updates the pay record', async () => {
    await sendRequest('employee@staffhub.test', { field: 'bankDetails', bankName: 'Centenary Bank', bankAccountNo: '3100 0999 99' });
    const hr = await signedIn('hr@staffhub.test');
    const page = await hr.get('/change-requests');
    const id = (await ProfileChangeRequest.findOne())._id;
    await hr.post(`/change-requests/${id}/review`).type('form').send({ _csrf: csrfFrom(page.text), decision: 'approve' });
    const pay = await Compensation.findOne({ employee: grace._id }).lean();
    assert.equal(pay.bankName, 'Centenary Bank');
    assert.equal(pay.bankAccountNo, '3100099999');
  });

  test('reject needs a reason: first an error message and no change, then a reason the employee can read', async () => {
    const { agent: grAgent } = await sendRequest('employee@staffhub.test', legalName());
    const hr = await signedIn('hr@staffhub.test');
    const token = csrfFrom((await hr.get('/change-requests')).text);
    const id = (await ProfileChangeRequest.findOne())._id;

    const noReason = await hr.post(`/change-requests/${id}/review`).type('form').send({ _csrf: token, decision: 'reject', reason: '' });
    assert.equal(noReason.status, 302);
    assert.match((await hr.get('/change-requests')).text, /A reason is required to reject a request/);
    assert.equal((await ProfileChangeRequest.findById(id)).status, 'pending');

    await hr.post(`/change-requests/${id}/review`).type('form').send({ _csrf: token, decision: 'reject', reason: 'Please bring your marriage certificate' });
    assert.equal((await ProfileChangeRequest.findById(id)).status, 'rejected');
    assert.equal((await Employee.findById(grace._id).lean()).lastName, 'Namuli');

    const mine = await grAgent.get('/me/change-requests');
    assert.match(mine.text, /rejected/);
    assert.match(mine.text, /Please bring your marriage certificate/);
    assert.doesNotMatch(mine.text, /You already have a pending request/); // they may try again
  });

  test('HR cannot review their own request: no buttons, and a direct POST is refused', async () => {
    await sendRequest('hr@staffhub.test', { field: 'legalName', firstName: 'Florence', lastName: 'Kato-Mukasa' });
    const hr = await signedIn('hr@staffhub.test');
    const page = await hr.get('/change-requests');
    assert.match(page.text, /This is your own request/);
    assert.doesNotMatch(page.text, /value="approve"/);

    const id = (await ProfileChangeRequest.findOne())._id;
    const res = await hr.post(`/change-requests/${id}/review`).type('form').send({ _csrf: csrfFrom(page.text), decision: 'approve' });
    assert.equal(res.status, 403);
    assert.match(res.text, /cannot review your own request/);
    assert.equal((await ProfileChangeRequest.findById(id)).status, 'pending');
  });

  test('non-HR users cannot post a review, even with their own valid token', async () => {
    await sendRequest('employee@staffhub.test', legalName());
    const id = (await ProfileChangeRequest.findOne())._id;
    for (const email of ['employee@staffhub.test', 'manager@staffhub.test', 'payroll@staffhub.test']) {
      const agent = await signedIn(email);
      const token = csrfFrom((await agent.get('/')).text);
      const res = await agent.post(`/change-requests/${id}/review`).type('form').send({ _csrf: token, decision: 'approve' });
      assert.equal(res.status, 403, email);
      assert.match(res.text, /permission/i, email);
    }
    assert.equal((await ProfileChangeRequest.findById(id)).status, 'pending');
  });

  test('an unknown request id gives a 404 page', async () => {
    const hr = await signedIn('hr@staffhub.test');
    const token = csrfFrom((await hr.get('/change-requests')).text);
    const res = await hr.post('/change-requests/64b7f0f0f0f0f0f0f0f0f0f0/review').type('form').send({ _csrf: token, decision: 'approve' });
    assert.equal(res.status, 404);
  });

  test('the status filter shows decided requests', async () => {
    await sendRequest('employee@staffhub.test', legalName());
    const hr = await signedIn('hr@staffhub.test');
    const token = csrfFrom((await hr.get('/change-requests')).text);
    const id = (await ProfileChangeRequest.findOne())._id;
    await hr.post(`/change-requests/${id}/review`).type('form').send({ _csrf: token, decision: 'reject', reason: 'Not now' });
    const rejected = await hr.get('/change-requests?status=rejected');
    assert.match(rejected.text, /Not now/);
    assert.match(rejected.text, /Florence Kato/); // the reviewer's name
    assert.doesNotMatch((await hr.get('/change-requests?status=pending')).text, /Not now/);
  });
});