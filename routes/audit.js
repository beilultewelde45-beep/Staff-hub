import { Router } from 'express';
import { requireRole } from '../middleware/auth.js';
import { ValidationError } from '../utils/errors.js';
import { searchAudit } from '../services/auditViewerService.js';

export const auditRouter = Router();
auditRouter.get('/audit', requireRole('hr', 'admin'), async (req, res, next) => {
  try { res.render('audit/index', { title: 'Audit log', result: await searchAudit(req.user, req.query) }); }
  catch (err) { if (!(err instanceof ValidationError)) return next(err); req.flash('error', err.message); res.redirect('/audit'); }
});
