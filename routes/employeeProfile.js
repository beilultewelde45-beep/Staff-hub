import { Router } from 'express';
import { hasAnyRole } from '../config/roles.js';
import { getProfile } from '../services/employeeService.js';
import { canViewCompensation, getFor, update } from '../services/compensationService.js';
import { fmt } from '../utils/time.js';
import { ValidationError } from '../utils/errors.js';

// Profile pages: /employees/:id (Overview), /job, /compensation.
// No requireRole here on purpose: an employee may open THEIR OWN profile, so the services decide
// (employeeService.getProfile for the profile, compensationService for pay). They throw 403 when not allowed.
export const employeeProfileRouter = Router();

const text = (value) => (typeof value === 'string' ? value : '');

// ---------- helpers for the pay form (pure functions) ----------
const MAX_ALLOWANCE_ROWS = 20;
const PAY_TEXT_KEYS = ['basicSalary', 'bankName', 'bankAccountNo', 'nationalId', 'tin', 'nssfNo', 'effectiveFrom'];

/** Allowance rows arrive as allowanceName0/allowanceAmount0, allowanceName1/... (plain HTML form fields). */
export function readAllowanceRows(body = {}) {
  const rows = [];
  for (let i = 0; i < MAX_ALLOWANCE_ROWS; i += 1) {
    const name = body[`allowanceName${i}`];
    const amount = body[`allowanceAmount${i}`];
    if (name === undefined && amount === undefined) continue;
    rows.push({ name: text(name), amount: text(amount) });
  }
  return rows;
}

/** Always show at least 4 rows and one spare blank row, so HR can add an allowance. */
export function padRows(rows) {
  const out = rows.slice(0, MAX_ALLOWANCE_ROWS);
  const target = Math.min(MAX_ALLOWANCE_ROWS, Math.max(4, out.length + 1));
  while (out.length < target) out.push({ name: '', amount: '' });
  return out;
}

/** What to send to compensationService.update: a field that is missing from the form is left unchanged. */
export function changesFromBody(body = {}) {
  const changes = {};
  for (const key of PAY_TEXT_KEYS) if (typeof body[key] === 'string') changes[key] = body[key];
  const rows = readAllowanceRows(body);
  if (rows.length) changes.allowances = rows;
  return changes;
}

function valuesFromRecord(pay) {
  return {
    basicSalary: pay ? String(pay.basicSalary) : '',
    allowances: pay ? pay.allowances.map((a) => ({ name: a.name, amount: String(a.amount) })) : [],
    bankName: pay?.bankName ?? '',
    bankAccountNo: pay?.bankAccountNo ?? '',
    nationalId: pay?.nationalId ?? '',
    tin: pay?.tin ?? '',
    nssfNo: pay?.nssfNo ?? '',
    effectiveFrom: pay?.effectiveFrom ? fmt(pay.effectiveFrom, 'YYYY-MM-DD') : '',
    reason: '',
  };
}

function valuesFromBody(body = {}) {
  return {
    ...Object.fromEntries(PAY_TEXT_KEYS.map((key) => [key, text(body[key])])),
    allowances: readAllowanceRows(body),
    reason: text(body.reason),
  };
}

// ---------- shared by every tab ----------
const headerFlags = (req, profile) => ({
  profile,
  showCompensation: canViewCompensation(req.user, profile._id),
  canEdit: hasAnyRole(req.user, ['hr']),
  canList: hasAnyRole(req.user, ['hr', 'payroll', 'manager']),
});

function renderCompensation(req, res, { status = 200, profile, pay, values, formError = '' }) {
  res.status(status).render('employees/compensation', {
    title: `${profile.fullName} · Compensation`,
    tab: 'compensation',
    ...headerFlags(req, profile),
    pay,
    values: { ...values, allowances: padRows(values.allowances) },
    formError,
  });
}

// GET /employees/:id  (Overview tab)
employeeProfileRouter.get('/employees/:id', async (req, res, next) => {
  try {
    const profile = await getProfile(req.user, req.params.id);
    res.render('employees/overview', { title: profile.fullName, tab: 'overview', ...headerFlags(req, profile) });
  } catch (err) {
    next(err);
  }
});

// GET /employees/:id/job  (Job tab)
employeeProfileRouter.get('/employees/:id/job', async (req, res, next) => {
  try {
    const profile = await getProfile(req.user, req.params.id);
    res.render('employees/job', { title: `${profile.fullName} · Job`, tab: 'job', ...headerFlags(req, profile) });
  } catch (err) {
    next(err);
  }
});

// GET /employees/:id/compensation  (hr, payroll, or the employee themselves; everyone else gets 403)
employeeProfileRouter.get('/employees/:id/compensation', async (req, res, next) => {
  try {
    const pay = await getFor(req.user, req.params.id); // permission is checked here first
    const profile = await getProfile(req.user, req.params.id);
    renderCompensation(req, res, { profile, pay, values: valuesFromRecord(pay) });
  } catch (err) {
    next(err);
  }
});

// PATCH /employees/:id/compensation  (hr only; the service enforces it). Form sends POST + hidden _method=PATCH.
employeeProfileRouter.patch('/employees/:id/compensation', async (req, res, next) => {
  try {
    const result = await update(req.user, req.params.id, changesFromBody(req.body), { reason: text(req.body.reason) });
    req.flash('success', result.changed ? 'Pay details saved.' : 'No changes to save.');
    res.redirect(`/employees/${req.params.id}/compensation`);
  } catch (err) {
    if (!(err instanceof ValidationError)) return next(err);
    Promise.all([getFor(req.user, req.params.id), getProfile(req.user, req.params.id)])
      .then(([pay, profile]) =>
        renderCompensation(req, res, { status: 400, profile, pay, values: valuesFromBody(req.body), formError: err.message }),
      )
      .catch(next);
  }
});