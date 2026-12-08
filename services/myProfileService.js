import mongoose from 'mongoose';
import { Employee } from '../models/Employee.js';
import { NotFoundError, ValidationError } from '../utils/errors.js';
import { log } from './auditService.js';
import { getProfile } from './employeeService.js';

// "My profile" (E-06): an employee reads their own record and edits ONLY their contact details.
// The target is ALWAYS the signed-in user's own employee record (viewer.employee), never an id from the request,
// so there is no way to point this at someone else.

// The whitelist: the only fields an employee may change themselves.
// Legal name, bank details and national ID need HR approval (change requests, E-07).
export const CONTACT_FIELDS = ['phone', 'personalEmail', 'address', 'emergencyName', 'emergencyPhone', 'emergencyRelation'];

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE = /^\+?[0-9 ()-]{7,20}$/;
const str = (value) => (typeof value === 'string' ? value.trim() : '');

/** Check the contact form. Returns clean strings plus a map of field -> error message. */
export function cleanContact(input = {}) {
  const errors = {};
  const values = {};

  const text = (key, label, max) => {
    const v = str(input[key]);
    if (v.length > max) errors[key] = `${label} is too long (max ${max} characters).`;
    values[key] = v;
  };
  const phone = (key, label) => {
    const v = str(input[key]);
    if (v && !PHONE_RE.test(v)) errors[key] = `${label} is not valid (use digits, +, spaces, brackets or dashes).`;
    values[key] = v;
  };

  phone('phone', 'Phone');
  const email = str(input.personalEmail).toLowerCase();
  if (email && (!EMAIL_RE.test(email) || email.length > 120)) errors.personalEmail = 'Personal email is not a valid email address.';
  values.personalEmail = email;
  text('address', 'Address', 200);
  text('emergencyName', 'Emergency contact name', 100);
  phone('emergencyPhone', 'Emergency contact phone');
  text('emergencyRelation', 'Relationship', 50);

  return { values, errors };
}

/** An employee (or profile) as the flat strings the contact form uses. */
export function contactOf(source) {
  return {
    phone: source.phone ?? '',
    personalEmail: source.personalEmail ?? '',
    address: source.address ?? '',
    emergencyName: source.emergencyContact?.name ?? '',
    emergencyPhone: source.emergencyContact?.phone ?? '',
    emergencyRelation: source.emergencyContact?.relation ?? '',
  };
}

function ownEmployeeId(viewer) {
  if (!viewer?.employee) throw new NotFoundError('No employee record is linked to your account.');
  return viewer.employee;
}

/** The signed-in person's own profile (all details: it is their own) plus the form's current values. */
export async function getMyProfile(viewer) {
  const profile = await getProfile(viewer, ownEmployeeId(viewer));
  return { profile, values: contactOf(profile) };
}

/** Save the employee's own contact details. Only CONTACT_FIELDS are read; everything else in the input is ignored. */
export async function updateMyContact(viewer, input) {
  const employeeId = ownEmployeeId(viewer);
  const { values, errors } = cleanContact(input);
  if (Object.keys(errors).length) throw new ValidationError('Please fix the highlighted fields.', errors);

  return mongoose.connection.transaction(async (session) => {
    const employee = await Employee.findById(employeeId).session(session);
    if (!employee) throw new NotFoundError('No employee record is linked to your account.');

    const before = contactOf(employee);
    const changedFields = CONTACT_FIELDS.filter((key) => before[key] !== values[key]);
    if (changedFields.length === 0) return { changed: false, changedFields: [] };

    employee.set({
      phone: values.phone,
      personalEmail: values.personalEmail,
      address: values.address,
      emergencyContact: { name: values.emergencyName, phone: values.emergencyPhone, relation: values.emergencyRelation },
    });
    await employee.save({ session });
    await log({
      actor: viewer,
      action: 'employee.update_contact',
      entity: 'Employee',
      entityId: employee._id,
      before,
      after: contactOf(employee),
      session,
    });
    return { changed: true, changedFields };
  });
}

export const myProfileService = { getMyProfile, updateMyContact, cleanContact, contactOf, CONTACT_FIELDS };