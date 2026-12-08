import { Router } from 'express';
import { requireRole } from '../middleware/auth.js';
import { getMyProfile, updateMyContact, CONTACT_FIELDS } from '../services/myProfileService.js';
import { ValidationError } from '../utils/errors.js';

// /me: the signed-in employee's own profile. No :id in the URL on purpose: it is always YOUR record.
export const meRouter = Router();

const text = (value) => (typeof value === 'string' ? value : '');
const bodyToValues = (body = {}) => Object.fromEntries(CONTACT_FIELDS.map((key) => [key, text(body[key])]));

function renderMe(res, { status = 200, profile, values, errors = {}, formError = '' }) {
  res.status(status).render('me/index', { title: 'My profile', profile, values, errors, formError });
}

// GET /me
meRouter.get('/me', requireRole('employee'), async (req, res, next) => {
  try {
    const { profile, values } = await getMyProfile(req.user);
    renderMe(res, { profile, values });
  } catch (err) {
    next(err);
  }
});

// PATCH /me (the HTML form sends POST + hidden _method=PATCH)
meRouter.patch('/me', requireRole('employee'), async (req, res, next) => {
  try {
    const result = await updateMyContact(req.user, req.body);
    req.flash('success', result.changed ? 'Your details were updated.' : 'No changes to save.');
    res.redirect('/me');
  } catch (err) {
    if (!(err instanceof ValidationError)) return next(err);
    getMyProfile(req.user)
      .then(({ profile }) =>
        renderMe(res, { status: 400, profile, values: bodyToValues(req.body), errors: err.details ?? {}, formError: err.message }),
      )
      .catch(next);
  }
});