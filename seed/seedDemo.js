// Rich demo data for presentations (H-04): more staff, attendance history, leave in every state,
// assets in every state, and a pending change request. Runs once: skipped if the demo staff already exist.
// Requires seedUsers → seedReference → seedEmployees first.
import { User } from '../models/User.js';
import { Employee } from '../models/Employee.js';
import { Department } from '../models/Department.js';
import { WorkSchedule } from '../models/WorkSchedule.js';
import { Compensation } from '../models/Compensation.js';
import { Attendance } from '../models/Attendance.js';
import { LeaveType } from '../models/LeaveType.js';
import { LeaveBalance } from '../models/LeaveBalance.js';
import { LeaveRequest } from '../models/LeaveRequest.js';
import { Asset } from '../models/Asset.js';
import { AssetAssignment } from '../models/AssetAssignment.js';
import { ProfileChangeRequest } from '../models/ProfileChangeRequest.js';
import { todayKey, kampalaDateTime, dayjs, DATE_KEY } from '../utils/time.js';
import { holidaysBetween, dayKind, eachDay } from '../services/workdayService.js';
import { ensureBalances } from '../services/leaveService.js';

const MARKER_EMAIL = 'peter.ssali@staffhub.test';

// Extra staff without logins. `team: true` = reports to Sarah (manager@).
const EXTRA_STAFF = [
  { firstName: 'Peter', lastName: 'Ssali', email: MARKER_EMAIL, dept: 'Sales', job: 'Sales Executive', salary: 1_800_000, team: true, hired: '2025-03-03' },
  { firstName: 'Brenda', lastName: 'Nakato', email: 'brenda.nakato@staffhub.test', dept: 'Sales', job: 'Sales Executive', salary: 1_750_000, team: true, hired: '2025-08-11' },
  { firstName: 'Ivan', lastName: 'Mugisha', email: 'ivan.mugisha@staffhub.test', dept: 'Sales', job: 'Key Account Officer', salary: 2_200_000, team: true, hired: '2024-11-04' },
  { firstName: 'Ruth', lastName: 'Atim', email: 'ruth.atim@staffhub.test', dept: 'Sales', job: 'Sales Assistant', salary: 1_200_000, team: true, hired: '2026-02-02' },
  { firstName: 'Henry', lastName: 'Ouma', email: 'henry.ouma@staffhub.test', dept: 'Operations', job: 'Operations Supervisor', salary: 2_600_000, team: false, hired: '2023-06-12' },
  { firstName: 'Mary', lastName: 'Akello', email: 'mary.akello@staffhub.test', dept: 'Finance', job: 'Accountant', salary: 2_800_000, team: false, hired: '2024-01-15' },
];

const ASSETS = [
  { name: 'Dell Latitude 5440', category: 'Laptop', serialNo: 'DL5440-0193', value: 3_400_000, holder: 'employee@staffhub.test', ack: false },
  { name: 'Dell Latitude 5440', category: 'Laptop', serialNo: 'DL5440-0194', value: 3_400_000, holder: 'manager@staffhub.test', ack: true },
  { name: 'HP ProBook 450 G10', category: 'Laptop', serialNo: 'HP450-7781', value: 2_900_000, holder: MARKER_EMAIL, ack: true },
  { name: 'HP ProBook 450 G10', category: 'Laptop', serialNo: 'HP450-7782', value: 2_900_000, holder: 'hr@staffhub.test', ack: true },
  { name: 'Samsung Galaxy A15', category: 'Phone', serialNo: 'SM-A155-2201', value: 750_000, holder: 'brenda.nakato@staffhub.test', ack: false },
  { name: 'Lenovo ThinkPad E14', category: 'Laptop', serialNo: 'LNE14-5530', value: 3_100_000, holder: null },
  { name: 'Dell 24" Monitor P2422H', category: 'Monitor', serialNo: 'DLP24-1182', value: 850_000, holder: null },
  { name: 'Samsung Galaxy A15', category: 'Phone', serialNo: 'SM-A155-2202', value: 750_000, status: 'damaged', history: { holder: 'ivan.mugisha@staffhub.test', condition: 'damaged', notes: 'Cracked screen, sent for repair' } },
  { name: 'Toyota Hilux UBK 512C', category: 'Vehicle', serialNo: 'UBK512C', value: 145_000_000, holder: 'henry.ouma@staffhub.test', ack: true },
];

// Small deterministic hash → the same seed always gives the same "random" attendance.
function rand(text) {
  let h = 2166136261;
  for (const c of text) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return (h >>> 0) / 4294967295;
}

async function findOrCreateDept(name) {
  return (await Department.findOne({ name })) ?? Department.create({ name });
}

async function employeeByEmail(email) {
  const user = await User.findOne({ email }).lean();
  if (user?.employee) return Employee.findById(user.employee).lean();
  return Employee.findOne({ workEmail: email }).lean();
}

export async function seedDemo({ now = new Date() } = {}) {
  if (await Employee.exists({ workEmail: MARKER_EMAIL })) return { skipped: true };

  const schedule = await WorkSchedule.findOne({ name: 'Standard Weekday' }).lean();
  const sarah = await employeeByEmail('manager@staffhub.test');
  const hrUser = await User.findOne({ email: 'hr@staffhub.test' }).lean();
  const sarahUser = await User.findOne({ email: 'manager@staffhub.test' }).lean();
  const officer = await User.findOne({ email: 'assets@staffhub.test' }).lean();

  // ---------- staff ----------
  for (const s of EXTRA_STAFF) {
    const dept = await findOrCreateDept(s.dept);
    const emp = await Employee.create({
      firstName: s.firstName,
      lastName: s.lastName,
      workEmail: s.email,
      phone: `+2567${String(Math.floor(rand(s.email) * 1e8)).padStart(8, '0')}`,
      department: dept._id,
      jobTitle: s.job,
      manager: s.team ? sarah?._id ?? null : null,
      schedule: schedule?._id ?? null,
      hireDate: new Date(`${s.hired}T09:00:00+03:00`),
      status: 'active',
    });
    await Compensation.create({ employee: emp._id, basicSalary: s.salary, bankName: 'Stanbic Bank Uganda', bankAccountNo: `90300${String(Math.floor(rand(s.lastName) * 1e5)).padStart(5, '0')}` });
  }
  const everyone = await Employee.find({ status: 'active' }).lean();
  const byEmail = new Map(everyone.map((e) => [e.workEmail, e]));
  const year = Number(todayKey(now).slice(0, 4));
  for (const e of everyone) await ensureBalances(e._id, year);

  // ---------- leave ----------
  const types = new Map((await LeaveType.find().lean()).map((t) => [t.code, t]));
  const decided = (by, decision, reason = '') => ({ by: by._id, at: now, decision, reason });
  const leave = [
    // Grace: approved annual leave last month (shows on her attendance as "On leave").
    { email: 'employee@staffhub.test', type: 'ANNUAL', start: '2026-11-16', end: '2026-11-18', status: 'approved', reason: 'Family visit in Mbarara', manager: decided(sarahUser, 'approved') },
    // Sarah's approvals inbox: two waiting.
    { email: MARKER_EMAIL, type: 'ANNUAL', start: '2026-12-21', end: '2026-12-23', status: 'pending_manager', reason: 'Christmas upcountry' },
    { email: 'brenda.nakato@staffhub.test', type: 'SICK', start: todayKey(now), end: todayKey(now), status: 'pending_manager', reason: 'Clinic appointment' },
    // HR's inbox: manager already approved, long leave needs HR.
    { email: 'ivan.mugisha@staffhub.test', type: 'ANNUAL', start: '2027-01-11', end: '2027-01-22', status: 'pending_hr', reason: 'Wedding and honeymoon', manager: decided(sarahUser, 'approved') },
    // Upcoming approved leave + a rejected one with a reason.
    { email: 'ruth.atim@staffhub.test', type: 'ANNUAL', start: '2026-12-28', end: '2026-12-30', status: 'approved', reason: 'End of year break', manager: decided(sarahUser, 'approved') },
    { email: 'henry.ouma@staffhub.test', type: 'ANNUAL', start: '2026-12-14', end: '2026-12-18', status: 'rejected', reason: 'Holiday', hr: decided(hrUser, 'rejected', 'Stock-take week: please pick January') },
  ];
  for (const l of leave) {
    const emp = byEmail.get(l.email);
    const type = types.get(l.type);
    if (!emp || !type) continue;
    const holidays = await holidaysBetween(l.start, l.end);
    const days = eachDay(l.start, l.end).filter((k) => dayKind(k, schedule, holidays) === 'working');
    if (!days.length) continue;
    const request = await LeaveRequest.create({
      employee: emp._id,
      leaveType: type._id,
      startDate: l.start,
      endDate: l.end,
      workingDays: days.length,
      reason: l.reason,
      status: l.status,
      needsHr: type.requiresHrApproval || days.length > 5,
      managerDecision: l.manager ?? null,
      hrDecision: l.hr ?? null,
    });
    const y = Number(l.start.slice(0, 4));
    if (type.annualAllowance !== null) {
      await ensureBalances(emp._id, y);
      const inc = l.status === 'approved' ? { used: days.length } : l.status.startsWith('pending') ? { pending: days.length } : null;
      if (inc) await LeaveBalance.updateOne({ employee: emp._id, leaveType: type._id, year: y }, { $inc: inc });
    }
    if (l.status === 'approved') {
      for (const key of days) {
        await Attendance.updateOne(
          { employee: emp._id, workDate: key },
          { $setOnInsert: { status: 'on_leave', source: 'system', leaveRequest: request._id } },
          { upsert: true },
        );
      }
    }
  }

  // ---------- attendance history: from 2 Nov until now ----------
  const today = todayKey(now);
  const from = '2026-11-02';
  const holidays = await holidaysBetween(from, today);
  for (const e of everyone) {
    const hireKey = e.hireDate ? todayKey(e.hireDate) : from;
    const isDemoLogin = ['employee@staffhub.test', 'manager@staffhub.test', 'hr@staffhub.test', 'payroll@staffhub.test', 'assets@staffhub.test', 'recruiter@staffhub.test'].includes(e.workEmail);
    for (const key of eachDay(from, today)) {
      if (key < hireKey || dayKind(key, schedule, holidays) !== 'working') continue;
      // Leave the demo logins' "today" empty, so the check-in button can be shown live.
      if (key === today && isDemoLogin) continue;
      const r = rand(`${e.employeeNo}|${key}`);
      if (r > 0.95) continue; // ~5 % absent: no record
      const late = r > 0.82;
      const minutes = late ? 16 + Math.floor(rand(`${key}|late|${e.employeeNo}`) * 50) : -20 + Math.floor(rand(`${key}|in|${e.employeeNo}`) * 34);
      // On time: 07:40–08:13. Late: 08:16–09:05 (start 08:00 + 15 min grace).
      const checkInAt = new Date(kampalaDateTime(key, '08:00').getTime() + minutes * 60_000);
      if (checkInAt > now) continue; // not yet happened today
      const lateMinutes = Math.max(0, Math.floor((checkInAt.getTime() - kampalaDateTime(key, '08:15').getTime()) / 60_000));
      const out = new Date(kampalaDateTime(key, '17:00').getTime() + Math.floor(rand(`${key}|out|${e.employeeNo}`) * 70) * 60_000);
      await Attendance.updateOne(
        { employee: e._id, workDate: key },
        {
          $setOnInsert: {
            checkInAt,
            checkOutAt: key === today || out > now ? null : out,
            status: lateMinutes > 0 ? 'late' : 'present',
            lateMinutes,
            source: 'self',
          },
        },
        { upsert: true },
      );
    }
  }

  // ---------- assets ----------
  const issuedAt = dayjs(now).subtract(20, 'day').toDate();
  for (const a of ASSETS) {
    const asset = await Asset.create({ name: a.name, category: a.category, serialNo: a.serialNo, value: a.value, purchaseDate: new Date('2025-07-01T09:00:00+03:00') });
    if (a.history) {
      const emp = await employeeByEmail(a.history.holder);
      await AssetAssignment.create({
        asset: asset._id, employee: emp._id, issuedBy: officer._id, issuedAt: dayjs(now).subtract(60, 'day').toDate(), acknowledgedAt: dayjs(now).subtract(59, 'day').toDate(),
        open: false, returnedAt: dayjs(now).subtract(6, 'day').toDate(), receivedBy: officer._id, returnCondition: a.history.condition, returnNotes: a.history.notes,
      });
      asset.status = a.status;
      await asset.save();
      continue;
    }
    if (!a.holder) continue;
    const emp = await employeeByEmail(a.holder);
    if (!emp) continue;
    const assignment = await AssetAssignment.create({
      asset: asset._id, employee: emp._id, issuedBy: officer._id, issuedAt, acknowledgedAt: a.ack ? dayjs(issuedAt).add(1, 'day').toDate() : null, open: true,
      issueNotes: a.category === 'Laptop' ? 'With charger and bag' : '',
    });
    asset.status = 'assigned';
    asset.currentAssignment = assignment._id;
    await asset.save();
  }

  // ---------- a change request waiting for HR ----------
  const brenda = byEmail.get('brenda.nakato@staffhub.test');
  if (brenda) {
    await ProfileChangeRequest.create({
      employee: brenda._id,
      field: 'legalName',
      currentValue: { firstName: 'Brenda', lastName: 'Nakato', otherNames: '' },
      requestedValue: { firstName: 'Brenda', lastName: 'Nakato-Lubega', otherNames: '' },
      requestNote: 'Name change after marriage',
    });
  }

  return { skipped: false, staff: EXTRA_STAFF.length, assets: ASSETS.length, leave: leave.length };
}
