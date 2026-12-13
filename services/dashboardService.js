// Role-aware dashboard counters (H-01). Each block is only computed for the roles that see it.
import { Employee } from '../models/Employee.js';
import { User } from '../models/User.js';
import { Attendance } from '../models/Attendance.js';
import { LeaveRequest } from '../models/LeaveRequest.js';
import { AssetAssignment } from '../models/AssetAssignment.js';
import { ProfileChangeRequest } from '../models/ProfileChangeRequest.js';
import { hasAnyRole } from '../config/roles.js';
import { todayKey } from '../utils/time.js';
import { today as attendanceToday } from './attendanceService.js';
import { balancesFor, pendingFor } from './leaveService.js';
import { summary as assetSummary } from './assetService.js';
import { AttendanceCorrection } from '../models/AttendanceCorrection.js';
import { Vacancy } from '../models/Vacancy.js';
import { Requisition } from '../models/Requisition.js';
import { Offer } from '../models/Offer.js';

const ACTIVE = ['onboarding', 'active', 'exiting'];

async function todayCounts(employeeIds, key) {
  const rows = await Attendance.aggregate([
    { $match: { workDate: key, employee: { $in: employeeIds } } },
    { $group: { _id: '$status', n: { $sum: 1 } } },
  ]);
  const c = { present: 0, late: 0, on_leave: 0 };
  for (const r of rows) c[r._id] = r.n;
  c.notIn = Math.max(0, employeeIds.length - c.present - c.late - c.on_leave);
  return c;
}

export async function forUser(user, { now = new Date() } = {}) {
  const key = todayKey(now);
  const out = {};

  if (hasAnyRole(user, ['employee']) && user.employee) {
    const [attendance, balances, myPending, toAcknowledge] = await Promise.all([
      attendanceToday(user, { now }),
      balancesFor(user.employee, Number(key.slice(0, 4))),
      LeaveRequest.countDocuments({ employee: user.employee, status: { $in: ['pending_manager', 'pending_hr'] } }),
      AssetAssignment.countDocuments({ employee: user.employee, open: true, acknowledgedAt: null }),
    ]);
    out.me = { attendance, annual: balances.find((b) => b.code === 'ANNUAL') ?? null, myPending, toAcknowledge };
  }

  if (hasAnyRole(user, ['manager', 'hr'])) {
    out.approvals = { leave: (await pendingFor(user)).length };
  }

  if (hasAnyRole(user, ['manager']) && user.employee) {
    const team = await Employee.find({ manager: user.employee }).distinct('_id');
    out.approvals = { ...out.approvals, corrections: await AttendanceCorrection.countDocuments({ employee: { $in: team }, status: 'pending' }) };
  }

  if (hasAnyRole(user, ['hr'])) {
    const [requisitions, offers] = await Promise.all([
      Requisition.countDocuments({ status: 'submitted' }),
      Offer.countDocuments({ status: 'pending_approval' }),
    ]);
    out.approvals = { ...out.approvals, requisitions, offers };
  }

  if (hasAnyRole(user, ['recruiter'])) out.recruitment = { openVacancies: await Vacancy.countDocuments({ status: 'published' }) };

  if (hasAnyRole(user, ['manager']) && user.employee) {
    const team = await Employee.find({ manager: user.employee, status: { $in: ACTIVE } }).distinct('_id');
    out.team = { size: team.length, ...(await todayCounts(team, key)) };
  }

  if (hasAnyRole(user, ['hr', 'payroll'])) {
    const all = await Employee.find({ status: { $in: ACTIVE } }).distinct('_id');
    const [onboarding, exiting, changeRequests, today] = await Promise.all([
      Employee.countDocuments({ status: 'onboarding' }),
      Employee.countDocuments({ status: 'exiting' }),
      hasAnyRole(user, ['hr']) ? ProfileChangeRequest.countDocuments({ status: 'pending' }) : 0,
      todayCounts(all, key),
    ]);
    out.org = { headcount: all.length, onboarding, exiting, changeRequests, today };
  }

  if (hasAnyRole(user, ['asset', 'hr'])) out.assets = await assetSummary();

  if (hasAnyRole(user, ['admin'])) {
    const [users, active] = await Promise.all([User.countDocuments(), User.countDocuments({ isActive: true })]);
    out.admin = { users, active, inactive: users - active };
  }

  return out;
}

export const dashboardService = { forUser };
