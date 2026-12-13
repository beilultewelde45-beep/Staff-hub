import { Router } from 'express';
import { requireRole } from '../middleware/auth.js';
import { ValidationError } from '../utils/errors.js';
import { createPerformanceReview, performancePageData } from '../services/performanceService.js';

export const performanceRouter = Router();
performanceRouter.get('/performance', requireRole('manager', 'employee'), async (req, res, next) => {
  try { res.render('performance/index', { title: 'Performance reviews', ...await performancePageData(req.user) }); }
  catch (err) { next(err); }
});

performanceRouter.post('/performance', requireRole('manager'), async (req, res, next) => {
  try {
    await createPerformanceReview(req.user, req.body);
    req.flash('success', 'Performance review recorded.');
  } catch (err) {
    if (!(err instanceof ValidationError)) return next(err);
    req.flash('error', err.message);
  }
  res.redirect('/performance');
});
