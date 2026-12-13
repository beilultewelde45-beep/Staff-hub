import { Employee } from '../models/Employee.js';
import { LeaveRequest } from '../models/LeaveRequest.js';
import { PayrollRun } from '../models/PayrollRun.js';
import { AttendanceMonth } from '../models/AttendanceMonth.js';
import { Department } from '../models/Department.js';
import { LeaveType } from '../models/LeaveType.js';
import { ForbiddenError } from '../utils/errors.js';
import { hasAnyRole } from '../config/roles.js';

export async function buildReports(viewer) {
  if (!hasAnyRole(viewer, ['hr'])) throw new ForbiddenError();
  const [employeeGroups, leaveGroups, departments, leaveTypes, attendanceMonth, payrollRuns] = await Promise.all([
    Employee.aggregate([{ $group: { _id: { department: '$department', status: '$status' }, count: { $sum: 1 } } }, { $sort: { '_id.department': 1, '_id.status': 1 } }]),
    LeaveRequest.aggregate([{ $match: { status: 'approved' } }, { $group: { _id: '$leaveType', requests: { $sum: 1 }, workingDays: { $sum: '$workingDays' } } }, { $sort: { workingDays: -1 } }]),
    Department.find().select('name').lean(),
    LeaveType.find().select('name code').lean(),
    AttendanceMonth.findOne({ status: 'locked' }).sort({ year: -1, month: -1 }).populate('lockedBy', 'displayName').lean(),
    PayrollRun.find({ status: 'locked' }).sort({ year: -1, month: -1 }).limit(6).select('year month totals lockedAt').lean(),
  ]);
  const departmentNames = new Map(departments.map((d) => [String(d._id), d.name]));
  const leaveNames = new Map(leaveTypes.map((t) => [String(t._id), `${t.name} (${t.code})`]));
  const employees = employeeGroups.map((r) => ({ ...r, _id: { ...r._id, department: departmentNames.get(String(r._id.department)) || 'Unassigned' } }));
  const leaveUsage = leaveGroups.map((r) => ({ ...r, name: leaveNames.get(String(r._id)) || 'Unknown leave type' }));
  return { employees, leaveUsage, attendanceMonth, payrollRuns };
}
