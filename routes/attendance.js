import { Router } from 'express';
import { requireRole } from '../middleware/auth.js';
import { checkIn, checkOut, myMonth, teamDay, STATUS_LABELS, STATUS_BADGES } from '../services/attendanceService.js';
import { ValidationError } from '../utils/errors.js';
import { fmtTime, fmtMinutes, todayKey } from '../utils/time.js';
import { requestCorrection, correctionsForEmployee, reviewCorrection, markAbsences } from '../services/attendanceWorkflowService.js';

export const attendanceRouter = Router();

const text = (value) => (typeof value === 'string' ? value : '');

// Go back to the page the button was on (dashboard or My attendance); never to another site.
function backTo(req) {
  const ref = req.get('Referer');
  try {
    const url = new URL(ref, `${req.protocol}://${req.get('host')}`);
    if (ref && url.host === req.get('host') && ['/', '/attendance/me'].includes(url.pathname)) return url.pathname + url.search;
  } catch {
    /* fall through */
  }
  return '/';
}

// POST /attendance/check-in
attendanceRouter.post('/attendance/check-in', requireRole('employee'), async (req, res, next) => {
  try {
    const record = await checkIn(req.user);
    const late = record.lateMinutes > 0 ? ` You are ${fmtMinutes(record.lateMinutes)} late.` : ' You are on time.';
    req.flash('success', `Checked in at ${fmtTime(record.checkInAt)}.${late}`);
  } catch (err) {
    if (!(err instanceof ValidationError)) return next(err);
    req.flash('error', err.message);
  }
  res.redirect(backTo(req));
});

// POST /attendance/check-out
attendanceRouter.post('/attendance/check-out', requireRole('employee'), async (req, res, next) => {
  try {
    const record = await checkOut(req.user);
    req.flash('success', `Checked out at ${fmtTime(record.checkOutAt)}. Have a good evening!`);
  } catch (err) {
    if (!(err instanceof ValidationError)) return next(err);
    req.flash('error', err.message);
  }
  res.redirect(backTo(req));
});

// GET /attendance/me?month=YYYY-MM
attendanceRouter.get('/attendance/me', requireRole('employee'), async (req, res, next) => {
  try {
    const data = await myMonth(req.user, { month: text(req.query.month) });
    res.render('attendance/me', { title: 'My attendance', ...data, labels: STATUS_LABELS, badges: STATUS_BADGES });
  } catch (err) {
    next(err);
  }
});

attendanceRouter.get('/attendance/corrections', requireRole('employee'), async (req, res, next) => {
  try {
    const requests = await correctionsForEmployee(req.user);
    res.render('attendance/corrections', { title: 'Attendance corrections', requests, values: {}, formError: '' });
  } catch (err) { next(err); }
});

attendanceRouter.post('/attendance/corrections', requireRole('employee'), async (req, res, next) => {
  try {
    await requestCorrection(req.user, req.body);
    req.flash('success', 'Your attendance correction request was sent to your manager.');
    res.redirect('/attendance/corrections');
  } catch (err) {
    if (!(err instanceof ValidationError)) return next(err);
    try {
      const requests = await correctionsForEmployee(req.user);
      res.status(400).render('attendance/corrections', { title: 'Attendance corrections', requests, values: req.body, formError: err.message });
    } catch (loadError) { next(loadError); }
  }
});

attendanceRouter.post('/attendance/corrections/:id/review', requireRole('manager'), async (req, res, next) => {
  try {
    const result = await reviewCorrection(req.user, req.params.id, { decision: text(req.body.decision), reason: text(req.body.reason) });
    req.flash('success', `${result.status === 'approved' ? 'Approved' : 'Rejected'} correction for ${result.employeeName}.`);
  } catch (err) {
    if (!(err instanceof ValidationError)) return next(err);
    req.flash('error', err.message);
  }
  res.redirect('/approvals');
});

attendanceRouter.get('/admin/jobs', requireRole('admin'), (req, res) => {
  res.render('admin/jobs', { title: 'Attendance jobs', today: todayKey() });
});

attendanceRouter.post('/admin/jobs/mark-absences', requireRole('admin'), async (req, res, next) => {
  try {
    const result = await markAbsences(text(req.body.date), { viewer: req.user });
    req.flash('success', `Marked ${result.created} attendance records for ${result.workDate}; ${result.existing} existing records were left unchanged.`);
    res.redirect('/admin/jobs');
  } catch (err) {
    if (!(err instanceof ValidationError)) return next(err);
    req.flash('error', err.message);
    res.redirect('/admin/jobs');
  }
});

// GET /attendance/team?date=YYYY-MM-DD
attendanceRouter.get('/attendance/team', requireRole('manager', 'hr'), async (req, res, next) => {
  try {
    const data = await teamDay(req.user, { date: text(req.query.date) });
    res.render('attendance/team', { title: 'Team attendance', ...data, labels: STATUS_LABELS, badges: STATUS_BADGES });
  } catch (err) {
    next(err);
  }
});
