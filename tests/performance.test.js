import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startDb, stopDb, clearDb } from './helpers/db.js';
import { csrfFrom, login, newAgent } from './helpers/http.js';
import { createApp } from '../app.js';
import { User } from '../models/User.js';
import { Employee } from '../models/Employee.js';
import { PerformanceReview } from '../models/PerformanceReview.js';
import { AuditLog } from '../models/AuditLog.js';
import { seedUsers, DEMO_PASSWORD } from '../seed/seed.js';
import { seedEmployees } from '../seed/seedEmployees.js';
import { createPerformanceReview, listPerformanceReviews } from '../services/performanceService.js';

let app, manager, employee, recruiter, hr;
before(async () => { await startDb(); app = createApp({ sessionSecret: 'test-secret' }); });
after(stopDb);
beforeEach(async () => {
  await clearDb(); await seedUsers({ rounds: 4 }); await seedEmployees();
  manager = await User.findOne({ email: 'manager@staffhub.test' }).lean();
  employee = await User.findOne({ email: 'employee@staffhub.test' }).lean();
  recruiter = await User.findOne({ email: 'recruiter@staffhub.test' }).lean();
  hr = await User.findOne({ email: 'hr@staffhub.test' }).lean();
});

describe('simple manager performance reviews', () => {
  test('manager rates a direct report; that employee can read only their own review', async () => {
    const review = await createPerformanceReview(manager, {
      employee: String(employee.employee), period: '2026 H2', rating: '4', comments: 'Reliable and collaborative.',
    });
    const managerReviews = await listPerformanceReviews(manager);
    const ownReviews = await listPerformanceReviews(employee);
    assert.equal(managerReviews.length, 1);
    assert.equal(ownReviews.length, 1);
    assert.equal(String(ownReviews[0]._id), String(review._id));
    assert.ok(await AuditLog.exists({ action: 'performance.review.submit', entityId: review._id }));
    const audit = await AuditLog.findOne({ entityId: review._id }).lean();
    assert.equal(JSON.stringify(audit.after).includes('Reliable'), false);
  });

  test('manager cannot review an employee outside their team; employees and HR cannot submit reviews', async () => {
    await assert.rejects(() => createPerformanceReview(manager, {
      employee: String(hr.employee), period: '2026', rating: 3, comments: 'Not a direct report.',
    }), { name: 'ForbiddenError' });
    await assert.rejects(() => createPerformanceReview(employee, {
      employee: String(employee.employee), period: '2026', rating: 3, comments: 'Self review.',
    }), { name: 'ForbiddenError' });
    await assert.rejects(() => createPerformanceReview(hr, {
      employee: String(employee.employee), period: '2026', rating: 3, comments: 'HR review.',
    }), { name: 'ForbiddenError' });
  });

  test('validates rating, period and comments and prevents duplicate period reviews', async () => {
    const data = { employee: String(employee.employee), period: '2026', rating: 3, comments: 'Good work.' };
    await assert.rejects(() => createPerformanceReview(manager, { ...data, rating: 6 }), /rating.*1 to 5/i);
    await assert.rejects(() => createPerformanceReview(manager, { ...data, period: ' ' }), /period/i);
    await assert.rejects(() => createPerformanceReview(manager, { ...data, comments: '  ' }), /comments/i);
    await createPerformanceReview(manager, data);
    await assert.rejects(() => createPerformanceReview(manager, data), /already exists/);
    assert.equal(await PerformanceReview.countDocuments(), 1);
  });

  test('pages enforce roles and employees cannot post reviews', async () => {
    const managerAgent = newAgent(app);
    await login(managerAgent, 'manager@staffhub.test', DEMO_PASSWORD);
    assert.equal((await managerAgent.get('/performance')).status, 200);
    const employeeAgent = newAgent(app);
    await login(employeeAgent, 'employee@staffhub.test', DEMO_PASSWORD);
    assert.equal((await employeeAgent.get('/performance')).status, 200);
    assert.equal((await employeeAgent.get('/performance')).text.includes('Team member'), false);
    const page = await employeeAgent.get('/performance');
    assert.equal((await employeeAgent.post('/performance').type('form').send({
      _csrf: csrfFrom(page.text), employee: employee.employee, period: '2026', rating: 5, comments: 'Forged review',
    })).status, 403);
    const hrAgent = newAgent(app);
    await login(hrAgent, 'hr@staffhub.test', DEMO_PASSWORD);
    assert.equal((await hrAgent.get('/performance')).status, 200); // HR's employee role gives access only to their own reviews
    assert.equal((await hrAgent.get('/performance')).text.includes('Team member'), false);
    assert.equal((await hrAgent.post('/performance')).status, 403);
  });
});
