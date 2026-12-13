import { AuditLog } from '../models/AuditLog.js';
import { User } from '../models/User.js';
import { ForbiddenError, ValidationError } from '../utils/errors.js';
import { hasAnyRole } from '../config/roles.js';
import { endOfDayKampala, isDateKey, startOfDayKampala } from '../utils/time.js';

export async function searchAudit(viewer, input = {}) {
  if (!hasAnyRole(viewer, ['hr', 'admin'])) throw new ForbiddenError();
  const filter = {};
  for (const key of ['entity', 'action']) {
    const value = typeof input[key] === 'string' ? input[key].trim().slice(0, 80) : '';
    if (value) filter[key] = { $regex: `^${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' };
  }
  if (input.from || input.to) {
    if ((input.from && !isDateKey(input.from)) || (input.to && !isDateKey(input.to)) || (input.from && input.to && input.from > input.to)) throw new ValidationError('Choose a valid date range.');
    filter.at = {};
    if (input.from) filter.at.$gte = startOfDayKampala(input.from);
    if (input.to) filter.at.$lte = endOfDayKampala(input.to);
  }
  const actor = typeof input.actor === 'string' ? input.actor.trim().slice(0, 100) : '';
  if (actor) {
    const matching = await User.find({ displayName: { $regex: actor.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } }).distinct('_id');
    filter.actor = { $in: matching };
  }
  const page = Math.max(1, Math.min(100000, Number.parseInt(input.page, 10) || 1));
  const pageSize = 50;
  const [rows, total] = await Promise.all([
    AuditLog.find(filter).sort({ at: -1, _id: -1 }).skip((page - 1) * pageSize).limit(pageSize).populate('actor', 'displayName').lean(),
    AuditLog.countDocuments(filter),
  ]);
  return { rows, total, page, pageSize, pages: Math.max(1, Math.ceil(total / pageSize)), filters: { entity: input.entity ?? '', action: input.action ?? '', actor, from: input.from ?? '', to: input.to ?? '' } };
}
