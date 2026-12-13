import mongoose from 'mongoose';
import { Employee } from '../models/Employee.js';
import { PerformanceReview } from '../models/PerformanceReview.js';
import { ForbiddenError, NotFoundError, ValidationError } from '../utils/errors.js';
import { hasAnyRole } from '../config/roles.js';
import { log } from './auditService.js';

const CURRENT_TEAM_STATUSES = ['onboarding', 'active', 'exiting'];
const clean = (value) => typeof value === 'string' ? value.trim() : '';
const sameId = (a, b) => Boolean(a) && Boolean(b) && String(a) === String(b);

async function teamFor(viewer) {
  if (!hasAnyRole(viewer, ['manager']) || !viewer.employee) throw new ForbiddenError('A manager employee account is required.');
  return Employee.find({ manager: viewer.employee, status: { $in: CURRENT_TEAM_STATUSES } })
    .select('firstName lastName employeeNo jobTitle department status')
    .populate('department', 'name')
    .sort({ firstName: 1, lastName: 1 })
    .lean();
}

export async function listPerformanceReviews(viewer) {
  const employeeIds = [];
  if (hasAnyRole(viewer, ['employee']) && viewer.employee) employeeIds.push(viewer.employee);
  if (hasAnyRole(viewer, ['manager']) && viewer.employee) {
    employeeIds.push(...await Employee.find({ manager: viewer.employee }).distinct('_id'));
  }
  if (!employeeIds.length) throw new ForbiddenError();
  return PerformanceReview.find({ employee: { $in: employeeIds } })
    .sort({ period: -1, createdAt: -1 })
    .populate('employee', 'firstName lastName employeeNo')
    .populate('reviewer', 'displayName')
    .lean();
}

export async function createPerformanceReview(viewer, input = {}) {
  if (!hasAnyRole(viewer, ['manager']) || !viewer.employee) throw new ForbiddenError();
  const employeeId = clean(input.employee);
  const period = clean(input.period);
  const comments = clean(input.comments);
  const rating = Number(input.rating);
  if (!mongoose.isValidObjectId(employeeId)) throw new ValidationError('Choose a team member.');
  if (!period || period.length > 40) throw new ValidationError('Enter a review period (maximum 40 characters).');
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw new ValidationError('Rating must be a whole number from 1 to 5.');
  if (!comments || comments.length > 2000) throw new ValidationError('Comments are required (maximum 2,000 characters).');

  const employee = await Employee.findById(employeeId).select('manager status').lean();
  if (!employee) throw new NotFoundError('Employee not found.');
  if (!sameId(employee.manager, viewer.employee) || !CURRENT_TEAM_STATUSES.includes(employee.status)) {
    throw new ForbiddenError('You can review only a current direct report.');
  }
  try {
    return await mongoose.connection.transaction(async (session) => {
      const [review] = await PerformanceReview.create([{ employee: employeeId, reviewer: viewer._id, period, rating, comments }], { session });
      await log({ actor: viewer, action: 'performance.review.submit', entity: 'PerformanceReview', entityId: review._id, after: { employee: employeeId, period }, session });
      return review.toObject();
    });
  } catch (err) {
    if (err?.code === 11000) throw new ValidationError('A review for this employee and period already exists.');
    if (err?.name === 'ValidationError') throw new ValidationError('Enter a valid period, rating and comment.');
    throw err;
  }
}

export async function performancePageData(viewer) {
  const reviews = await listPerformanceReviews(viewer);
  const team = hasAnyRole(viewer, ['manager']) ? await teamFor(viewer) : [];
  return { reviews, team, canReview: team.length > 0 };
}

export const performanceService = { listPerformanceReviews, createPerformanceReview, performancePageData };
