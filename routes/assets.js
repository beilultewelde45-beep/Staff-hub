import { Router } from 'express';
import { requireRole } from '../middleware/auth.js';
import { list, create, detail, assign, returnAsset, setStatus, mine, acknowledge, ASSET_STATUS_BADGES } from '../services/assetService.js';
import { ASSET_CATEGORIES, ASSET_STATUSES } from '../models/Asset.js';
import { ValidationError } from '../utils/errors.js';

export const assetsRouter = Router();

const text = (value) => (typeof value === 'string' ? value : '');
const FORM_KEYS = ['name', 'category', 'serialNo', 'purchaseDate', 'value'];

// GET /assets?status&q: the register
assetsRouter.get('/assets', requireRole('asset', 'hr'), async (req, res, next) => {
  try {
    const filters = { status: text(req.query.status), q: text(req.query.q) };
    const data = await list(req.user, filters);
    res.render('assets/index', {
      title: 'Assets',
      ...data,
      filters,
      statuses: ASSET_STATUSES,
      badges: ASSET_STATUS_BADGES,
      canEdit: req.user.roles.includes('asset'),
    });
  } catch (err) {
    next(err);
  }
});

function renderNew(res, { status = 200, values = {}, errors = {}, formError = '' } = {}) {
  res.status(status).render('assets/new', {
    title: 'New asset',
    categories: ASSET_CATEGORIES,
    values: { name: '', category: 'Laptop', serialNo: '', purchaseDate: '', value: '', ...values },
    errors,
    formError,
  });
}

assetsRouter.get('/assets/new', requireRole('asset'), (req, res) => renderNew(res));

assetsRouter.post('/assets', requireRole('asset'), async (req, res, next) => {
  const values = Object.fromEntries(FORM_KEYS.map((k) => [k, text(req.body[k])]));
  try {
    const asset = await create(req.user, values);
    req.flash('success', `${asset.tag} ${asset.name} was added to the register.`);
    res.redirect(`/assets/${asset._id}`);
  } catch (err) {
    if (!(err instanceof ValidationError)) return next(err);
    renderNew(res, { status: 400, values, errors: err.details ?? {}, formError: err.message });
  }
});

// GET /assets/:id: detail + history + actions
assetsRouter.get('/assets/:id', requireRole('asset', 'hr'), async (req, res, next) => {
  try {
    const data = await detail(req.user, req.params.id);
    res.render('assets/show', { title: data.asset.tag, ...data, badges: ASSET_STATUS_BADGES, canEdit: req.user.roles.includes('asset') });
  } catch (err) {
    next(err);
  }
});

// Each action: try, flash the result, go back to the asset page.
function action(handler, successMessage) {
  return async (req, res, next) => {
    try {
      const result = await handler(req);
      req.flash('success', successMessage(result));
    } catch (err) {
      if (!(err instanceof ValidationError)) return next(err);
      req.flash('error', err.message);
    }
    res.redirect(`/assets/${req.params.id}`);
  };
}

assetsRouter.post(
  '/assets/:id/assign',
  requireRole('asset'),
  action(
    (req) => assign(req.user, req.params.id, { employee: text(req.body.employee), notes: text(req.body.notes) }),
    (r) => `${r.asset.tag} assigned to ${r.employeeName}. They will be asked to acknowledge it.`,
  ),
);

assetsRouter.post(
  '/assets/:id/return',
  requireRole('asset'),
  action(
    (req) => returnAsset(req.user, req.params.id, { condition: text(req.body.condition), notes: text(req.body.notes) }),
    (r) => `${r.asset.tag} returned (${r.assignment.returnCondition}). Status is now ${r.asset.status}.`,
  ),
);

assetsRouter.post(
  '/assets/:id/status',
  requireRole('asset'),
  action(
    (req) => setStatus(req.user, req.params.id, { status: text(req.body.status), reason: text(req.body.reason) }),
    (a) => `${a.tag} is now ${a.status}.`,
  ),
);

// GET /me/assets: what I hold
assetsRouter.get('/me/assets', requireRole('employee'), async (req, res, next) => {
  try {
    const data = await mine(req.user);
    res.render('me/assets', { title: 'My assets', ...data });
  } catch (err) {
    next(err);
  }
});

// POST /assets/assignments/:id/acknowledge
assetsRouter.post('/assets/assignments/:id/acknowledge', requireRole('employee'), async (req, res, next) => {
  try {
    await acknowledge(req.user, req.params.id);
    req.flash('success', 'Thank you. You confirmed that you received the asset.');
  } catch (err) {
    if (!(err instanceof ValidationError)) return next(err);
    req.flash('error', err.message);
  }
  res.redirect('/me/assets');
});
