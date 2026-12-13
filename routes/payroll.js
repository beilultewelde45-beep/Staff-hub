import { Router } from 'express';
import { requireRole } from '../middleware/auth.js';
import { ValidationError } from '../utils/errors.js';
import {
  listAttendanceMonths, lockAttendanceMonth, preparePayroll, listRuns, getRun,
  submitRun, reviewRun, lockPayrollRun, ownPayslips, ownPayslip,
  createAdjustment, approveAdjustment, listAdjustments, listEmployeesForPayroll,
  createLoan, listLoans, paymentReport,
} from '../services/payrollService.js';

export const payrollRouter = Router();
const text = (v) => typeof v === 'string' ? v : '';
const money = (v) => Math.round(Number(v) || 0);

payrollRouter.get('/attendance/months', requireRole('payroll', 'hr'), async (req, res, next) => {
  try { res.render('payroll/months', { title: 'Attendance months', months: await listAttendanceMonths(req.user) }); }
  catch (err) { next(err); }
});

payrollRouter.post('/attendance/months', requireRole('payroll', 'hr'), async (req, res, next) => {
  try {
    await lockAttendanceMonth(req.user, req.body);
    req.flash('success', `Attendance for ${req.body.year}-${String(req.body.month).padStart(2, '0')} was locked.`);
  } catch (err) { if (!(err instanceof ValidationError)) return next(err); req.flash('error', err.message); }
  res.redirect('/attendance/months');
});

payrollRouter.post('/attendance/months/:year/:month/lock', requireRole('payroll', 'hr'), async (req, res, next) => {
  try {
    await lockAttendanceMonth(req.user, { year: req.params.year, month: req.params.month });
    req.flash('success', `Attendance for ${req.params.year}-${req.params.month} was locked.`);
  } catch (err) { if (!(err instanceof ValidationError)) return next(err); req.flash('error', err.message); }
  res.redirect('/attendance/months');
});

payrollRouter.get('/me/payslips', requireRole('employee'), async (req, res, next) => {
  try { res.render('payroll/myPayslips', { title: 'My payslips', slips: await ownPayslips(req.user) }); }
  catch (err) { next(err); }
});

payrollRouter.get('/me/payslips/:id', requireRole('employee'), async (req, res, next) => {
  try { res.render('payroll/payslip', { title: 'Payslip', slip: await ownPayslip(req.user, req.params.id) }); }
  catch (err) { next(err); }
});

payrollRouter.get('/payroll/adjustments', requireRole('payroll', 'hr'), async (req, res, next) => {
  try {
    const adjustments = await listAdjustments(req.user);
    const runs = req.user.roles.includes('payroll') ? await listRuns(req.user) : [];
    const employees = req.user.roles.includes('payroll') ? await listEmployeesForPayroll(req.user) : [];
    res.render('payroll/adjustments', { title: 'Payroll adjustments', adjustments, runs: runs.filter((r) => r.status === 'locked'), employees, canCreate: req.user.roles.includes('payroll'), isHr: req.user.roles.includes('hr') });
  } catch (err) { next(err); }
});

payrollRouter.post('/payroll/adjustments', requireRole('payroll'), async (req, res, next) => {
  try { await createAdjustment(req.user, req.body); req.flash('success', 'Adjustment sent to HR for approval.'); }
  catch (err) { if (!(err instanceof ValidationError)) return next(err); req.flash('error', err.message); }
  res.redirect('/payroll/adjustments');
});

payrollRouter.post('/payroll/adjustments/:id/approve', requireRole('hr'), async (req, res, next) => {
  try { await approveAdjustment(req.user, req.params.id); req.flash('success', 'Adjustment approved for the next payroll run.'); }
  catch (err) { if (!(err instanceof ValidationError)) return next(err); req.flash('error', err.message); }
  res.redirect('/payroll/adjustments');
});

payrollRouter.get('/loans', requireRole('payroll'), async (req, res, next) => {
  try { res.render('payroll/loans', { title: 'Staff loans', loans: await listLoans(req.user), employees: await listEmployeesForPayroll(req.user) }); }
  catch (err) { next(err); }
});

payrollRouter.post('/loans', requireRole('payroll'), async (req, res, next) => {
  try { await createLoan(req.user, req.body); req.flash('success', 'Loan recorded.'); }
  catch (err) { if (!(err instanceof ValidationError)) return next(err); req.flash('error', err.message); }
  res.redirect('/loans');
});

payrollRouter.get('/payroll', requireRole('payroll', 'hr'), async (req, res, next) => {
  try { res.render('payroll/index', { title: 'Payroll', runs: await listRuns(req.user), canPrepare: req.user.roles.includes('payroll') }); }
  catch (err) { next(err); }
});

payrollRouter.post('/payroll', requireRole('payroll'), async (req, res, next) => {
  try {
    const run = await preparePayroll(req.user, req.body);
    req.flash('success', `Draft payroll for ${run.year}-${String(run.month).padStart(2, '0')} prepared.`);
    res.redirect(`/payroll/${run._id}`);
  } catch (err) { if (!(err instanceof ValidationError)) return next(err); req.flash('error', err.message); res.redirect('/payroll'); }
});

payrollRouter.get('/payroll/:id/report.csv', requireRole('payroll', 'hr'), async (req, res, next) => {
  try {
    const rows = await paymentReport(req.user, req.params.id);
    const cell = (v) => {
      const s = String(v ?? '');
      return `"${( /^[=+@-]/.test(s) ? `'${s}` : s).replaceAll('"', '""')}"`;
    };
    const csv = ['Employee No,Employee,Bank,Bank Account,Net UGX', ...rows.map((r) => [r.employee.employeeNo, `${r.employee.firstName} ${r.employee.lastName}`, r.payment?.bankName, r.payment?.bankAccountNo, money(r.net)].map(cell).join(','))].join('\r\n');
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="staffhub-payment-${req.params.id}.csv"`);
    res.send(csv);
  } catch (err) { if (err instanceof ValidationError) return res.status(400).send(err.message); next(err); }
});

payrollRouter.get('/payroll/:id', requireRole('payroll', 'hr'), async (req, res, next) => {
  try { res.render('payroll/show', { title: 'Payroll run', ...await getRun(req.user, req.params.id), isHr: req.user.roles.includes('hr'), isPayroll: req.user.roles.includes('payroll') }); }
  catch (err) { next(err); }
});

payrollRouter.post('/payroll/:id/submit', requireRole('payroll'), async (req, res, next) => {
  try { await submitRun(req.user, req.params.id); req.flash('success', 'Payroll sent to HR for approval.'); }
  catch (err) { if (!(err instanceof ValidationError)) return next(err); req.flash('error', err.message); }
  res.redirect(`/payroll/${req.params.id}`);
});

payrollRouter.post('/payroll/:id/approve', requireRole('hr'), async (req, res, next) => {
  try { await reviewRun(req.user, req.params.id, { decision: 'approve' }); req.flash('success', 'Payroll approved. The Payroll Officer can now lock it and release payslips.'); }
  catch (err) { if (err instanceof ValidationError) req.flash('error', err.message); else return next(err); }
  res.redirect(`/payroll/${req.params.id}`);
});

payrollRouter.post('/payroll/:id/reject', requireRole('hr'), async (req, res, next) => {
  try { await reviewRun(req.user, req.params.id, { decision: 'reject', reason: text(req.body.reason) }); req.flash('success', 'Payroll returned with a reason.'); }
  catch (err) { if (err instanceof ValidationError) req.flash('error', err.message); else return next(err); }
  res.redirect(`/payroll/${req.params.id}`);
});

payrollRouter.post('/payroll/:id/lock', requireRole('payroll'), async (req, res, next) => {
  try { await lockPayrollRun(req.user, req.params.id); req.flash('success', 'Payroll locked and payslips published.'); }
  catch (err) { if (err instanceof ValidationError) req.flash('error', err.message); else return next(err); }
  res.redirect(`/payroll/${req.params.id}`);
});
