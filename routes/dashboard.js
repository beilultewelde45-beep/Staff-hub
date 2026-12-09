import { Router } from 'express';
import { today as attendanceToday, STATUS_LABELS, STATUS_BADGES } from '../services/attendanceService.js';

export const dashboardRouter = Router();

// Role-aware dashboard: each widget is only loaded for the roles that see it.
dashboardRouter.get('/', async (req, res, next) => {
  try {
    const user = req.user;
    const attendance = user.roles.includes('employee') && user.employee ? await attendanceToday(user) : null;
    res.render('dashboard/index', {
      title: 'Dashboard',
      attendance,
      attendanceLabels: STATUS_LABELS,
      attendanceBadges: STATUS_BADGES,
    });
  } catch (err) {
    next(err);
  }
});
