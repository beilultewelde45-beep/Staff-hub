import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { startDb, stopDb, clearDb } from './helpers/db.js';
import { Employee } from '../models/Employee.js';
import { Compensation } from '../models/Compensation.js';
import { User } from '../models/User.js';
import { AuditLog } from '../models/AuditLog.js';
import { ProfileChangeRequest } from '../models/ProfileChangeRequest.js';
import { submit, listMine, listForReview, review } from '../services/changeRequestService.js';

before(startDb);
after(stopDb);

const viewer = (roles, employee = null) => ({ _id: new mongoose.Types.ObjectId(), roles, employee });

let grace; // has a pay record with bank details and a NIN
let sarah; // manager, NO pay record
let florence; // HR, also an employee
let graceV;
let hr; // an HR reviewer who is not the requester

beforeEach(async () => {
  await clearDb();
  grace = await Employee.create({ firstName: 'Grace', lastName: 'Namuli', workEmail: 'grace@staffhub.test' });
  sarah = await Employee.create({ firstName: 'Sarah', lastName: 'Achieng' });
  florence = await Employee.create({ firstName: 'Florence', lastName: 'Kato' });
  await User.create({ email: 'grace@staffhub.test', displayName: 'Grace Namuli', passwordHash: 'x', roles: ['employee'], employee: grace._id });
  await Compensation.create({
    employee: grace._id,
    basicSalary: 1_800_000,
    bankName: 'Stanbic Bank Uganda',
    bankAccountNo: '9030001106',
    nationalId: 'CM90000000001A',
  });
  graceV = viewer(['employee'], grace._id);
  hr = viewer(['hr', 'employee'], florence._id);
});

const legalName = (extra = {}) => ({ field: 'legalName', firstName: 'Grace', lastName: 'Akello', otherNames: '', ...extra });
const bank = (extra = {}) => ({ field: 'bankDetails', bankName: 'Centenary Bank', bankAccountNo: '3100 0999 99', ...extra });
const nin = (extra = {}) => ({ field: 'nationalId', nationalId: 'cm 9000 0000 002b', ...extra });

describe('submit', () => {
  test('legal name: creates a PENDING request, changes nothing yet, writes an audit entry', async () => {
    const row = await submit(graceV, legalName({ requestNote: 'Married' }));
    assert.equal(row.status, 'pending');
    assert.equal(row.currentText, 'Grace Namuli');
    assert.equal(row.requestedText, 'Grace Akello');

    const saved = await Employee.findById(grace._id).lean();
    assert.equal(saved.lastName, 'Namuli'); // NOT changed until HR approves
    const [entry] = await AuditLog.find({ action: 'profile_change.submit' }).lean();
    assert.equal(String(entry.actor), String(graceV._id));
    assert.equal(entry.after.field, 'legalName');
  });

  test('bank details: the stored snapshot and the audit log mask the account numbers', async () => {
    await submit(graceV, bank());
    const req = await ProfileChangeRequest.findOne().lean();
    assert.equal(req.currentValue.bankAccountNo, '****1106'); // current number is stored masked
    assert.equal(req.requestedValue.bankAccountNo, '3100099999'); // spaces removed; kept in full so HR can apply it
    const [entry] = await AuditLog.find({ action: 'profile_change.submit' }).lean();
    assert.equal(entry.after.requestedValue.bankAccountNo, '****9999'); // masked in the audit log
  });

  test('national id: normalised to upper case without spaces; current value masked', async () => {
    await submit(graceV, nin());
    const req = await ProfileChangeRequest.findOne().lean();
    assert.equal(req.requestedValue.nationalId, 'CM90000000002B');
    assert.equal(req.currentValue.nationalId, '****001A');
  });

  test('missing or bad input is refused field by field and nothing is saved (T-G1)', async () => {
    await assert.rejects(() => submit(graceV, { field: 'legalName', firstName: '', lastName: '' }), (e) => Boolean(e.details.firstName && e.details.lastName));
    await assert.rejects(() => submit(graceV, bank({ bankName: '', bankAccountNo: '12' })), (e) => Boolean(e.details.bankName && e.details.bankAccountNo));
    await assert.rejects(() => submit(graceV, nin({ nationalId: '12-34' })), (e) => Boolean(e.details.nationalId));
    await assert.rejects(() => submit(graceV, { field: 'basicSalary', basicSalary: '9999999' }), (e) => Boolean(e.details.field));
    assert.equal(await ProfileChangeRequest.countDocuments(), 0);
  });

  test('asking for what is already on the record is refused', async () => {
    await assert.rejects(() => submit(graceV, legalName({ lastName: 'Namuli' })), { name: 'ValidationError' });
    await assert.rejects(() => submit(graceV, bank({ bankName: 'stanbic bank uganda', bankAccountNo: '9030-0011 06' })), { name: 'ValidationError' });
    await assert.rejects(() => submit(graceV, nin({ nationalId: 'cm90000000001a' })), { name: 'ValidationError' });
  });

  test('a second PENDING request for the same thing is refused; a different thing is fine', async () => {
    await submit(graceV, legalName());
    await assert.rejects(() => submit(graceV, legalName({ lastName: 'Other' })), /already have a pending request/);
    await submit(graceV, bank()); // different field: allowed
    assert.equal(await ProfileChangeRequest.countDocuments({ status: 'pending' }), 2);
  });

  test('once the first request is decided, a new one can be sent', async () => {
    const first = await submit(graceV, legalName());
    await review(hr, first._id, { decision: 'reject', reason: 'Please bring your certificate' });
    await submit(graceV, legalName());
    assert.equal(await ProfileChangeRequest.countDocuments(), 2);
  });

  test('bank details and NIN need a pay record; a legal name does not', async () => {
    const sarahV = viewer(['manager', 'employee'], sarah._id);
    await assert.rejects(() => submit(sarahV, bank()), /not recorded your pay details/);
    await assert.rejects(() => submit(sarahV, nin()), /not recorded your pay details/);
    await submit(sarahV, legalName({ firstName: 'Sarah', lastName: 'Okot' }));
  });

  test('an account with no employee record gets "not found"', async () => {
    await assert.rejects(() => submit(viewer(['admin']), legalName()), { name: 'NotFoundError' });
    await assert.rejects(() => listMine(viewer(['admin'])), { name: 'NotFoundError' });
  });
});

describe('review: approve', () => {
  test('legal name: employee record and sign-in display name change, request approved, audit entries written', async () => {
    const row = await submit(graceV, legalName({ otherNames: 'Mary' }));
    const result = await review(hr, row._id, { decision: 'approve' });
    assert.equal(result.status, 'approved');

    const e = await Employee.findById(grace._id).lean();
    assert.deepEqual([e.firstName, e.otherNames, e.lastName], ['Grace', 'Mary', 'Akello']);
    assert.equal((await User.findOne({ employee: grace._id }).lean()).displayName, 'Grace Akello');

    const req = await ProfileChangeRequest.findById(row._id).lean();
    assert.equal(req.status, 'approved');
    assert.equal(String(req.reviewedBy), String(hr._id));
    assert.ok(req.reviewedAt);
    const actions = (await AuditLog.find().lean()).map((a) => a.action).sort();
    assert.deepEqual(actions, ['employee.update', 'profile_change.approve', 'profile_change.submit']);
  });

  test('bank details: Compensation is updated through compensationService and audited', async () => {
    const row = await submit(graceV, bank());
    await review(hr, row._id, { decision: 'approve' });

    const pay = await Compensation.findOne({ employee: grace._id }).lean();
    assert.equal(pay.bankName, 'Centenary Bank');
    assert.equal(pay.bankAccountNo, '3100099999');
    assert.equal(pay.basicSalary, 1_800_000); // nothing else touched
    const [entry] = await AuditLog.find({ action: 'compensation.update' }).lean();
    assert.equal(entry.before.bankAccountNo, '****1106');
    assert.equal(entry.after.bankAccountNo, '****9999');
  });

  test('national id: applied to Compensation', async () => {
    const row = await submit(graceV, nin());
    await review(hr, row._id, { decision: 'approve' });
    assert.equal((await Compensation.findOne({ employee: grace._id }).lean()).nationalId, 'CM90000000002B');
  });

  test('if the pay record disappeared, approval is refused and the request stays pending', async () => {
    const row = await submit(graceV, bank());
    // Simulate a legacy/corrupt database row missing outside application flows.
    await Compensation.collection.deleteOne({ employee: grace._id });
    await assert.rejects(() => review(hr, row._id, { decision: 'approve' }), /no pay record/);
    assert.equal((await ProfileChangeRequest.findById(row._id).lean()).status, 'pending');
  });
});

describe('review: reject, permissions, double decisions', () => {
  test('reject needs a reason (BR-G3); with one it is stored and NOTHING is changed', async () => {
    const row = await submit(graceV, legalName());
    await assert.rejects(() => review(hr, row._id, { decision: 'reject', reason: '   ' }), /reason is required/i);
    assert.equal((await ProfileChangeRequest.findById(row._id).lean()).status, 'pending');

    await review(hr, row._id, { decision: 'reject', reason: 'Name does not match your ID' });
    const req = await ProfileChangeRequest.findById(row._id).lean();
    assert.equal(req.status, 'rejected');
    assert.equal(req.reason, 'Name does not match your ID');
    assert.equal((await Employee.findById(grace._id).lean()).lastName, 'Namuli');
    const [entry] = await AuditLog.find({ action: 'profile_change.reject' }).lean();
    assert.equal(entry.reason, 'Name does not match your ID');
  });

  test('only HR may review', async () => {
    const row = await submit(graceV, legalName());
    for (const roles of [['employee'], ['manager', 'employee'], ['payroll', 'employee'], ['admin']]) {
      await assert.rejects(() => review(viewer(roles, sarah._id), row._id, { decision: 'approve' }), { name: 'ForbiddenError' });
      await assert.rejects(() => listForReview(viewer(roles)), { name: 'ForbiddenError' });
    }
    assert.equal((await ProfileChangeRequest.findById(row._id).lean()).status, 'pending');
  });

  test('HR cannot review their OWN request (BR-G2)', async () => {
    const own = await submit(hr, { field: 'legalName', firstName: 'Florence', lastName: 'Kato-Mukasa' });
    await assert.rejects(() => review(hr, own._id, { decision: 'approve' }), { name: 'ForbiddenError' });
    assert.equal((await ProfileChangeRequest.findById(own._id).lean()).status, 'pending');
    assert.equal((await Employee.findById(florence._id).lean()).lastName, 'Kato');
  });

  test('a decided request cannot be decided again', async () => {
    const row = await submit(graceV, legalName());
    await review(hr, row._id, { decision: 'approve' });
    await assert.rejects(() => review(hr, row._id, { decision: 'reject', reason: 'Changed my mind' }), /already been reviewed/);
    await assert.rejects(() => review(hr, row._id, { decision: 'approve' }), /already been reviewed/);
    assert.equal(await AuditLog.countDocuments({ action: 'profile_change.approve' }), 1);
  });

  test('two HR reviewers deciding at the same moment: exactly one succeeds', async () => {
    const row = await submit(graceV, legalName());
    const hr2 = viewer(['hr', 'employee'], sarah._id);
    const results = await Promise.allSettled([review(hr, row._id, { decision: 'approve' }), review(hr2, row._id, { decision: 'approve' })]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(await AuditLog.countDocuments({ action: 'profile_change.approve' }), 1);
  });

  test('bad decision, bad id and unknown id', async () => {
    const row = await submit(graceV, legalName());
    await assert.rejects(() => review(hr, row._id, { decision: 'maybe' }), { name: 'ValidationError' });
    await assert.rejects(() => review(hr, 'not-an-id', { decision: 'approve' }), { name: 'NotFoundError' });
    await assert.rejects(() => review(hr, new mongoose.Types.ObjectId(), { decision: 'approve' }), { name: 'NotFoundError' });
  });
});

describe('lists', () => {
  test('an employee sees only their own requests', async () => {
    await submit(graceV, legalName());
    await submit(viewer(['manager', 'employee'], sarah._id), legalName({ firstName: 'Sarah', lastName: 'Okot' }));
    const mine = await listMine(graceV);
    assert.equal(mine.length, 1);
    assert.equal(mine[0].fieldLabel, 'Legal name');
  });

  test('HR sees the queue with counts; the status filter works; own requests are flagged', async () => {
    const a = await submit(graceV, legalName());
    await submit(graceV, bank());
    await submit(hr, { field: 'legalName', firstName: 'Florence', lastName: 'Kato-Mukasa' });
    await review(hr, a._id, { decision: 'reject', reason: 'No' });

    const pending = await listForReview(hr, { status: 'pending' });
    assert.equal(pending.requests.length, 2);
    assert.deepEqual([pending.counts.pending, pending.counts.rejected, pending.counts.all], [2, 1, 3]);
    assert.equal(pending.requests.find((r) => r.fieldLabel === 'Legal name').isMine, true); // Florence's own
    assert.equal(pending.requests.find((r) => r.fieldLabel === 'Bank details').employeeName, 'Grace Namuli');

    assert.equal((await listForReview(hr, { status: 'rejected' })).requests.length, 1);
    assert.equal((await listForReview(hr, { status: 'all' })).requests.length, 3);
  });
});
