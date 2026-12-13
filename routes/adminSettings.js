import { Router } from 'express';
import { requireRole } from '../middleware/auth.js';
import { ValidationError } from '../utils/errors.js';
import { getSettings, updateSettings } from '../services/settingsService.js';

export const adminSettingsRouter = Router();
const list = (v) => Array.isArray(v) ? v : v === undefined ? [] : [v];

adminSettingsRouter.get('/admin/settings', requireRole('admin'), async (req, res, next) => {
  try { res.render('admin/settings', { title: 'System settings', settings: await getSettings() }); }
  catch (err) { next(err); }
});

adminSettingsRouter.patch('/admin/settings', requireRole('admin'), async (req, res, next) => {
  const from = list(req.body.payeFrom), to = list(req.body.payeTo), rate = list(req.body.payeRate), base = list(req.body.payeBase);
  const count = Math.max(from.length, to.length, rate.length, base.length);
  const payeBands = Array.from({ length: count }, (_, i) => ({ from: from[i], to: to[i], rate: rate[i], base: base[i] }));
  try {
    await updateSettings(req.user, { ...req.body, payeBands });
    req.flash('success', 'System settings saved.');
  } catch (err) {
    if (!(err instanceof ValidationError)) return next(err);
    req.flash('error', err.message);
  }
  res.redirect('/admin/settings');
});
