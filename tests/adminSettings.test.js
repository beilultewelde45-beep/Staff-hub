import { test, before, after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startDb, stopDb, clearDb } from './helpers/db.js';
import { csrfFrom, login, newAgent } from './helpers/http.js';
import { createApp } from '../app.js';
import { User } from '../models/User.js';
import { AuditLog } from '../models/AuditLog.js';
import { seedUsers, DEMO_PASSWORD } from '../seed/seed.js';
import { getSettings, updateSettings } from '../services/settingsService.js';

let app, admin, manager;
before(async () => { await startDb(); app = createApp({ sessionSecret: 'test-secret' }); });
after(stopDb);
beforeEach(async () => {
  await clearDb(); await seedUsers({ rounds: 4 });
  admin = await User.findOne({ email: 'admin@staffhub.test' }).lean();
  manager = await User.findOne({ email: 'manager@staffhub.test' }).lean();
});

const validInput = (settings) => ({
  graceMinutesDefault: 20,
  hrApprovalThresholdDays: 7,
  nssfEmployeeRate: 0.05,
  nssfEmployerRate: 0.1,
  absenceDeductionEnabled: 'on',
  payeBands: settings.payeBands,
});

describe('administrator system settings', () => {
  test('admin updates settings, values persist and action is audited', async () => {
    const settings = await getSettings();
    const updated = await updateSettings(admin, validInput(settings));
    assert.equal(updated.graceMinutesDefault, 20);
    assert.equal(updated.hrApprovalThresholdDays, 7);
    assert.equal(updated.absenceDeductionEnabled, true);
    assert.equal((await getSettings()).nssfEmployerRate, 0.1);
    assert.ok(await AuditLog.exists({ actor: admin._id, action: 'settings.update' }));
  });

  test('non-admin cannot change settings; invalid PAYE ranges are refused without changing settings', async () => {
    const settings = await getSettings();
    await assert.rejects(() => updateSettings(manager, validInput(settings)), { name: 'ForbiddenError' });
    const invalidBandSets = [
      [{ from: 0, to: 100, rate: 0, base: 0 }, { from: 101, to: null, rate: 0.1, base: 0 }], // gap
      [{ from: 0, to: 100, rate: 0, base: 0 }, { from: 99, to: null, rate: 0.1, base: 0 }], // overlap
      [{ from: 0, to: 0, rate: 0, base: 0 }], // invalid range
      [{ from: 1, to: null, rate: 0, base: 0 }], // missing start
      [{ from: 0, to: 100, rate: 0, base: 0 }], // finite final range
    ];
    for (const payeBands of invalidBandSets) {
      await assert.rejects(() => updateSettings(admin, { ...validInput(settings), payeBands }), /PAYE/i);
    }
    assert.deepEqual((await getSettings()).payeBands.map((band) => band.from), settings.payeBands.map((band) => band.from));
  });

  test('settings page and form update are available only to admins', async () => {
    const adminAgent = newAgent(app);
    await login(adminAgent, 'admin@staffhub.test', DEMO_PASSWORD);
    const page = await adminAgent.get('/admin/settings');
    assert.equal(page.status, 200);
    const settings = await getSettings();
    const form = new URLSearchParams();
    form.append('_csrf', csrfFrom(page.text)); form.append('_method', 'PATCH');
    form.append('graceMinutesDefault', '22'); form.append('hrApprovalThresholdDays', '6');
    form.append('nssfEmployeeRate', '0.05'); form.append('nssfEmployerRate', '0.1'); form.append('absenceDeductionEnabled', 'on');
    for (const band of settings.payeBands) {
      form.append('payeFrom', String(band.from)); form.append('payeTo', band.to === null ? '' : String(band.to));
      form.append('payeRate', String(band.rate)); form.append('payeBase', String(band.base));
    }
    const saved = await adminAgent.post('/admin/settings').type('form').send(form.toString());
    assert.equal(saved.status, 302);
    assert.equal((await getSettings()).graceMinutesDefault, 22);

    const managerAgent = newAgent(app);
    await login(managerAgent, 'manager@staffhub.test', DEMO_PASSWORD);
    assert.equal((await managerAgent.get('/admin/settings')).status, 403);
  });
});
