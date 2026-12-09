import { Router } from 'express';
import { requireRole } from '../middleware/auth.js';
import { getMyProfile } from '../services/myProfileService.js';
import { submit, listMine, listForReview, review } from '../services/changeRequestService.js';
import { ValidationError } from '../utils/errors.js';

export const changeRequestsRouter = Router();

const text = (value) => (typeof value === 'string' ? value : '');
const REQUEST_KEYS = ['field', 'firstName', 'lastName', 'otherNames', 'bankName', 'bankAccountNo', 'nationalId', 'requestNote'];

// ---------- employee side: /me/change-requests ----------

async function renderMine(req, res, { status = 200, body = {}, errors = {}, formError = '' } = {}) {
  const [{ profile }, requests] = await Promise.all([getMyProfile(req.user), listMine(req.user)]);
  const pendingFields = requests.filter((r) => r.status === 'pending').map((r) => r.field);
  // The legal-name form starts with the current names; after a mistake, whatever the person typed wins.
  const typed = Object.fromEntries(REQUEST_KEYS.filter((key) => typeof body[key] === 'string').map((key) => [key, body[key]]));
  const values = {
    firstName: profile.firstName,
    lastName: profile.lastName,
    otherNames: profile.otherNames ?? '',
    bankName: '',
    bankAccountNo: '',
    nationalId: '',
    requestNote: '',
    ...typed,
  };
  res.status(status).render('me/change-requests', {
    title: 'Request a change',
    profile,
    requests,
    pendingFields,
    values,
    errors,
    formError,
    openField: text(body.field),
  });
}

// GET /me/change-requests: the forms and my previous requests
changeRequestsRouter.get('/me/change-requests', requireRole('employee'), async (req, res, next) => {
  try {
    await renderMine(req, res);
  } catch (err) {
    next(err);
  }
});

// POST /me/change-requests: send a request to HR
changeRequestsRouter.post('/me/change-requests', requireRole('employee'), async (req, res, next) => {
  try {
    await submit(req.user, req.body);
    req.flash('success', 'Your request was sent to HR. Nothing changes until HR approves it.');
    res.redirect('/me/change-requests');
  } catch (err) {
    if (!(err instanceof ValidationError)) return next(err);
    renderMine(req, res, { status: 400, body: req.body, errors: err.details ?? {}, formError: err.message }).catch(next);
  }
});

// ---------- HR side: /change-requests ----------

// GET /change-requests?status=pending|approved|rejected|all
changeRequestsRouter.get('/change-requests', requireRole('hr'), async (req, res, next) => {
  try {
    const wanted = text(req.query.status);
    const status = ['pending', 'approved', 'rejected', 'all'].includes(wanted) ? wanted : 'pending';
    const { requests, counts } = await listForReview(req.user, { status });
    res.render('changeRequests/index', { title: 'Change requests', requests, counts, status });
  } catch (err) {
    next(err);
  }
});

// POST /change-requests/:id/review  (decision = approve | reject, reason required to reject)
changeRequestsRouter.post('/change-requests/:id/review', requireRole('hr'), async (req, res, next) => {
  try {
    const result = await review(req.user, req.params.id, { decision: text(req.body.decision), reason: text(req.body.reason) });
    const verb = result.status === 'approved' ? 'Approved' : 'Rejected';
    req.flash('success', `${verb}: ${result.fieldLabel} request for ${result.employeeName}.`);
  } catch (err) {
    if (!(err instanceof ValidationError)) return next(err);
    req.flash('error', err.message); // e.g. "A reason is required to reject a request."
  }
  res.redirect('/change-requests');
});