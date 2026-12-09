import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startDb, stopDb, clearDb } from './helpers/db.js';
import { csrfFrom, login, newAgent } from './helpers/http.js';
import { createApp } from '../app.js';
import { User } from '../models/User.js';
import { Asset } from '../models/Asset.js';
import { AssetAssignment } from '../models/AssetAssignment.js';
import { AuditLog } from '../models/AuditLog.js';
import { seedUsers, DEMO_PASSWORD } from '../seed/seed.js';
import { seedEmployees } from '../seed/seedEmployees.js';
import { create, assign, returnAsset, setStatus, acknowledge, mine, list } from '../services/assetService.js';

let app;
let officer; // assets@
let grace; // employee@
let sarah; // manager@
let laptop;

const user = (email) => User.findOne({ email }).lean();

before(async () => {
  await startDb();
  app = createApp({ sessionSecret: 'test-secret', loginRateLimit: 1000 });
});
after(stopDb);

beforeEach(async () => {
  await clearDb();
  await seedUsers({ rounds: 4 });
  await seedEmployees();
  [officer, grace, sarah] = await Promise.all([user('assets@staffhub.test'), user('employee@staffhub.test'), user('manager@staffhub.test')]);
  laptop = await create(officer, { name: 'Dell Latitude 5440', category: 'Laptop', serialNo: 'DL-001', value: '3,200,000' });
});

describe('register', () => {
  test('new assets get tags AST-0001, AST-0002… and start available', async () => {
    assert.equal(laptop.tag, 'AST-0001');
    assert.equal(laptop.status, 'available');
    assert.equal(laptop.value, 3_200_000);
    const phone = await create(officer, { name: 'Samsung A15', category: 'Phone' });
    assert.equal(phone.tag, 'AST-0002');
  });

  test('missing name, bad value and future purchase date are refused (T-G1)', async () => {
    await assert.rejects(
      () => create(officer, { name: '', value: '12.5', purchaseDate: '2999-01-01' }),
      (e) => Boolean(e.details.name && e.details.value && e.details.purchaseDate),
    );
  });

  test('only the asset officer can add; HR can read; others cannot', async () => {
    const hr = await user('hr@staffhub.test');
    await assert.rejects(() => create(hr, { name: 'X' }), { name: 'ForbiddenError' });
    assert.equal((await list(hr)).assets.length, 1);
    await assert.rejects(() => list(grace), { name: 'ForbiddenError' });
  });
});

describe('assign and return (BR-S1, BR-S2)', () => {
  test('assigning sets the holder; T-S1: assigning an assigned asset is refused', async () => {
    const r = await assign(officer, laptop._id, { employee: String(grace.employee), notes: 'with charger' });
    assert.equal(r.asset.status, 'assigned');
    await assert.rejects(() => assign(officer, laptop._id, { employee: String(sarah.employee) }), /not available \(it is assigned\)/);
    assert.equal(await AssetAssignment.countDocuments({ asset: laptop._id, open: true }), 1);
  });

  test('T-S1: two assignments at the same moment: only one wins', async () => {
    const results = await Promise.allSettled([
      assign(officer, laptop._id, { employee: String(grace.employee) }),
      assign(officer, laptop._id, { employee: String(sarah.employee) }),
    ]);
    assert.equal(results.filter((x) => x.status === 'fulfilled').length, 1);
    assert.equal(await AssetAssignment.countDocuments({ asset: laptop._id, open: true }), 1);
  });

  test('the database itself refuses a second open assignment', async () => {
    await assign(officer, laptop._id, { employee: String(grace.employee) });
    await assert.rejects(
      () => AssetAssignment.create({ asset: laptop._id, employee: sarah.employee, issuedBy: officer._id, issuedAt: new Date() }),
      (e) => e.code === 11000,
    );
  });

  test('T-S2: returning as damaged closes the assignment, marks the asset damaged and is audited', async () => {
    await assign(officer, laptop._id, { employee: String(grace.employee) });
    await assert.rejects(() => returnAsset(officer, laptop._id, { condition: 'damaged', notes: '' }), /Describe what happened/);
    const r = await returnAsset(officer, laptop._id, { condition: 'damaged', notes: 'Cracked screen' });
    assert.equal(r.asset.status, 'damaged');
    assert.equal(r.assignment.open, false);
    assert.ok(r.assignment.returnedAt);
    assert.equal(String(r.assignment.receivedBy), String(officer._id));
    const audit = await AuditLog.findOne({ action: 'asset.return' }).lean();
    assert.equal(audit.after.status, 'damaged');
    assert.equal(audit.reason, 'Cracked screen');

    // Not assignable while damaged; repairing makes it available again (reason required).
    await assert.rejects(() => assign(officer, laptop._id, { employee: String(sarah.employee) }), /not available/);
    await assert.rejects(() => setStatus(officer, laptop._id, { status: 'available', reason: '' }), /reason is required/);
    assert.equal((await setStatus(officer, laptop._id, { status: 'available', reason: 'Screen replaced' })).status, 'available');
    await assign(officer, laptop._id, { employee: String(sarah.employee) });
  });

  test('returning something that is not out is refused', async () => {
    await assert.rejects(() => returnAsset(officer, laptop._id, { condition: 'good' }), /not assigned/);
  });
});

describe('acknowledge (BR-S3)', () => {
  test('the holder acknowledges once; T-S3: someone else gets 403', async () => {
    const { assignment } = await assign(officer, laptop._id, { employee: String(grace.employee) });
    await assert.rejects(() => acknowledge(sarah, assignment._id), { name: 'ForbiddenError' });
    await acknowledge(grace, assignment._id);
    await assert.rejects(() => acknowledge(grace, assignment._id), /already acknowledged/);
    const m = await mine(grace);
    assert.equal(m.current.length, 1);
    assert.ok(m.current[0].acknowledgedAt);
  });
});

describe('HTTP: asset pages', () => {
  async function signedIn(email) {
    const agent = newAgent(app);
    const res = await login(agent, email, DEMO_PASSWORD);
    assert.equal(res.status, 302);
    return agent;
  }

  test('asset officer assigns in the browser; employee acknowledges from My assets', async () => {
    const off = await signedIn('assets@staffhub.test');
    const page = await off.get(`/assets/${laptop._id}`);
    assert.equal(page.status, 200);
    assert.match(page.text, /AST-0001/);
    const res = await off.post(`/assets/${laptop._id}/assign`).type('form').send({ _csrf: csrfFrom(page.text), employee: String(grace.employee) });
    assert.equal(res.headers.location, `/assets/${laptop._id}`);
    assert.match((await off.get(`/assets/${laptop._id}`)).text, /assigned to Grace Namuli/);
    assert.match((await off.get('/assets')).text, /not acknowledged/);

    const emp = await signedIn('employee@staffhub.test');
    const mineRes = await emp.get('/me/assets');
    assert.equal(mineRes.status, 200);
    assert.match(mineRes.text, /Dell Latitude 5440/);
    const id = (await AssetAssignment.findOne())._id;
    await emp.post(`/assets/assignments/${id}/acknowledge`).type('form').send({ _csrf: csrfFrom(mineRes.text) });
    assert.match((await emp.get('/me/assets')).text, /Acknowledged/);
  });

  test('who can open what', async () => {
    const emp = await signedIn('employee@staffhub.test');
    assert.equal((await emp.get('/assets')).status, 403);
    const hr = await signedIn('hr@staffhub.test');
    assert.equal((await hr.get('/assets')).status, 200);
    assert.equal((await hr.get('/assets/new')).status, 403);
    const admin = await signedIn('admin@staffhub.test');
    assert.equal((await admin.get('/assets')).status, 403);
    assert.equal((await admin.get('/me/assets')).status, 403);
  });

  test('creating with a mistake re-shows the form; a valid one redirects to the new asset', async () => {
    const off = await signedIn('assets@staffhub.test');
    const form = await off.get('/assets/new');
    const bad = await off.post('/assets').type('form').send({ _csrf: csrfFrom(form.text), name: '', category: 'Laptop' });
    assert.equal(bad.status, 400);
    assert.match(bad.text, /Name is required/);
    const good = await off.post('/assets').type('form').send({ _csrf: csrfFrom(form.text), name: 'HP ProBook', category: 'Laptop', value: '2500000' });
    assert.equal(good.status, 302);
    assert.equal(await Asset.countDocuments(), 2);
  });
});
