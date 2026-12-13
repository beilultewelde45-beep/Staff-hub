import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startDb, stopDb, clearDb } from './helpers/db.js';
import { createApp } from '../app.js';
import { User } from '../models/User.js';
import { AuditLog } from '../models/AuditLog.js';
import { seedUsers } from '../seed/seed.js';
import { seedEmployees } from '../seed/seedEmployees.js';
import { seedReference } from '../seed/seedReference.js';
import { searchAudit } from '../services/auditViewerService.js';
import { buildReports } from '../services/reportService.js';

let app, hr, admin, employee;
before(async () => { await startDb(); app = createApp({ sessionSecret: 'test-secret' }); });
after(stopDb);
beforeEach(async () => {
  await clearDb(); await seedUsers({ rounds: 4 }); await seedReference(); await seedEmployees();
  hr = await User.findOne({ email: 'hr@staffhub.test' }).lean();
  admin = await User.findOne({ email: 'admin@staffhub.test' }).lean();
  employee = await User.findOne({ email: 'employee@staffhub.test' }).lean();
});

test('audit viewer filters entries and limits access to HR and admin', async () => {
  await AuditLog.create([
    { actor: hr._id, action: 'leave.approve', entity: 'LeaveRequest', at: new Date('2026-12-01T08:00:00Z'), reason: 'Approved' },
    { actor: admin._id, action: 'user.update', entity: 'User', at: new Date('2026-12-02T08:00:00Z') },
  ]);
  const filtered = await searchAudit(hr, { entity: 'leaveRequest', from: '2026-12-01', to: '2026-12-01' });
  assert.equal(filtered.total, 1);
  assert.equal(filtered.rows[0].action, 'leave.approve');
  await assert.rejects(() => searchAudit(employee, {}), { name: 'ForbiddenError' });
  await assert.rejects(() => searchAudit(hr, { from: 'bad-date' }), /valid date range/);
});

test('HR reports provide required summaries and do not permit employee access', async () => {
  const result = await buildReports(hr);
  assert.ok(Array.isArray(result.employees));
  assert.ok(Array.isArray(result.leaveUsage));
  assert.deepEqual(result.payrollRuns, []);
  await assert.rejects(() => buildReports(employee), { name: 'ForbiddenError' });
});

test('audit and reports routes render for authorized roles and deny employees', async () => {
  const request = (await import('supertest')).default.agent(app);
  const loginPage = await request.get('/login');
  const token = /name="_csrf" value="([^"]+)"/.exec(loginPage.text)[1];
  await request.post('/login').type('form').send({ email: 'hr@staffhub.test', password: 'Passw0rd!', _csrf: token });
  assert.equal((await request.get('/audit')).status, 200);
  assert.equal((await request.get('/reports')).status, 200);
  const employeeAgent = (await import('supertest')).default.agent(app);
  const employeeLogin = await employeeAgent.get('/login');
  const employeeToken = /name="_csrf" value="([^"]+)"/.exec(employeeLogin.text)[1];
  await employeeAgent.post('/login').type('form').send({ email: 'employee@staffhub.test', password: 'Passw0rd!', _csrf: employeeToken });
  assert.equal((await employeeAgent.get('/audit')).status, 403);
  assert.equal((await employeeAgent.get('/reports')).status, 403);
});
