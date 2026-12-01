import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startDb, stopDb, clearDb } from './helpers/db.js';
import { Department } from '../models/Department.js';
import { WorkSchedule } from '../models/WorkSchedule.js';
import { Employee } from '../models/Employee.js';
import { Compensation } from '../models/Compensation.js';

const isDuplicateKey = (err) => err.code === 11000;

before(startDb);
after(stopDb);
beforeEach(clearDb);

describe('Department', () => {
  test('names are unique', async () => {
    await Department.create({ name: 'Sales' });
    await assert.rejects(() => Department.create({ name: 'Sales' }), isDuplicateKey);
  });
});

describe('WorkSchedule', () => {
  test('defaults to Mon-Fri 08:00-17:00 with 15 minutes grace', async () => {
    const s = await WorkSchedule.create({ name: 'Standard' });
    assert.deepEqual([...s.workDays], [1, 2, 3, 4, 5]);
    assert.equal(s.startTime, '08:00');
    assert.equal(s.endTime, '17:00');
    assert.equal(s.graceMinutes, 15);
  });

  test('rejects a bad time and an empty list of work days', async () => {
    await assert.rejects(() => WorkSchedule.create({ name: 'A', startTime: '8am' }), { name: 'ValidationError' });
    await assert.rejects(() => WorkSchedule.create({ name: 'B', workDays: [] }), { name: 'ValidationError' });
    await assert.rejects(() => WorkSchedule.create({ name: 'C', workDays: [8] }), { name: 'ValidationError' });
  });
});

describe('Employee', () => {
  test('employeeNo is assigned automatically: SH-0001, SH-0002, ...', async () => {
    const a = await Employee.create({ firstName: 'Grace', lastName: 'Namuli' });
    const b = await Employee.create({ firstName: 'Sarah', lastName: 'Achieng' });
    assert.equal(a.employeeNo, 'SH-0001');
    assert.equal(b.employeeNo, 'SH-0002');
  });

  test('numbers stay unique when many employees are created at the same time', async () => {
    const made = await Promise.all(
      Array.from({ length: 10 }, (_, i) => Employee.create({ firstName: `P${i}`, lastName: 'Test' })),
    );
    assert.equal(new Set(made.map((e) => e.employeeNo)).size, 10);
  });

  test('first and last name are required; email must look like an email', async () => {
    await assert.rejects(() => Employee.create({ firstName: 'Only' }), { name: 'ValidationError' });
    await assert.rejects(
      () => Employee.create({ firstName: 'A', lastName: 'B', workEmail: 'not-an-email' }),
      { name: 'ValidationError' },
    );
  });

  test('new employees are active, emails are lower-cased, fullName works', async () => {
    const e = await Employee.create({ firstName: 'Grace', lastName: 'Namuli', workEmail: ' Grace@Staffhub.TEST ' });
    assert.equal(e.status, 'active');
    assert.equal(e.workEmail, 'grace@staffhub.test');
    assert.equal(e.fullName, 'Grace Namuli');
  });

  test('a team is found through the manager link', async () => {
    const boss = await Employee.create({ firstName: 'Sarah', lastName: 'Achieng' });
    await Employee.create({ firstName: 'Grace', lastName: 'Namuli', manager: boss._id });
    await Employee.create({ firstName: 'Other', lastName: 'Person' });
    const team = await Employee.find({ manager: boss._id });
    assert.equal(team.length, 1);
    assert.equal(team[0].firstName, 'Grace');
  });
});

describe('Compensation', () => {
  test('only one compensation record per employee', async () => {
    const e = await Employee.create({ firstName: 'Grace', lastName: 'Namuli' });
    await Compensation.create({ employee: e._id, basicSalary: 1_500_000 });
    await assert.rejects(() => Compensation.create({ employee: e._id, basicSalary: 2_000_000 }), isDuplicateKey);
  });

  test('money must be whole, non-negative UGX', async () => {
    const e = await Employee.create({ firstName: 'Grace', lastName: 'Namuli' });
    await assert.rejects(() => Compensation.create({ employee: e._id, basicSalary: 1500.5 }), { name: 'ValidationError' });
    await assert.rejects(() => Compensation.create({ employee: e._id, basicSalary: -1 }), { name: 'ValidationError' });
    await assert.rejects(
      () => Compensation.create({ employee: e._id, basicSalary: 1_000_000, allowances: [{ name: 'Transport', amount: 10.5 }] }),
      { name: 'ValidationError' },
    );
  });
});