// Recruitment, offers, hiring conversion, and onboarding.
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { Application } from '../models/Application.js';
import { Compensation } from '../models/Compensation.js';
import { Department } from '../models/Department.js';
import { Employee } from '../models/Employee.js';
import { LeaveBalance } from '../models/LeaveBalance.js';
import { LeaveType } from '../models/LeaveType.js';
import { Interview } from '../models/Interview.js';
import { OnboardingChecklist } from '../models/OnboardingChecklist.js';
import { Offer } from '../models/Offer.js';
import { Requisition } from '../models/Requisition.js';
import { User } from '../models/User.js';
import { Vacancy } from '../models/Vacancy.js';
import { ForbiddenError, NotFoundError, ValidationError } from '../utils/errors.js';
import { hashPassword } from '../utils/password.js';
import { isDateKey, kampalaDateTime, todayKey } from '../utils/time.js';
import { log } from './auditService.js';

const ID_RE = /^[0-9a-fA-F]{24}$/;
const str = (v) => typeof v === 'string' ? v.trim() : '';
const hasRole = (u, role) => Boolean(u?.roles?.includes(role));
const sameId = (a, b) => Boolean(a) && Boolean(b) && String(a) === String(b);
const safeId = (id, label) => { if (!ID_RE.test(String(id))) throw new NotFoundError(`${label} not found.`); };

function requireRole(user, ...roles) {
  if (!roles.some((r) => hasRole(user, r))) throw new ForbiddenError();
}

function slugFor(title, id) {
  const base = title.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 70) || 'vacancy';
  return `${base}-${String(id).slice(-6)}`;
}

function closingOpen(vacancy, now = new Date()) {
  return vacancy.status === 'published' && vacancy.closingDate >= todayKey(now);
}

export async function listRequisitions(viewer) {
  requireRole(viewer, 'manager', 'hr', 'recruiter');
  const filter = {};
  if (!hasRole(viewer, 'hr') && !hasRole(viewer, 'recruiter')) {
    if (!viewer.employee) throw new ForbiddenError();
    filter.requestedBy = viewer.employee;
  }
  return Requisition.find(filter).sort({ createdAt: -1 }).populate('department', 'name').populate('requestedBy', 'firstName lastName employeeNo').populate('decision.by', 'displayName').lean();
}

export async function requisitionOptions(viewer) {
  requireRole(viewer, 'manager');
  return Department.find().sort({ name: 1 }).lean();
}

export async function createRequisition(viewer, input) {
  requireRole(viewer, 'manager');
  if (!viewer.employee || !(await Employee.exists({ _id: viewer.employee, status: { $in: ['active', 'onboarding'] } }))) throw new ForbiddenError('A current employee profile is required.');
  const department = str(input.department);
  const jobTitle = str(input.jobTitle);
  const justification = str(input.justification);
  const headcount = Number(str(input.headcount));
  const min = str(input.budgetSalaryMin) ? Number(String(input.budgetSalaryMin).replace(/[ ,]/g, '')) : null;
  const max = str(input.budgetSalaryMax) ? Number(String(input.budgetSalaryMax).replace(/[ ,]/g, '')) : null;
  if (!ID_RE.test(department) || !(await Department.exists({ _id: department }))) throw new ValidationError('Choose a valid department.');
  if (!jobTitle || jobTitle.length > 120 || !justification || justification.length > 1000) throw new ValidationError('Job title and justification are required (within their length limits).');
  if (!Number.isInteger(headcount) || headcount < 1 || headcount > 100) throw new ValidationError('Headcount must be a whole number from 1 to 100.');
  if ((min !== null && (!Number.isInteger(min) || min < 0)) || (max !== null && (!Number.isInteger(max) || max < 0)) || (min !== null && max !== null && max < min)) throw new ValidationError('Salary budget must be non-negative whole UGX amounts, with maximum not below minimum.');
  return mongoose.connection.transaction(async (session) => {
    const [r] = await Requisition.create([{ requestedBy: viewer.employee, department, jobTitle, justification, headcount, budgetSalaryMin: min, budgetSalaryMax: max }], { session });
    await log({ actor: viewer, action: 'requisition.submit', entity: 'Requisition', entityId: r._id, after: { jobTitle, headcount, department }, session });
    return r.toObject();
  });
}

export async function reviewRequisition(viewer, id, { decision, reason = '' } = {}) {
  requireRole(viewer, 'hr'); safeId(id, 'Requisition');
  if (!['approve', 'reject'].includes(decision)) throw new ValidationError('Choose approve or reject.');
  const cleanReason = str(reason);
  if (decision === 'reject' && !cleanReason) throw new ValidationError('A reason is required to reject a requisition.');
  return mongoose.connection.transaction(async (session) => {
    const r = await Requisition.findOneAndUpdate({ _id: id, status: 'submitted' }, {
      $set: { status: decision === 'approve' ? 'approved' : 'rejected', decision: { by: viewer._id, at: new Date(), reason: cleanReason } },
    }, { new: true, session });
    if (!r) throw new ValidationError('This requisition has already been decided.');
    await log({ actor: viewer, action: `requisition.${decision}`, entity: 'Requisition', entityId: r._id, after: { status: r.status }, reason: cleanReason, session });
    return r.toObject();
  });
}

export async function listVacancies(viewer, { now = new Date() } = {}) {
  requireRole(viewer, 'recruiter', 'hr');
  return Vacancy.find().sort({ createdAt: -1 }).populate('requisition', 'jobTitle status department').lean().then((rows) => rows.map((v) => ({ ...v, applicationsCount: undefined, open: closingOpen(v, now) })));
}

export async function approvedRequisitions(viewer) {
  requireRole(viewer, 'recruiter');
  const used = await Vacancy.distinct('requisition');
  return Requisition.find({ status: 'approved', _id: { $nin: used } }).sort({ createdAt: -1 }).populate('department', 'name').lean();
}

export async function createVacancy(viewer, input) {
  requireRole(viewer, 'recruiter');
  const requisitionId = str(input.requisition);
  safeId(requisitionId, 'Requisition');
  const requisition = await Requisition.findById(requisitionId).lean();
  if (!requisition || requisition.status !== 'approved') throw new ValidationError('Only an HR-approved requisition can become a vacancy.');
  if (await Vacancy.exists({ requisition: requisition._id })) throw new ValidationError('A vacancy already exists for this requisition.');
  const title = str(input.title) || requisition.jobTitle;
  const description = str(input.description);
  const closingDate = str(input.closingDate);
  if (!title || title.length > 120 || !description || description.length > 5000) throw new ValidationError('Enter a title and job description.');
  if (!isDateKey(closingDate) || closingDate < todayKey()) throw new ValidationError('Closing date must be today or later.');
  const vacancy = await Vacancy.create({ requisition: requisition._id, title, description, requirements: str(input.requirements).slice(0, 5000), location: str(input.location) || 'Uganda', closingDate, slug: slugFor(title, requisition._id) });
  await log({ actor: viewer, action: 'vacancy.create', entity: 'Vacancy', entityId: vacancy._id, after: { title, requisition: requisition._id } });
  return vacancy.toObject();
}

export async function publishVacancy(viewer, id) {
  requireRole(viewer, 'recruiter'); safeId(id, 'Vacancy');
  const vacancy = await Vacancy.findById(id).populate('requisition', 'status').lean();
  if (!vacancy) throw new NotFoundError('Vacancy not found.');
  if (vacancy.requisition.status !== 'approved') throw new ValidationError('The position requisition must be approved before advertising.');
  const changed = await Vacancy.findOneAndUpdate({ _id: id, status: 'draft' }, { $set: { status: 'published', publishedBy: viewer._id } }, { new: true });
  if (!changed) throw new ValidationError('Only a draft vacancy can be published.');
  await log({ actor: viewer, action: 'vacancy.publish', entity: 'Vacancy', entityId: id, before: { status: 'draft' }, after: { status: 'published' } });
  return changed.toObject();
}

export async function closeVacancy(viewer, id) {
  requireRole(viewer, 'recruiter'); safeId(id, 'Vacancy');
  const v = await Vacancy.findOneAndUpdate({ _id: id, status: 'published' }, { $set: { status: 'closed' } }, { new: true });
  if (!v) throw new ValidationError('Only a published vacancy can be closed.');
  await log({ actor: viewer, action: 'vacancy.close', entity: 'Vacancy', entityId: id, before: { status: 'published' }, after: { status: 'closed' } });
  return v.toObject();
}

export async function publicVacancies({ now = new Date() } = {}) {
  const rows = await Vacancy.find({ status: 'published', closingDate: { $gte: todayKey(now) } }).sort({ closingDate: 1 }).lean();
  return rows;
}

export async function publicVacancy(slug, { now = new Date() } = {}) {
  const v = await Vacancy.findOne({ slug, status: 'published', closingDate: { $gte: todayKey(now) } }).lean();
  if (!v) throw new NotFoundError('Vacancy not found or closed.');
  return v;
}

export async function applyToVacancy(slug, input, { now = new Date() } = {}) {
  const vacancy = await publicVacancy(slug, { now });
  const fullName = str(input.fullName);
  const email = str(input.email).toLowerCase();
  const phone = str(input.phone);
  const cvUrl = str(input.cvUrl);
  if (!fullName || fullName.length > 160 || fullName.split(/\s+/).length < 2) throw new ValidationError('Enter your full name (first and last name).');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 160) throw new ValidationError('Enter a valid email address.');
  if (phone.length > 40 || str(input.coverLetter).length > 5000) throw new ValidationError('Application details are too long.');
  if (cvUrl && !/^https?:\/\//i.test(cvUrl)) throw new ValidationError('CV link must start with http:// or https://.');
  try {
    const application = await Application.create({ vacancy: vacancy._id, fullName, email, phone, coverLetter: str(input.coverLetter), cvUrl });
    await log({ actor: null, action: 'application.submit', entity: 'Application', entityId: application._id, after: { vacancy: vacancy._id, email } });
    return application.toObject();
  } catch (err) {
    if (err?.code === 11000) throw new ValidationError('You have already applied to this vacancy with that email address.');
    throw err;
  }
}

export async function pipeline(viewer, vacancyId) {
  requireRole(viewer, 'recruiter', 'hr'); safeId(vacancyId, 'Vacancy');
  const vacancy = await Vacancy.findById(vacancyId).populate('requisition').lean();
  if (!vacancy) throw new NotFoundError('Vacancy not found.');
  const applications = await Application.find({ vacancy: vacancyId }).sort({ createdAt: 1 }).lean();
  const ids = applications.map((a) => a._id);
  const [interviews, offers] = await Promise.all([
    Interview.find({ application: { $in: ids } }).sort({ scheduledAt: 1 }).lean(),
    Offer.find({ application: { $in: ids } }).lean(),
  ]);
  return { vacancy, applications: applications.map((a) => ({ ...a, interviews: interviews.filter((i) => sameId(i.application, a._id)), offer: offers.find((o) => sameId(o.application, a._id)) ?? null })) };
}

export async function listOffers(viewer) {
  requireRole(viewer, 'recruiter', 'hr');
  return Offer.find().sort({ createdAt: -1 }).populate({ path: 'application', populate: { path: 'vacancy', select: 'title' } }).populate('approval.by', 'displayName').lean();
}

export async function updateApplicationStatus(viewer, id, { status, reason = '' } = {}) {
  requireRole(viewer, 'recruiter'); safeId(id, 'Application');
  if (!['shortlisted', 'rejected'].includes(status)) throw new ValidationError('Choose shortlist or reject.');
  const cleanReason = str(reason);
  if (status === 'rejected' && !cleanReason) throw new ValidationError('A reason is required to reject an application.');
  const application = await Application.findOneAndUpdate({ _id: id, status: { $in: ['submitted', 'shortlisted', 'interview'] } }, {
    $set: { status, rejectionReason: status === 'rejected' ? cleanReason : '' },
  }, { new: true });
  if (!application) throw new ValidationError('This application cannot be moved to that stage.');
  await log({ actor: viewer, action: `application.${status}`, entity: 'Application', entityId: id, after: { status }, reason: cleanReason });
  return application.toObject();
}

export async function scheduleInterview(viewer, applicationId, input) {
  requireRole(viewer, 'recruiter'); safeId(applicationId, 'Application');
  const application = await Application.findById(applicationId);
  if (!application || !['shortlisted', 'interview'].includes(application.status)) throw new ValidationError('Shortlist the candidate before scheduling an interview.');
  const local = str(input.scheduledAt);
  const [date, time] = local.split('T');
  if (!isDateKey(date) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time ?? '')) throw new ValidationError('Choose a valid interview date and time.');
  const scheduledAt = kampalaDateTime(date, time);
  const mode = str(input.mode);
  if (!['in_person', 'phone', 'online'].includes(mode)) throw new ValidationError('Choose an interview mode.');
  const interview = await Interview.create({ application: application._id, scheduledAt, mode, notes: str(input.notes).slice(0, 2000) });
  application.status = 'interview';
  await application.save();
  await log({ actor: viewer, action: 'interview.schedule', entity: 'Interview', entityId: interview._id, after: { application: application._id, scheduledAt, mode } });
  return interview.toObject();
}

export async function draftOffer(viewer, applicationId, input) {
  requireRole(viewer, 'recruiter'); safeId(applicationId, 'Application');
  const application = await Application.findById(applicationId).populate('vacancy').lean();
  if (!application || !['shortlisted', 'interview', 'offered'].includes(application.status)) throw new ValidationError('Shortlist the candidate before drafting an offer.');
  const salary = Number(String(input.basicSalary ?? '').replace(/[ ,]/g, ''));
  const startDate = str(input.startDate);
  if (!Number.isInteger(salary) || salary < 0) throw new ValidationError('Salary must be a whole non-negative UGX amount.');
  if (!isDateKey(startDate) || startDate < todayKey()) throw new ValidationError('Choose a valid start date today or later.');
  const requisition = await Requisition.findById(application.vacancy.requisition).lean();
  const offer = await Offer.create({ application: application._id, jobTitle: application.vacancy.title, department: requisition.department, manager: requisition.requestedBy, basicSalary: salary, startDate: kampalaDateTime(startDate, '00:00') });
  application.status = 'offered';
  await Application.updateOne({ _id: application._id }, { $set: { status: 'offered' } });
  await log({ actor: viewer, action: 'offer.draft', entity: 'Offer', entityId: offer._id, after: { application: application._id, basicSalary: salary, startDate } });
  return offer.toObject();
}

export async function submitOffer(viewer, id) {
  requireRole(viewer, 'recruiter'); safeId(id, 'Offer');
  const offer = await Offer.findOneAndUpdate({ _id: id, status: 'draft' }, { $set: { status: 'pending_approval' } }, { new: true });
  if (!offer) throw new ValidationError('Only a draft offer can be submitted for approval.');
  await log({ actor: viewer, action: 'offer.submit', entity: 'Offer', entityId: id, after: { status: offer.status } });
  return offer.toObject();
}

export async function reviewOffer(viewer, id, { decision, reason = '' } = {}) {
  requireRole(viewer, 'hr'); safeId(id, 'Offer');
  if (!['approve', 'reject'].includes(decision)) throw new ValidationError('Choose approve or reject.');
  const cleanReason = str(reason);
  if (decision === 'reject' && !cleanReason) throw new ValidationError('A reason is required to reject an offer.');
  const status = decision === 'approve' ? 'approved' : 'rejected';
  const offer = await Offer.findOneAndUpdate({ _id: id, status: 'pending_approval' }, { $set: { status, approval: { by: viewer._id, at: new Date(), reason: cleanReason } } }, { new: true });
  if (!offer) throw new ValidationError('This offer is not waiting for approval.');
  await log({ actor: viewer, action: `offer.${decision}`, entity: 'Offer', entityId: id, after: { status }, reason: cleanReason });
  return offer.toObject();
}

export async function sendOffer(viewer, id) {
  requireRole(viewer, 'recruiter'); safeId(id, 'Offer');
  const offer = await Offer.findOneAndUpdate({ _id: id, status: 'approved' }, { $set: { status: 'sent', sentAt: new Date() } }, { new: true });
  if (!offer) throw new ValidationError('Only an approved offer can be sent.');
  await log({ actor: viewer, action: 'offer.send', entity: 'Offer', entityId: id, after: { status: 'sent' } });
  return offer.toObject();
}

export async function recordOfferResponse(viewer, id, { decision } = {}) {
  requireRole(viewer, 'recruiter'); safeId(id, 'Offer');
  if (!['accepted', 'declined'].includes(decision)) throw new ValidationError('Record accepted or declined.');
  const offer = await Offer.findOneAndUpdate({ _id: id, status: 'sent' }, { $set: { status: decision, respondedAt: new Date() } }, { new: true });
  if (!offer) throw new ValidationError('Only a sent offer can receive a candidate response.');
  await Application.updateOne({ _id: offer.application }, { $set: { status: decision === 'accepted' ? 'offered' : 'rejected' } });
  await log({ actor: viewer, action: `offer.${decision}`, entity: 'Offer', entityId: id, after: { status: decision } });
  return offer.toObject();
}

async function userForRole(role, session) {
  return User.findOne({ roles: role, isActive: true }).session(session).lean();
}

export async function convertAcceptedOffer(viewer, id) {
  requireRole(viewer, 'hr'); safeId(id, 'Offer');
  return mongoose.connection.transaction(async (session) => {
    const offer = await Offer.findOne({ _id: id, status: 'accepted', employee: null }).session(session).lean();
    if (!offer) throw new ValidationError('Only an accepted offer that has not been converted can be hired.');
    const application = await Application.findById(offer.application).session(session).lean();
    if (!application) throw new NotFoundError('Application not found.');
    if (await User.exists({ email: application.email }).session(session)) throw new ValidationError('A user account already uses this candidate email. Resolve the duplicate before conversion.');
    const parts = application.fullName.split(/\s+/);
    if (parts.length < 2) throw new ValidationError('Candidate name must include first and last name before conversion.');
    const vacancy = await Vacancy.findById(application.vacancy).session(session).lean();
    const req = await Requisition.findById(vacancy.requisition).session(session).lean();
    const password = crypto.randomBytes(18).toString('base64url');
    const passwordHash = await hashPassword(password);
    const employee = new Employee({
      firstName: parts[0], lastName: parts.at(-1), otherNames: parts.slice(1, -1).join(' '),
      workEmail: application.email, phone: application.phone,
      department: offer.department, jobTitle: offer.jobTitle, manager: offer.manager,
      hireDate: offer.startDate, status: 'onboarding', sourceApplication: application._id,
    });
    employee.$session(session);
    await employee.save({ session });
    const user = await User.create([{ email: application.email, displayName: application.fullName, passwordHash, roles: ['employee'], employee: employee._id }], { session }).then(([u]) => u);
    await Compensation.create([{ employee: employee._id, basicSalary: offer.basicSalary, effectiveFrom: offer.startDate }], { session });
    const types = await LeaveType.find({ active: true, annualAllowance: { $ne: null } }).session(session).lean();
    for (const type of types) await LeaveBalance.updateOne(
      { employee: employee._id, leaveType: type._id, year: Number(todayKey(offer.startDate).slice(0, 4)) },
      { $setOnInsert: { allocated: type.annualAllowance, used: 0, pending: 0 } }, { upsert: true, session },
    );
    const [hr, managerUser, asset] = await Promise.all([
      userForRole('hr', session),
      offer.manager ? User.findOne({ employee: offer.manager, roles: 'manager', isActive: true }).session(session).lean() : null,
      userForRole('asset', session),
    ]);
    const tasks = [
      { title: 'Review employee documents', assigneeRole: 'hr', assignee: hr?._id ?? viewer._id },
      { title: 'Introduce the employee to the team', assigneeRole: 'manager', assignee: managerUser?._id ?? null },
      { title: 'Review StaffHub profile and workplace policies', assigneeRole: 'employee', assignee: user._id },
      { title: 'Issue required company assets', assigneeRole: 'asset', assignee: asset?._id ?? null },
    ];
    await OnboardingChecklist.create([{ employee: employee._id, tasks }], { session });
    const claimed = await Offer.updateOne({ _id: offer._id, status: 'accepted', employee: null }, { $set: { employee: employee._id } }, { session });
    if (!claimed.modifiedCount) throw new ValidationError('This offer has already been converted.');
    await Application.updateOne({ _id: application._id, employee: null }, { $set: { employee: employee._id, status: 'hired' } }, { session });
    await log({ actor: viewer, action: 'offer.convert', entity: 'Offer', entityId: offer._id, after: { employee: employee._id, sourceApplication: application._id }, session });
    return { employee: { _id: employee._id, employeeNo: employee.employeeNo, fullName: application.fullName }, user: { _id: user._id, email: user.email }, temporaryPassword: password };
  });
}

export async function onboardingList(viewer) {
  let employeeIds = [];
  if (hasRole(viewer, 'hr')) return OnboardingChecklist.find().sort({ createdAt: -1 }).populate('employee', 'firstName lastName employeeNo status').populate('tasks.assignee', 'displayName').lean();
  if (hasRole(viewer, 'asset')) {
    const rows = await OnboardingChecklist.find({ 'tasks.assigneeRole': 'asset' }).sort({ createdAt: -1 }).populate('employee', 'firstName lastName employeeNo status').populate('tasks.assignee', 'displayName').lean();
    return rows.map((r) => ({ ...r, tasks: r.tasks.filter((t) => t.assigneeRole === 'asset') }));
  }
  if (hasRole(viewer, 'manager') && viewer.employee) employeeIds = await Employee.find({ manager: viewer.employee }).distinct('_id');
  else if (hasRole(viewer, 'employee') && viewer.employee) employeeIds = [viewer.employee];
  const filter = employeeIds.length ? { employee: { $in: employeeIds } } : { 'tasks.assigneeRole': hasRole(viewer, 'asset') ? 'asset' : '__none__' };
  const rows = await OnboardingChecklist.find(filter).sort({ createdAt: -1 }).populate('employee', 'firstName lastName employeeNo status').populate('tasks.assignee', 'displayName').lean();
  return rows.map((r) => ({ ...r, tasks: r.tasks.filter((t) => !t.assignee || sameId(t.assignee._id, viewer._id)) }));
}

export async function completeOnboardingTask(viewer, checklistId, taskId) {
  safeId(checklistId, 'Checklist'); safeId(taskId, 'Task');
  const checklist = await OnboardingChecklist.findById(checklistId).populate('employee', 'manager').lean();
  if (!checklist) throw new NotFoundError('Onboarding checklist not found.');
  const task = checklist.tasks.find((t) => sameId(t._id, taskId));
  if (!task) throw new NotFoundError('Onboarding task not found.');
  const roleAllowed = hasRole(viewer, task.assigneeRole);
  const ownerAllowed = !task.assignee || sameId(task.assignee, viewer._id);
  const managerAllowed = task.assigneeRole === 'manager' && sameId(checklist.employee.manager, viewer.employee);
  if (!roleAllowed || (!ownerAllowed && !managerAllowed && !hasRole(viewer, 'hr'))) throw new ForbiddenError('This onboarding task is assigned to another role or person.');
  if (task.done) throw new ValidationError('This onboarding task is already complete.');
  await OnboardingChecklist.updateOne({ _id: checklistId, 'tasks._id': taskId, 'tasks.done': false }, { $set: { 'tasks.$.done': true, 'tasks.$.doneBy': viewer._id, 'tasks.$.doneAt': new Date() } });
  await log({ actor: viewer, action: 'onboarding.task.complete', entity: 'OnboardingChecklist', entityId: checklistId, after: { taskId, title: task.title } });
}

export const recruitmentService = { listRequisitions, requisitionOptions, createRequisition, reviewRequisition, listVacancies, approvedRequisitions, createVacancy, publishVacancy, closeVacancy, publicVacancies, publicVacancy, applyToVacancy, pipeline, listOffers, updateApplicationStatus, scheduleInterview, draftOffer, submitOffer, reviewOffer, sendOffer, recordOfferResponse, convertAcceptedOffer, onboardingList, completeOnboardingTask };
