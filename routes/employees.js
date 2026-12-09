import { Router } from 'express';
import { requireRole } from '../middleware/auth.js';
import { hasAnyRole } from '../config/roles.js';
import { EMPLOYEE_STATUSES } from '../models/Employee.js';
import { listEmployees } from '../services/employeeService.js';
import {
  EMPTY_FORM,
  createEmployee,
  updateEmployee,
  getEmployeeForEdit,
  getFormOptions,
  listDepartments,
} from '../services/employeeAdminService.js';
import { ValidationError } from '../utils/errors.js';

// Routes stay thin: read the request -> call a service -> render or redirect.
// All permission rules live in the services (employeeService / employeeAdminService).
export const employeesRouter = Router();

const text = (value) => (typeof value === 'string' ? value : '');

// Only keep the known form fields, as strings, so a re-shown form can never carry odd data.
const bodyToValues = (body = {}) => Object.fromEntries(Object.keys(EMPTY_FORM).map((key) => [key, text(body[key])]));

async function renderForm(req, res, { status = 200, mode, values, errors = {}, formError = '', employee = null }) {
  const options = await getFormOptions(req.user, { excludeId: employee?.id });
  res.status(status).render('employees/form', {
    title: mode === 'edit' ? 'Edit employee' : 'New employee',
    mode,
    values,
    errors,
    formError,
    employee,
    options,
  });
}

// GET /employees: list with search + filters (hr, payroll, manager = own team only)
employeesRouter.get('/employees', requireRole('hr', 'payroll', 'manager'), async (req, res, next) => {
  try {
    const filters = { q: text(req.query.q), department: text(req.query.department), status: text(req.query.status) };
    const result = await listEmployees(req.user, { ...filters, page: text(req.query.page) });
    const departments = await listDepartments();

    const pageHref = (page) => {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(filters)) if (value) params.set(key, value);
      if (page > 1) params.set('page', String(page));
      const qs = params.toString();
      return qs ? `/employees?${qs}` : '/employees';
    };

    res.render('employees/index', {
      title: 'Employees',
      result,
      filters,
      departments,
      statuses: EMPLOYEE_STATUSES,
      canCreate: hasAnyRole(req.user, ['hr']),
      pageHref,
    });
  } catch (err) {
    next(err);
  }
});

// GET /employees/new: blank form (hr)
employeesRouter.get('/employees/new', requireRole('hr'), async (req, res, next) => {
  try {
    await renderForm(req, res, { mode: 'new', values: EMPTY_FORM });
  } catch (err) {
    next(err);
  }
});

// POST /employees: create (hr). On a validation error we show the form again with what was typed.
employeesRouter.post('/employees', requireRole('hr'), async (req, res, next) => {
  try {
    const { employee, user, temporaryPassword } = await createEmployee(req.user, req.body);
    req.flash('success', `${employee.fullName} was added as ${employee.employeeNo}.`);
    if (temporaryPassword) {
      req.flash('success', `Sign-in created for ${user.email}. Temporary password (shown once, copy it now): ${temporaryPassword}`);
    }
    res.redirect('/employees');
  } catch (err) {
    if (!(err instanceof ValidationError)) return next(err);
    renderForm(req, res, {
      status: 400,
      mode: 'new',
      values: bodyToValues(req.body),
      errors: err.details ?? {},
      formError: err.message,
    }).catch(next);
  }
});

// GET /employees/:id/edit: form filled with the current values (hr)
employeesRouter.get('/employees/:id/edit', requireRole('hr'), async (req, res, next) => {
  try {
    const employee = await getEmployeeForEdit(req.user, req.params.id);
    await renderForm(req, res, { mode: 'edit', values: employee.values, employee });
  } catch (err) {
    next(err);
  }
});

// PATCH /employees/:id: save changes (hr). The HTML form sends POST + a hidden _method=PATCH field.
employeesRouter.patch('/employees/:id', requireRole('hr'), async (req, res, next) => {
  try {
    const result = await updateEmployee(req.user, req.params.id, req.body);
    req.flash('success', result.changed ? 'Employee updated.' : 'No changes to save.');
    if (result.temporaryPassword) {
      req.flash('success', `Sign-in created for ${result.user.email}. Temporary password (shown once, copy it now): ${result.temporaryPassword}`);
    }
    res.redirect('/employees');
  } catch (err) {
    if (!(err instanceof ValidationError)) return next(err);
    getEmployeeForEdit(req.user, req.params.id)
      .then((employee) =>
        renderForm(req, res, {
          status: 400,
          mode: 'edit',
          values: bodyToValues(req.body),
          errors: err.details ?? {},
          formError: err.message,
          employee,
        }),
      )
      .catch(next);
  }
});