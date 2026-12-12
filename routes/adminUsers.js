import { Router } from 'express';
import { requireRole } from '../middleware/auth.js';
import { ROLE_KEYS, ROLE_LABELS } from '../config/roles.js';
import {
  listUsers,
  getUserDetail,
  getFormOptions,
  createUser,
  changeRoles,
  setActive,
  normalizeRoles,
} from '../services/userAdminService.js';
import { ValidationError } from '../utils/errors.js';

// /admin/users: administrators manage sign-in accounts. Every route is admin only (the service checks too).
export const adminUsersRouter = Router();

const text = (value) => (typeof value === 'string' ? value : '');
const admin = requireRole('admin');

async function renderNewForm(req, res, { status = 200, body = {}, errors = {}, formError = '' } = {}) {
  const options = await getFormOptions(req.user);
  res.status(status).render('admin/users/form', {
    title: 'New user',
    values: { email: text(body.email), displayName: text(body.displayName), employee: text(body.employee), roles: normalizeRoles(body.roles) },
    errors,
    formError,
    options,
    ROLE_KEYS,
    ROLE_LABELS,
  });
}

// GET /admin/users?q=&status=
adminUsersRouter.get('/admin/users', admin, async (req, res, next) => {
  try {
    const filters = { q: text(req.query.q), status: ['active', 'inactive'].includes(text(req.query.status)) ? text(req.query.status) : '' };
    const { users, counts } = await listUsers(req.user, filters);
    res.render('admin/users/index', { title: 'Users', users, counts, filters });
  } catch (err) {
    next(err);
  }
});

// GET /admin/users/new
adminUsersRouter.get('/admin/users/new', admin, async (req, res, next) => {
  try {
    await renderNewForm(req, res);
  } catch (err) {
    next(err);
  }
});

// POST /admin/users: create. The temporary password is shown once, in the message after the redirect.
adminUsersRouter.post('/admin/users', admin, async (req, res, next) => {
  try {
    const { user, temporaryPassword } = await createUser(req.user, req.body);
    req.flash('success', `Account created for ${user.email}.`);
    req.flash('success', `Temporary password (shown once, copy it now): ${temporaryPassword}`);
    res.redirect('/admin/users');
  } catch (err) {
    if (!(err instanceof ValidationError)) return next(err);
    renderNewForm(req, res, { status: 400, body: req.body, errors: err.details ?? {}, formError: err.message }).catch(next);
  }
});

// GET /admin/users/:id
adminUsersRouter.get('/admin/users/:id', admin, async (req, res, next) => {
  try {
    const account = await getUserDetail(req.user, req.params.id);
    res.render('admin/users/show', { title: account.displayName, account, ROLE_KEYS, ROLE_LABELS });
  } catch (err) {
    next(err);
  }
});

// Roles, deactivate and reactivate share one pattern: do it, flash the result, go back to the detail page.
function action(handler) {
  return async (req, res, next) => {
    try {
      const message = await handler(req);
      req.flash('success', message);
    } catch (err) {
      if (!(err instanceof ValidationError)) return next(err);
      req.flash('error', err.message);
    }
    res.redirect(`/admin/users/${req.params.id}`);
  };
}

// PATCH /admin/users/:id/roles (the form sends POST + hidden _method=PATCH)
adminUsersRouter.patch(
  '/admin/users/:id/roles',
  admin,
  action(async (req) => {
    const result = await changeRoles(req.user, req.params.id, { roles: req.body.roles });
    return result.changed ? 'Roles updated. They apply from the next page the user opens.' : 'No changes to save.';
  }),
);

// POST /admin/users/:id/deactivate and /reactivate
adminUsersRouter.post(
  '/admin/users/:id/deactivate',
  admin,
  action(async (req) => {
    const result = await setActive(req.user, req.params.id, false, text(req.body.reason));
    return `${result.email} was deactivated and is signed out.`;
  }),
);
adminUsersRouter.post(
  '/admin/users/:id/reactivate',
  admin,
  action(async (req) => {
    const result = await setActive(req.user, req.params.id, true, text(req.body.reason));
    return `${result.email} was reactivated.`;
  }),
);