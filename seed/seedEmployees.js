// Demo employee records (E-02): one Employee (+ pay details) for each demo account that has the
// `employee` role. The admin account is a system login, not a member of staff, so it gets none.
// Safe to run repeatedly: existing employees and pay details are left as they are.
// Run via `npm run seed` (seed/seed.js calls this after seedUsers).
//
// Tests rely on these values (order → SH-0001…SH-0006, Grace's job/phone/pay, Sarah as SH-0003),
// so change them together with tests/employeeProfile, employeeRoutes and me.
import { User } from '../models/User.js';
import { Employee } from '../models/Employee.js';
import { Department } from '../models/Department.js';
import { WorkSchedule } from '../models/WorkSchedule.js';
import { Compensation } from '../models/Compensation.js';

export const DEMO_STAFF = [
  { email: 'hr@staffhub.test', department: 'Human Resources', jobTitle: 'HR Officer', phone: '+256700000001', basicSalary: 2_500_000, bankAccountNo: '9030001101' },
  { email: 'recruiter@staffhub.test', department: 'Human Resources', jobTitle: 'Recruiter', phone: '+256700000002', basicSalary: 2_000_000, bankAccountNo: '9030001102' },
  { email: 'manager@staffhub.test', department: 'Sales', jobTitle: 'Sales Manager', phone: '+256700000003', basicSalary: 3_500_000, bankAccountNo: '9030001103' },
  { email: 'payroll@staffhub.test', department: 'Finance', jobTitle: 'Payroll Officer', phone: '+256700000004', basicSalary: 2_400_000, bankAccountNo: '9030001104' },
  { email: 'assets@staffhub.test', department: 'Operations', jobTitle: 'Asset Officer', phone: '+256700000005', basicSalary: 1_900_000, bankAccountNo: '9030001105' },
  { email: 'employee@staffhub.test', department: 'Sales', jobTitle: 'Sales Executive', phone: '+256700000006', basicSalary: 1_800_000, allowances: [{ name: 'Transport', amount: 150_000 }], bankAccountNo: '9030001106', manager: 'manager@staffhub.test' },
];

async function findOrCreate(Model, filter, values = {}) {
  return (await Model.findOne(filter)) ?? Model.create({ ...filter, ...values });
}

export async function seedEmployees() {
  const schedule = await findOrCreate(WorkSchedule, { name: 'Standard Weekday' }, {
    workDays: [1, 2, 3, 4, 5],
    startTime: '09:00',
    endTime: '17:00',
  });

  const results = [];
  const employeeByEmail = {};
  for (const s of DEMO_STAFF) {
    const user = await User.findOne({ email: s.email });
    if (!user) continue; // seedUsers must run first

    // The link lives on User.employee (Employee has no `user` field).
    let emp = user.employee ? await Employee.findById(user.employee) : null;
    const existed = Boolean(emp);
    if (!emp) {
      const department = await findOrCreate(Department, { name: s.department });
      const [firstName, ...rest] = user.displayName.trim().split(/\s+/);
      emp = await Employee.create({
        firstName,
        lastName: rest.join(' ') || 'Member',
        workEmail: user.email,
        phone: s.phone,
        department: department._id,
        jobTitle: s.jobTitle,
        schedule: schedule._id,
        hireDate: new Date('2026-01-15'),
        status: 'active',
      });
      await User.updateOne({ _id: user._id }, { $set: { employee: emp._id } });
    }
    if (!(await Compensation.exists({ employee: emp._id }))) {
      await Compensation.create({
        employee: emp._id,
        basicSalary: s.basicSalary,
        allowances: s.allowances ?? [],
        bankName: 'Stanbic Bank Uganda',
        bankAccountNo: s.bankAccountNo,
      });
    }
    employeeByEmail[s.email] = emp;
    results.push({ created: !existed, employeeNo: emp.employeeNo, email: user.email });
  }

  // Reporting lines (e.g. Grace → Sarah) so manager-scoped screens have a team to show.
  for (const s of DEMO_STAFF.filter((x) => x.manager)) {
    const emp = employeeByEmail[s.email];
    const mgr = employeeByEmail[s.manager];
    if (emp && mgr && !emp.manager) await Employee.updateOne({ _id: emp._id }, { $set: { manager: mgr._id } });
  }

  return results;
}
