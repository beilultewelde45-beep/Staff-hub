import { test } from 'node:test';
import assert from 'node:assert/strict';
import { calculatePaye, validatePayeBands } from '../utils/paye.js';
const bands = [
  { from: 0, to: 235000, rate: 0, base: 0 },
  { from: 235000, to: 335000, rate: 0.1, base: 0 },
  { from: 335000, to: 410000, rate: 0.2, base: 10000 },
  { from: 410000, to: 10000000, rate: 0.3, base: 25000 },
  { from: 10000000, to: null, rate: 0.4, base: 2902000 },
];

test('monthly PAYE calculation follows the configured cumulative bands', () => {
  assert.equal(calculatePaye(235_000, bands), 0);
  assert.equal(calculatePaye(300_000, bands), 6_500);
  assert.equal(calculatePaye(335_000, bands), 10_000);
  assert.equal(calculatePaye(400_000, bands), 23_000);
  assert.equal(calculatePaye(1_000_000, bands), 202_000);
  assert.equal(calculatePaye(12_000_000, bands), 3_702_000);
});

test('PAYE rejects invalid inputs', () => {
  assert.throws(() => calculatePaye(-1, bands), /non-negative/);
  assert.throws(() => calculatePaye(100, []), /At least one/);
});

test('PAYE band validation rejects gaps, overlaps, invalid limits and incomplete final bands', () => {
  assert.throws(() => validatePayeBands([{ ...bands[0], to: 100 }, { from: 101, to: null, rate: 0.1, base: 0 }]), /gap/);
  assert.throws(() => validatePayeBands([{ ...bands[0], to: 100 }, { from: 99, to: null, rate: 0.1, base: 0 }]), /overlap/);
  assert.throws(() => validatePayeBands([{ ...bands[0], to: 0 }]), /valid non-negative/);
  assert.throws(() => validatePayeBands([{ ...bands[0], to: 'not-a-number' }]), /valid non-negative/);
  assert.throws(() => validatePayeBands([{ ...bands[0], from: 10, to: 5 }]), /valid non-negative/);
  assert.throws(() => validatePayeBands([{ ...bands[0], from: 1 }]), /start at UGX 0/);
  assert.throws(() => validatePayeBands([{ from: 0, to: 10, rate: 0, base: 0 }]), /final PAYE band/);
  assert.equal(validatePayeBands(bands).length, bands.length);
});
