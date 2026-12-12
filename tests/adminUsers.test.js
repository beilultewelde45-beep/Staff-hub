import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startDb, stopDb, clearDb } from './helpers/db.js';
import { csrfFrom, login, newAgent } from './helpers/http.js';
import { createApp } from '../app.js';
import { Employee } from '../models/Employee.js';
import { User } from '../models/User.js';
import { AuditLog } from '../models/AuditLog.js';
import { seedUsers, DEMO_PASSWORD } from '../seed/seed.js';
import { seedEmployees } from '../seed/seedEmployees.js';

let app;
let joan; // an employee without an account yet

before(async () => {
  await startDb();
  app = createApp({ sessionSecret: 'test-secret', loginRateLimit: 1000 });
});
after(stopDb);

beforeEach(async () => {
  await clearDb();
  await seedUsers({ rounds: 4 });
  await seedEmployees();
  joan = await Employee.create({ firstName: 'Joan', lastName: 'Auma', workEmail: 'joan@staffhub.test' });
});

async function signedIn(email) {
  const agent = newAgent(app);
  const res = await login(agent, email, DEMO_PASSWORD);
  assert.equal(res.status, 302, `${email} should be able to sign in`);
  return agent;
}

// Browsers send a ticked checkbox group as repeated keys (roles=a&roles=b); this builds the same body.
function formBody(fields) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) {
    if (Array.isArray(value)) value.forEach((v) => params.append(key, v));
    else params.append(key, value);
  }
  return params.toString();
}

const userByEmail = (email) => User.findOne({ email }).lean();

describe('access: administrators only', () => {
  test('every other role gets 403 on the pages', async () => {
    const grace = await userByEmail('employee@staffhub.test');
    for (const email of ['hr@staffhub.test', 'employee@staffhub.test', 'manager@staffhub.test', 'payroll@staffhub.test']) {
      const agent = await signedIn(email);
      for (const url of ['/admin/users', '/admin/users/new', `/admin/users/${grace._id}`]) {
        assert.equal((await agent.get(url)).status, 403, `${email} ${url}`);
      }
    }
  });

  test('non-admins cannot create, change roles or deactivate, even with their own valid token', async () => {
    const grace = await userByEmail('employee@staffhub.test');
    for (const email of ['hr@staffhub.test', 'employee@staffhub.test']) {
      const agent = await signedIn(email);
      const token = csrfFrom((await agent.get('/')).text);
      const attempts = [
        agent.post('/admin/users').type('form').send(formBody({ _csrf: token, email: 'evil@x.com', displayName: 'Evil', roles: ['admin'] })),
        agent.post(`/admin/users/${grace._id}/roles`).type('form').send(formBody({ _csrf: token, _method: 'PATCH', roles: ['admin'] })),
        agent.post(`/admin/users/${grace._id}/deactivate`).type('form').send(formBody({ _csrf: token, reason: 'x' })),
      ];
      for (const res of await Promise.all(attempts)) {
        assert.equal(res.status, 403, email);
        assert.match(res.text, /permission/i);
      }
    }
    assert.equal(await User.countDocuments({ email: 'evil@x.com' }), 0);
    assert.deepEqual((await userByEmail('employee@staffhub.test')).roles, ['employee']);
    assert.equal((await userByEmail('employee@staffhub.test')).isActive, true);
  });

  test('the Users menu item is live for the admin and absent for others', async () => {
    assert.match((await (await signedIn('admin@staffhub.test')).get('/')).text, /href="\/admin\/users"/);
    assert.doesNotMatch((await (await signedIn('hr@staffhub.test')).get('/')).text, /href="\/admin\/users"/);
  });
});

describe('list and create', () => {
  test('the admin sees all seeded accounts with role labels, and can search', async () => {
    const admin = await signedIn('admin@staffhub.test');
    const res = await admin.get('/admin/users');
    assert.equal(res.status, 200);
    for (const email of ['admin@staffhub.test', 'hr@staffhub.test', 'recruiter@staffhub.test', 'manager@staffhub.test', 'payroll@staffhub.test', 'assets@staffhub.test', 'employee@staffhub.test']) {
      assert.match(res.text, new RegExp(email.replace('.', '\\.')));
    }
    assert.match(res.text, /System Administrator/);
    assert.match(res.text, /\(you\)/);
    const found = await admin.get('/admin/users?q=grace');
    assert.match(found.text, /employee@staffhub\.test/);
    assert.doesNotMatch(found.text, /payroll@staffhub\.test/);
  });

  test('creating an account: redirect, temporary password shown once, and it really works', async () => {
    const admin = await signedIn('admin@staffhub.test');
    const page = await admin.get('/admin/users/new');
    assert.equal(page.status, 200);
    assert.match(page.text, /Joan Auma/); // an employee without an account is offered in the dropdown
    assert.doesNotMatch(page.text, /Grace Namuli/); // linked employees are not

    const res = await admin.post('/admin/users').type('form').send(
      formBody({ _csrf: csrfFrom(page.text), email: 'joan@staffhub.test', displayName: 'Joan Auma', employee: String(joan._id), roles: ['employee', 'manager'] }),
    );
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, '/admin/users');

    const list = await admin.get('/admin/users');
    assert.match(list.text, /Account created for joan@staffhub\.test/);
    const match = /Temporary password \(shown once, copy it now\): ([A-Za-z0-9_-]+)</.exec(list.text);
    assert.ok(match, 'the temporary password should be shown');
    assert.doesNotMatch((await admin.get('/admin/users')).text, /Temporary password/); // gone after one view

    const joanAgent = newAgent(app);
    const signIn = await login(joanAgent, 'joan@staffhub.test', match[1]);
    assert.equal(signIn.status, 302);
    assert.match((await joanAgent.get('/')).text, /href="\/employees"/); // the manager role shows the Employees menu

    const saved = await userByEmail('joan@staffhub.test');
    assert.deepEqual(saved.roles, ['manager', 'employee']);
    assert.equal(String(saved.employee), String(joan._id));
  });

  test('a mistake re-shows the form with the errors and what was typed; nothing is created', async () => {
    const admin = await signedIn('admin@staffhub.test');
    const page = await admin.get('/admin/users/new');
    const res = await admin.post('/admin/users').type('form').send(formBody({ _csrf: csrfFrom(page.text), email: 'joan@staffhub.test', displayName: '', roles: [] }));
    assert.equal(res.status, 400);
    assert.match(res.text, /Name is required/);
    assert.match(res.text, /Choose at least one role/);
    assert.match(res.text, /value="joan@staffhub\.test"/);
    assert.equal(await User.countDocuments({ email: 'joan@staffhub.test' }), 0);
  });

  test('a pure administrator account can be created without an employee record', async () => {
    const admin = await signedIn('admin@staffhub.test');
    const page = await admin.get('/admin/users/new');
    const res = await admin.post('/admin/users').type('form').send(formBody({ _csrf: csrfFrom(page.text), email: 'it@staffhub.test', displayName: 'IT Admin', employee: '', roles: ['admin'] }));
    assert.equal(res.status, 302);
    assert.deepEqual((await userByEmail('it@staffhub.test')).roles, ['admin']);
  });
});

describe('roles', () => {
  test('the detail page shows the current roles as ticked boxes', async () => {
    const grace = await userByEmail('employee@staffhub.test');
    const res = await (await signedIn('admin@staffhub.test')).get(`/admin/users/${grace._id}`);
    assert.equal(res.status, 200);
    assert.match(res.text, /value="employee"[^>]*checked/);
    assert.doesNotMatch(res.text, /value="hr"[^>]*checked/);
  });

  test('a role change is saved, audited, and takes effect on the user\'s very next page', async () => {
    const grace = await userByEmail('employee@staffhub.test');
    const graceAgent = await signedIn('employee@staffhub.test');
    assert.equal((await graceAgent.get('/employees')).status, 403); // not a manager yet

    const admin = await signedIn('admin@staffhub.test');
    const page = await admin.get(`/admin/users/${grace._id}`);
    const res = await admin.post(`/admin/users/${grace._id}/roles`).type('form').send(formBody({ _csrf: csrfFrom(page.text), _method: 'PATCH', roles: ['manager', 'employee'] }));
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, `/admin/users/${grace._id}`);
    assert.match((await admin.get(`/admin/users/${grace._id}`)).text, /Roles updated/);

    assert.equal((await graceAgent.get('/employees')).status, 200); // same session, new role, no re-login
    assert.equal(await AuditLog.countDocuments({ action: 'user.roles_change' }), 1);
  });

  test('an administrator cannot remove their own admin role: the request is refused and nothing changes', async () => {
    const me = await userByEmail('admin@staffhub.test');
    const admin = await signedIn('admin@staffhub.test');
    const page = await admin.get(`/admin/users/${me._id}`);
    const res = await admin.post(`/admin/users/${me._id}/roles`).type('form').send(formBody({ _csrf: csrfFrom(page.text), _method: 'PATCH', roles: ['hr'] }));
    assert.equal(res.status, 302); // back to the detail page, with an error message
    assert.deepEqual((await userByEmail('admin@staffhub.test')).roles, ['admin']); // still an administrator
    assert.equal(await AuditLog.countDocuments({ action: 'user.roles_change' }), 0);
  });

  test('unknown user id gives a 404 page', async () => {
    assert.equal((await (await signedIn('admin@staffhub.test')).get('/admin/users/64b7f0f0f0f0f0f0f0f0f0f0')).status, 404);
  });
});

describe('deactivate and reactivate (T-A7)', () => {
  test('deactivating needs a reason; then the user is signed out at once and cannot sign in', async () => {
    const grace = await userByEmail('employee@staffhub.test');
    const graceAgent = await signedIn('employee@staffhub.test');
    assert.equal((await graceAgent.get('/')).status, 200);

    const admin = await signedIn('admin@staffhub.test');
    const token = csrfFrom((await admin.get(`/admin/users/${grace._id}`)).text);

    await admin.post(`/admin/users/${grace._id}/deactivate`).type('form').send(formBody({ _csrf: token, reason: '' }));
    assert.match((await admin.get(`/admin/users/${grace._id}`)).text, /reason is required/i);
    assert.equal((await userByEmail('employee@staffhub.test')).isActive, true);

    await admin.post(`/admin/users/${grace._id}/deactivate`).type('form').send(formBody({ _csrf: token, reason: 'Left the company' }));
    assert.match((await admin.get(`/admin/users/${grace._id}`)).text, /was deactivated/);
    assert.equal((await userByEmail('employee@staffhub.test')).isActive, false);

    const stale = await graceAgent.get('/'); // her open session
    assert.equal(stale.status, 302);
    assert.equal(stale.headers.location, '/login');
    const retry = await login(newAgent(app), 'employee@staffhub.test', DEMO_PASSWORD);
    assert.equal(retry.status, 403);
    assert.match(retry.text, /deactivated/);

    const [entry] = await AuditLog.find({ action: 'user.deactivate' }).lean();
    assert.equal(entry.reason, 'Left the company');
  });

  test('reactivating needs a reason and lets the person sign in again', async () => {
    const grace = await userByEmail('employee@staffhub.test');
    await User.updateOne({ _id: grace._id }, { isActive: false });
    const admin = await signedIn('admin@staffhub.test');
    const token = csrfFrom((await admin.get(`/admin/users/${grace._id}`)).text);
    assert.match((await admin.get(`/admin/users/${grace._id}`)).text, /Reactivate account/);

    await admin.post(`/admin/users/${grace._id}/reactivate`).type('form').send(formBody({ _csrf: token, reason: 'Back from leave' }));
    assert.equal((await userByEmail('employee@staffhub.test')).isActive, true);
    assert.equal((await login(newAgent(app), 'employee@staffhub.test', DEMO_PASSWORD)).status, 302);
  });

  test('the admin page has no deactivate button for their own account, and a direct POST is refused', async () => {
    const me = await userByEmail('admin@staffhub.test');
    const admin = await signedIn('admin@staffhub.test');
    const page = await admin.get(`/admin/users/${me._id}`);
    assert.match(page.text, /cannot deactivate your own account/);
    assert.doesNotMatch(page.text, /Deactivate account/);

    await admin.post(`/admin/users/${me._id}/deactivate`).type('form').send(formBody({ _csrf: csrfFrom(page.text), reason: 'Oops' }));
    assert.equal((await userByEmail('admin@staffhub.test')).isActive, true);
  });
});