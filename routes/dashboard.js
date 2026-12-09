import { Router } from 'express';
import { STATUS_LABELS, STATUS_BADGES } from '../services/attendanceService.js';
import { forUser } from '../services/dashboardService.js';

export const dashboardRouter = Router();

// Role-aware dashboard: each widget is only loaded for the roles that see it.
dashboardRouter.get('/', async (req, res, next) => {
  try {
    const widgets = await forUser(req.user);
    res.render('dashboard/index', {
      title: 'Dashboard',
      widgets,
      attendance: widgets.me?.attendance ?? null,
      attendanceLabels: STATUS_LABELS,
      attendanceBadges: STATUS_BADGES,
    });
  } catch (err) {
    next(err);
  }
});
