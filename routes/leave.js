import { Router } from 'express';
import { requireRole } from '../middleware/auth.js';
import {
  listTypes,
  listMine,
  preview,
  submit,
  cancel,
  review,
  pendingFor,
  upcomingFor,
  deciderNames,
  LEAVE_STATUS_LABELS,
  LEAVE_STATUS_BADGES,
  HR_APPROVAL_THRESHOLD_DAYS,
} from '../services/leaveService.js';
import { listForReview } from '../services/changeRequestService.js';
import { pendingCorrectionsFor } from '../services/attendanceWorkflowService.js';
import { ValidationError } from '../utils/errors.js';
import { todayKey } from '../utils/time.js';
import { getSettings } from '../services/settingsService.js';

export const leaveRouter = Router();

const text = (value) => (typeof value === 'string' ? value : '');
const FORM_KEYS = ['leaveType', 'startDate', 'endDate', 'reason'];
const labels = { statusLabels: LEAVE_STATUS_LABELS, statusBadges: LEAVE_STATUS_BADGES };

// GET /leave: my balances and requests
leaveRouter.get('/leave', requireRole('employee'), async (req, res, next) => {
  try {
    const data = await listMine(req.user);
    const deciders = await deciderNames(data.requests);
    res.render('leave/index', { title: 'Leave', ...data, deciders, ...labels });
  } catch (err) {
    next(err);
  }
});

async function renderForm(req, res, { status = 200, values = {}, errors = {}, formError = '' } = {}) {
  const [types, mine, settings] = await Promise.all([listTypes(), listMine(req.user), getSettings()]);
  const today = todayKey();
  res.status(status).render('leave/new', {
    title: 'Request leave',
    types,
    balances: mine.balances,
    hasManager: mine.hasManager,
    threshold: settings.hrApprovalThresholdDays ?? HR_APPROVAL_THRESHOLD_DAYS,
    today,
    values: { leaveType: '', startDate: '', endDate: '', reason: '', ...values },
    errors,
    formError,
  });
}

// GET /leave/new: request form
leaveRouter.get('/leave/new', requireRole('employee'), async (req, res, next) => {
  try {
    await renderForm(req, res);
  } catch (err) {
    next(err);
  }
});

// GET /leave/preview?leaveType&startDate&endDate → JSON (live working-day count on the form)
leaveRouter.get('/leave/preview', requireRole('employee'), async (req, res, next) => {
  try {
    const result = await preview(req.user, { leaveType: text(req.query.leaveType), startDate: text(req.query.startDate), endDate: text(req.query.endDate) });
    res.json({ ok: true, ...result });
  } catch (err) {
    if (err instanceof ValidationError) return res.json({ ok: false, message: err.message });
    next(err);
  }
});

// POST /leave: send a request
leaveRouter.post('/leave', requireRole('employee'), async (req, res, next) => {
  const values = Object.fromEntries(FORM_KEYS.map((k) => [k, text(req.body[k])]));
  try {
    const request = await submit(req.user, values);
    const who = request.status === 'pending_hr' ? 'HR' : 'your manager';
    req.flash('success', `Leave request sent: ${request.workingDays} working day${request.workingDays === 1 ? '' : 's'}, waiting for ${who}.`);
    res.redirect('/leave');
  } catch (err) {
    if (!(err instanceof ValidationError)) return next(err);
    renderForm(req, res, { status: 400, values, errors: err.details ?? {}, formError: err.message }).catch(next);
  }
});

// POST /leave/:id/cancel
leaveRouter.post('/leave/:id/cancel', requireRole('employee'), async (req, res, next) => {
  try {
    await cancel(req.user, req.params.id);
    req.flash('success', 'Request cancelled. The days are back in your balance.');
  } catch (err) {
    if (!(err instanceof ValidationError)) return next(err);
    req.flash('error', err.message);
  }
  res.redirect('/leave');
});

// POST /leave/:id/review  (decision = approve | reject; reason required to reject)
leaveRouter.post('/leave/:id/review', requireRole('manager', 'hr'), async (req, res, next) => {
  try {
    const result = await review(req.user, req.params.id, { decision: text(req.body.decision), reason: text(req.body.reason) });
    const msg = {
      approved: `Approved: leave for ${result.employeeName}.`,
      pending_hr: `Approved: leave for ${result.employeeName}. It now goes to HR for final approval.`,
      rejected: `Rejected: leave for ${result.employeeName}.`,
    }[result.status];
    req.flash('success', msg);
  } catch (err) {
    if (!(err instanceof ValidationError)) return next(err);
    req.flash('error', err.message);
  }
  res.redirect('/approvals');
});

// GET /approvals: everything waiting for this manager / HR person
leaveRouter.get('/approvals', requireRole('manager', 'hr'), async (req, res, next) => {
  try {
    const isHr = req.user.roles.includes('hr');
    const [leave, upcoming, changeRequests, corrections] = await Promise.all([
      pendingFor(req.user),
      upcomingFor(req.user),
      isHr ? listForReview(req.user, { status: 'pending' }) : null,
      req.user.roles.includes('manager') ? pendingCorrectionsFor(req.user) : [],
    ]);
    res.render('approvals/index', {
      title: 'Approvals',
      leave,
      upcoming,
      changeRequestCount: changeRequests?.counts.pending ?? 0,
      corrections,
      isHr,
      ...labels,
    });
  } catch (err) {
    next(err);
  }
});
