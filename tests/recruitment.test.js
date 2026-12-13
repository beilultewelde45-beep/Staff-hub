import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startDb, stopDb, clearDb } from './helpers/db.js';
import { csrfFrom, login, newAgent } from './helpers/http.js';
import { createApp } from '../app.js';
import { User } from '../models/User.js';
import { Employee } from '../models/Employee.js';
import { Department } from '../models/Department.js';
import { Application } from '../models/Application.js';
import { Offer } from '../models/Offer.js';
import { Compensation } from '../models/Compensation.js';
import { LeaveBalance } from '../models/LeaveBalance.js';
import { OnboardingChecklist } from '../models/OnboardingChecklist.js';
import { AuditLog } from '../models/AuditLog.js';
import { seedUsers } from '../seed/seed.js';
import { seedEmployees } from '../seed/seedEmployees.js';
import { seedReference } from '../seed/seedReference.js';
import {
  createRequisition, reviewRequisition, createVacancy, publishVacancy,
  applyToVacancy, publicVacancies, updateApplicationStatus, scheduleInterview,
  draftOffer, submitOffer, reviewOffer, sendOffer, recordOfferResponse,
  convertAcceptedOffer,
} from '../services/recruitmentService.js';

const at = (s) => new Date(s);
const now = at('2026-12-13T09:00:00Z');
let app;
let manager;
let hr;
let recruiter;
let admin;
let department;

before(async () => {
  await startDb();
  app = createApp({ sessionSecret: 'test-secret', loginRateLimit: 1000 });
});
after(stopDb);
beforeEach(async () => {
  await clearDb();
  await seedUsers({ rounds: 4 });
  await seedReference();
  await seedEmployees();
  manager = await User.findOne({ email: 'manager@staffhub.test' }).lean();
  hr = await User.findOne({ email: 'hr@staffhub.test' }).lean();
  recruiter = await User.findOne({ email: 'recruiter@staffhub.test' }).lean();
  admin = await User.findOne({ email: 'admin@staffhub.test' }).lean();
  department = await Department.findOne({ name: 'Sales' }).lean();
});

async function approvedVacancy() {
  const req = await createRequisition(manager, { department: String(department._id), jobTitle: 'Sales Analyst', headcount: '1', justification: 'The team needs help with reporting.' });
  await reviewRequisition(hr, req._id, { decision: 'approve' });
  const vacancy = await createVacancy(recruiter, { requisition: String(req._id), title: 'Sales Analyst', description: 'Prepare and explain sales reports.', closingDate: '2027-01-31' });
  await publishVacancy(recruiter, vacancy._id);
  return vacancy;
}

describe('requisition and public recruitment', () => {
  test('manager request needs HR approval before a vacancy may be created or advertised', async () => {
    const req = await createRequisition(manager, { department: String(department._id), jobTitle: 'Sales Analyst', headcount: '1', justification: 'Reporting workload.' });
    await assert.rejects(() => createVacancy(recruiter, { requisition: String(req._id), title: 'Sales Analyst', description: 'Role.', closingDate: '2027-01-31' }), /Only an HR-approved requisition/);
    await assert.rejects(() => reviewRequisition(hr, req._id, { decision: 'reject' }), /reason is required/);
    await reviewRequisition(hr, req._id, { decision: 'reject', reason: 'No current budget.' });
    await assert.rejects(() => createVacancy(recruiter, { requisition: String(req._id), title: 'Sales Analyst', description: 'Role.', closingDate: '2027-01-31' }), /Only an HR-approved requisition/);
  });

  test('published careers page is public, closing date is inclusive, duplicates are normalized', async () => {
    const vacancy = await approvedVacancy();
    assert.equal((await publicVacancies({ now })).some((v) => String(v._id) === String(vacancy._id)), true);
    const a = await applyToVacancy(vacancy.slug, { fullName: 'Jane Achen', email: 'Jane@Example.com', phone: '+256700000001' }, { now });
    assert.equal(a.email, 'jane@example.com');
    await assert.rejects(() => applyToVacancy(vacancy.slug, { fullName: 'Jane Achen', email: ' jane@EXAMPLE.com ' }, { now }), /already applied/);
    await assert.rejects(() => applyToVacancy(vacancy.slug, { fullName: 'Late Person', email: 'late@example.com' }, { now: at('2027-02-01T00:00:01Z') }), /not found or closed/);
  });

  test('public pages render without sign-in and recruiter pages enforce roles', async () => {
    const vacancy = await approvedVacancy();
    const publicAgent = newAgent(app);
    assert.equal((await publicAgent.get('/careers')).status, 200);
    const detail = await publicAgent.get(`/careers/${vacancy.slug}`);
    assert.equal(detail.status, 200);
    const application = await publicAgent.post(`/careers/${vacancy.slug}/apply`).type('form').send({ fullName: 'Public Applicant', email: 'public@example.com', _csrf: csrfFrom(detail.text) });
    assert.equal(application.status, 302);
    const hrAgent = newAgent(app);
    await login(hrAgent, 'hr@staffhub.test', 'Passw0rd!');
    assert.equal((await hrAgent.get('/vacancies')).status, 200);
    assert.equal((await hrAgent.get(`/vacancies/${vacancy._id}/pipeline`)).status, 200);
    const employeeAgent = newAgent(app);
    await login(employeeAgent, 'employee@staffhub.test', 'Passw0rd!');
    assert.equal((await employeeAgent.get('/vacancies')).status, 403);
  });
});

describe('interviews, offers, hiring and onboarding', () => {
  test('offer lifecycle gates sending and converts an accepted candidate exactly once', async () => {
    const vacancy = await approvedVacancy();
    const application = await applyToVacancy(vacancy.slug, { fullName: 'Amina Nakato', email: 'amina@example.com', phone: '+256700000002' }, { now });
    await updateApplicationStatus(recruiter, application._id, { status: 'shortlisted' });
    const interview = await scheduleInterview(recruiter, application._id, { scheduledAt: '2027-01-10T10:30', mode: 'online', notes: 'Panel interview' });
    assert.equal(interview.scheduledAt.toISOString(), '2027-01-10T07:30:00.000Z');
    const offer = await draftOffer(recruiter, application._id, { basicSalary: '1,800,000', startDate: '2027-02-01' });
    await assert.rejects(() => sendOffer(recruiter, offer._id), /Only an approved offer/);
    await submitOffer(recruiter, offer._id);
    await assert.rejects(() => reviewOffer(recruiter, offer._id, { decision: 'approve' }), { name: 'ForbiddenError' });
    await reviewOffer(hr, offer._id, { decision: 'approve' });
    await sendOffer(recruiter, offer._id);
    await recordOfferResponse(recruiter, offer._id, { decision: 'accepted' });
    const hired = await convertAcceptedOffer(hr, offer._id);
    const employee = await Employee.findById(hired.employee._id).lean();
    assert.equal(employee.firstName, 'Amina');
    assert.equal(employee.lastName, 'Nakato');
    assert.equal(employee.sourceApplication.toString(), application._id.toString());
    assert.equal(employee.status, 'onboarding');
    assert.equal((await Compensation.findOne({ employee: employee._id })).basicSalary, 1_800_000);
    assert.ok(await LeaveBalance.exists({ employee: employee._id }));
    assert.equal((await OnboardingChecklist.findOne({ employee: employee._id })).tasks.length, 4);
    assert.equal(await Application.countDocuments({ employee: employee._id }), 1);
    assert.equal(await AuditLog.countDocuments({ action: 'offer.convert' }), 1);
    await assert.rejects(() => convertAcceptedOffer(hr, offer._id), /not been converted/);
  });

  test('only HR can convert offers; offer must be accepted first', async () => {
    const vacancy = await approvedVacancy();
    const application = await applyToVacancy(vacancy.slug, { fullName: 'Brian Okello', email: 'brian@example.com' }, { now });
    await updateApplicationStatus(recruiter, application._id, { status: 'shortlisted' });
    const offer = await draftOffer(recruiter, application._id, { basicSalary: '900000', startDate: '2027-02-01' });
    await assert.rejects(() => convertAcceptedOffer(admin, offer._id), { name: 'ForbiddenError' });
    await assert.rejects(() => convertAcceptedOffer(hr, offer._id), /accepted offer/);
  });
});
