import { Router } from 'express';
import { requireRole } from '../middleware/auth.js';
import { ValidationError } from '../utils/errors.js';
import {
  listRequisitions, requisitionOptions, createRequisition, reviewRequisition,
  listVacancies, approvedRequisitions, createVacancy, publishVacancy, closeVacancy,
  publicVacancies, publicVacancy, applyToVacancy, pipeline, listOffers,
  updateApplicationStatus, scheduleInterview, draftOffer, submitOffer,
  reviewOffer, sendOffer, recordOfferResponse, convertAcceptedOffer,
  onboardingList, completeOnboardingTask,
} from '../services/recruitmentService.js';

export const careersRouter = Router();
export const recruitmentRouter = Router();
const text = (v) => typeof v === 'string' ? v : '';

careersRouter.get('/careers', async (req, res, next) => {
  try { res.render('careers/index', { title: 'Open jobs', vacancies: await publicVacancies(), layout: 'layouts/public' }); }
  catch (err) { next(err); }
});

careersRouter.get('/careers/:slug', async (req, res, next) => {
  try { res.render('careers/show', { title: 'Apply for a job', vacancy: await publicVacancy(req.params.slug), values: {}, formError: '', layout: 'layouts/public' }); }
  catch (err) { next(err); }
});

careersRouter.post('/careers/:slug/apply', async (req, res, next) => {
  try {
    await applyToVacancy(req.params.slug, req.body);
    req.flash('success', 'Your application was received. Thank you for applying.');
    res.redirect('/careers');
  } catch (err) {
    if (!(err instanceof ValidationError)) return next(err);
    try {
      const vacancy = await publicVacancy(req.params.slug);
      res.status(400).render('careers/show', { title: 'Apply for a job', vacancy, values: req.body, formError: err.message, layout: 'layouts/public' });
    } catch (loadError) { next(loadError); }
  }
});

recruitmentRouter.get('/requisitions', requireRole('manager', 'hr', 'recruiter'), async (req, res, next) => {
  try {
    const requisitions = await listRequisitions(req.user);
    const departments = req.user.roles.includes('manager') ? await requisitionOptions(req.user) : [];
    res.render('recruitment/requisitions', { title: 'Position requests', requisitions, departments, canRequest: req.user.roles.includes('manager'), isHr: req.user.roles.includes('hr') });
  } catch (err) { next(err); }
});

recruitmentRouter.post('/requisitions', requireRole('manager'), async (req, res, next) => {
  try { await createRequisition(req.user, req.body); req.flash('success', 'Position request sent to HR.'); res.redirect('/requisitions'); }
  catch (err) { if (!(err instanceof ValidationError)) return next(err); req.flash('error', err.message); res.redirect('/requisitions'); }
});

recruitmentRouter.post('/requisitions/:id/review', requireRole('hr'), async (req, res, next) => {
  try { await reviewRequisition(req.user, req.params.id, { decision: text(req.body.decision), reason: text(req.body.reason) }); req.flash('success', 'Position request reviewed.'); }
  catch (err) { if (!(err instanceof ValidationError)) return next(err); req.flash('error', err.message); }
  res.redirect('/requisitions');
});

recruitmentRouter.get('/vacancies', requireRole('recruiter', 'hr'), async (req, res, next) => {
  try { res.render('recruitment/vacancies', { title: 'Vacancies', vacancies: await listVacancies(req.user), requisitions: req.user.roles.includes('recruiter') ? await approvedRequisitions(req.user) : [], canRecruit: req.user.roles.includes('recruiter') }); }
  catch (err) { next(err); }
});

recruitmentRouter.post('/vacancies', requireRole('recruiter'), async (req, res, next) => {
  try { await createVacancy(req.user, req.body); req.flash('success', 'Draft vacancy created. Publish it when ready.'); }
  catch (err) { if (!(err instanceof ValidationError)) return next(err); req.flash('error', err.message); }
  res.redirect('/vacancies');
});

recruitmentRouter.post('/vacancies/:id/publish', requireRole('recruiter'), async (req, res, next) => {
  try { await publishVacancy(req.user, req.params.id); req.flash('success', 'Vacancy published to the public careers page.'); }
  catch (err) { if (!(err instanceof ValidationError)) return next(err); req.flash('error', err.message); }
  res.redirect('/vacancies');
});

recruitmentRouter.post('/vacancies/:id/close', requireRole('recruiter'), async (req, res, next) => {
  try { await closeVacancy(req.user, req.params.id); req.flash('success', 'Vacancy closed.'); }
  catch (err) { if (!(err instanceof ValidationError)) return next(err); req.flash('error', err.message); }
  res.redirect('/vacancies');
});

recruitmentRouter.get('/vacancies/:id/pipeline', requireRole('recruiter', 'hr'), async (req, res, next) => {
  try { res.render('recruitment/pipeline', { title: 'Candidate pipeline', ...await pipeline(req.user, req.params.id), isHr: req.user.roles.includes('hr') }); }
  catch (err) { next(err); }
});

recruitmentRouter.post('/applications/:id/status', requireRole('recruiter'), async (req, res, next) => {
  try { await updateApplicationStatus(req.user, req.params.id, { status: text(req.body.status), reason: text(req.body.reason) }); req.flash('success', 'Application stage updated.'); }
  catch (err) { if (!(err instanceof ValidationError)) return next(err); req.flash('error', err.message); }
  res.redirect(text(req.get('Referer')).startsWith(`${req.protocol}://${req.get('host')}/vacancies/`) ? req.get('Referer') : '/vacancies');
});

recruitmentRouter.post('/applications/:id/interviews', requireRole('recruiter'), async (req, res, next) => {
  try { await scheduleInterview(req.user, req.params.id, req.body); req.flash('success', 'Interview scheduled.'); }
  catch (err) { if (!(err instanceof ValidationError)) return next(err); req.flash('error', err.message); }
  res.redirect(text(req.get('Referer')).startsWith(`${req.protocol}://${req.get('host')}/vacancies/`) ? req.get('Referer') : '/vacancies');
});

recruitmentRouter.post('/applications/:id/offer', requireRole('recruiter'), async (req, res, next) => {
  try { await draftOffer(req.user, req.params.id, req.body); req.flash('success', 'Offer drafted and ready to submit for HR approval.'); }
  catch (err) { if (!(err instanceof ValidationError)) return next(err); req.flash('error', err.message); }
  res.redirect('/offers');
});

recruitmentRouter.get('/offers', requireRole('recruiter', 'hr'), async (req, res, next) => {
  try { res.render('recruitment/offers', { title: 'Offers', offers: await listOffers(req.user), isHr: req.user.roles.includes('hr'), isRecruiter: req.user.roles.includes('recruiter') }); }
  catch (err) { next(err); }
});

recruitmentRouter.post('/offers/:id/submit', requireRole('recruiter'), async (req, res, next) => {
  try { await submitOffer(req.user, req.params.id); req.flash('success', 'Offer sent to HR for approval.'); }
  catch (err) { if (!(err instanceof ValidationError)) return next(err); req.flash('error', err.message); }
  res.redirect('/offers');
});

recruitmentRouter.post('/offers/:id/review', requireRole('hr'), async (req, res, next) => {
  try { await reviewOffer(req.user, req.params.id, { decision: text(req.body.decision), reason: text(req.body.reason) }); req.flash('success', 'Offer reviewed.'); }
  catch (err) { if (!(err instanceof ValidationError)) return next(err); req.flash('error', err.message); }
  res.redirect('/offers');
});

recruitmentRouter.post('/offers/:id/send', requireRole('recruiter'), async (req, res, next) => {
  try { await sendOffer(req.user, req.params.id); req.flash('success', 'Offer marked as sent to the candidate.'); }
  catch (err) { if (!(err instanceof ValidationError)) return next(err); req.flash('error', err.message); }
  res.redirect('/offers');
});

recruitmentRouter.post('/offers/:id/respond', requireRole('recruiter'), async (req, res, next) => {
  try { await recordOfferResponse(req.user, req.params.id, { decision: text(req.body.decision) }); req.flash('success', 'Candidate response recorded.'); }
  catch (err) { if (!(err instanceof ValidationError)) return next(err); req.flash('error', err.message); }
  res.redirect('/offers');
});

recruitmentRouter.post('/offers/:id/convert', requireRole('hr'), async (req, res, next) => {
  try {
    const result = await convertAcceptedOffer(req.user, req.params.id);
    req.flash('success', `Hired ${result.employee.fullName} (${result.employee.employeeNo}). Temporary sign-in password (copy once): ${result.temporaryPassword}`);
  } catch (err) { if (!(err instanceof ValidationError)) return next(err); req.flash('error', err.message); }
  res.redirect('/offers');
});

recruitmentRouter.get('/onboarding', requireRole('hr', 'manager', 'employee', 'asset'), async (req, res, next) => {
  try { res.render('recruitment/onboarding', { title: 'Onboarding', checklists: await onboardingList(req.user) }); }
  catch (err) { next(err); }
});

recruitmentRouter.post('/onboarding/:id/tasks/:taskId/done', requireRole('hr', 'manager', 'employee', 'asset'), async (req, res, next) => {
  try { await completeOnboardingTask(req.user, req.params.id, req.params.taskId); req.flash('success', 'Onboarding task completed.'); }
  catch (err) { if (!(err instanceof ValidationError)) return next(err); req.flash('error', err.message); }
  res.redirect('/onboarding');
});

