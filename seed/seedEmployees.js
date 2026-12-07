// Demo accounts, one per role (docs/08-testing-and-demo.md §2). Safe to run repeatedly:
// existing users are updated in place (roles, name, password, re-activated), never duplicated.
import { pathToFileURL } from 'node:url';
import mongoose from 'mongoose';
import { env, assertRuntimeEnv } from '../config/env.js';
import { connectDB, disconnectDB } from '../config/db.js';
import { User } from '../models/User.js';
import { hashPassword } from '../utils/password.js';
import { Employee } from '../models/Employee.js';
import { Department } from '../models/Department.js';
import { WorkSchedule } from '../models/WorkSchedule.js';

export const DEMO_PASSWORD = 'Passw0rd!';

export const DEMO_USERS = [
  { email: 'admin@staffhub.test', displayName: 'System Admin', roles: ['admin'] },
  { email: 'hr@staffhub.test', displayName: 'Florence Kato', roles: ['hr', 'employee'] },
  { email: 'recruiter@staffhub.test', displayName: 'Allan Tumusiime', roles: ['recruiter', 'employee'] },
  { email: 'manager@staffhub.test', displayName: 'Sarah Achieng', roles: ['manager', 'employee'] },
  { email: 'payroll@staffhub.test', displayName: 'Daniel Okello', roles: ['payroll', 'employee'] },
  { email: 'assets@staffhub.test', displayName: 'Joseph Lubega', roles: ['asset', 'employee'] },
  { email: 'employee@staffhub.test', displayName: 'Grace Namuli', roles: ['employee'] },
];

export async function seedUsers({ password = DEMO_PASSWORD, rounds } = {}) {
  const passwordHash = await hashPassword(password, rounds);
  const results = [];
  for (const u of DEMO_USERS) {
    const res = await User.updateOne(
      { email: u.email },
      { $set: { displayName: u.displayName, roles: u.roles, passwordHash, isActive: true } },
      { upsert: true, runValidators: true },
    );
    results.push({ email: u.email, created: res.upsertedCount === 1 });
  }
  return results;
}

async function main() {
  assertRuntimeEnv();
  await connectDB(env.mongoUri);
  const results = await seedUsers();
  for (const r of results) console.log(`${r.created ? 'created' : 'updated'}  ${r.email}`);
  const staff = await seedEmployees(); // <-- NEW (E-02)
  for (const r of staff) console.log(`${r.created ? 'created' : 'updated'}  ${r.employeeNo}  ${r.email}`); // <-- NEW (E-02)
  console.log(`\nDemo password for all accounts: ${DEMO_PASSWORD}  (change before any real use)`);
  await disconnectDB();
}
  export async function seedEmployees() {
  let schedule = await WorkSchedule.findOne();
  if (!schedule) {
    schedule = await WorkSchedule.create({
      name: 'Standard Weekday',
      workDays: [1, 2, 3, 4, 5],
      startTime: '09:00',
      endTime: '17:00',
    });
  }

  let salesDept = await Department.findOne({ name: 'Sales' });
  if (!salesDept) {
    salesDept = await Department.create({
      name: 'Sales',
      code: 'SALES',
    });
  }

  const users = await User.find();
  const createdOrExisting = [];
  for (const user of users) {
    let emp = await Employee.findOne({ user: user._id });
    const existed = Boolean(emp);
   if (!emp) {
      const [firstName, ...rest] = (user.displayName || 'Staff Member').trim().split(/\s+/);
      const lastName = rest.join(' ') || 'Member';
      emp = await Employee.create({
        firstName,
        lastName,
        workEmail: user.email,
        department: salesDept._id,
        workSchedule: schedule._id,
        jobTitle: 'Team Member',
        hireDate: new Date('2026-01-15'),
        user: user._id,
        status: 'active',
      });
      await User.updateOne({ _id: user._id }, { $set: { employee: emp._id } });
    }
    createdOrExisting.push({
      created: !existed,
      employeeNo: emp.employeeNo,
      email: user.email,
    });
  const sarahUser = await User.findOne({ email: 'manager@staffhub.test' });
const graceUser = await User.findOne({ email: 'employee@staffhub.test' });
if (sarahUser?.employee && graceUser?.employee) {
  await Employee.updateOne(
    { _id: graceUser.employee },
    { $set: { manager: sarahUser.employee } }
  );
}

return createdOrExisting;
}


if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(async (err) => {
    console.error(err.message);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
  });
}