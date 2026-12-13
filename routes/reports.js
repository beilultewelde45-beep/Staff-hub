import { Router } from 'express';
import { requireRole } from '../middleware/auth.js';
import { buildReports } from '../services/reportService.js';

export const reportsRouter = Router();
reportsRouter.get('/reports', requireRole('hr'), async (req, res, next) => {
  try { res.render('reports/index', { title: 'HR reports', report: await buildReports(req.user) }); }
  catch (err) { next(err); }
});
