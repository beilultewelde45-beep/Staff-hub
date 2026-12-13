import { Router } from 'express';
import { requireRole } from '../middleware/auth.js';
import { ValidationError } from '../utils/errors.js';
import { closeExitCase, completeClearance, deactivateLeavers, employeesForExit, getExitCase, listExitCases, openExitCase } from '../services/offboardingService.js';

export const offboardingRouter = Router();
const text = (v) => typeof v === 'string' ? v : '';

offboardingRouter.get('/exits', requireRole('hr', 'manager', 'asset', 'payroll', 'employee', 'admin'), async (req, res, next) => {
  try { res.render('offboarding/index', { title: 'Offboarding', cases: await listExitCases(req.user), canOpen: req.user.roles.includes('hr') }); }
  catch (err) { next(err); }
});

offboardingRouter.get('/exits/new', requireRole('hr'), async (req, res, next) => {
  try { res.render('offboarding/new', { title: 'Open exit case', employees: await employeesForExit(req.user) }); }
  catch (err) { next(err); }
});

offboardingRouter.post('/exits', requireRole('hr'), async (req, res, next) => {
  try { const c = await openExitCase(req.user, req.body); req.flash('success', 'Exit case opened. Clearance is now in progress.'); res.redirect(`/exits/${c._id}`); }
  catch (err) { if (!(err instanceof ValidationError)) return next(err); req.flash('error', err.message); res.redirect('/exits/new'); }
});

offboardingRouter.get('/exits/:id', requireRole('hr', 'manager', 'asset', 'payroll', 'employee', 'admin'), async (req, res, next) => {
  try { res.render('offboarding/show', { title: 'Exit clearance', exitCase: await getExitCase(req.user, req.params.id), viewer: req.user }); }
  catch (err) { next(err); }
});

offboardingRouter.post('/exits/:id/items/:key/done', requireRole('hr', 'manager', 'asset', 'payroll', 'employee', 'admin'), async (req, res, next) => {
  try { await completeClearance(req.user, req.params.id, req.params.key, { notes: text(req.body.notes) }); req.flash('success', 'Clearance item completed.'); }
  catch (err) { if (!(err instanceof ValidationError)) return next(err); req.flash('error', err.message); }
  res.redirect(`/exits/${req.params.id}`);
});

offboardingRouter.post('/exits/:id/close', requireRole('hr'), async (req, res, next) => {
  try { await closeExitCase(req.user, req.params.id); req.flash('success', 'Exit case closed. The account will be deactivated after the last working day.'); }
  catch (err) { if (!(err instanceof ValidationError)) return next(err); req.flash('error', err.message); }
  res.redirect(`/exits/${req.params.id}`);
});

offboardingRouter.post('/admin/jobs/deactivate-leavers', requireRole('admin'), async (req, res, next) => {
  try { const result = await deactivateLeavers({ viewer: req.user }); req.flash('success', `Deactivated ${result.deactivated} employee account(s).`); }
  catch (err) { next(err); return; }
  res.redirect('/admin/jobs');
});
