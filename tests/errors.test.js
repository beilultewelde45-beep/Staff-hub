import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { errorHandler } from '../middleware/errors.js';
import { ValidationError } from '../utils/errors.js';

// Run the error handler with a fake request and capture where it redirects.
function run(headers = {}) {
  const flashed = [];
  const req = {
    user: null,
    protocol: 'http',
    get: (name) => headers[name.toLowerCase()],
    flash: (type, msg) => flashed.push([type, msg]),
  };
  const res = {
    locals: {},
    redirectedTo: null,
    redirect(to) {
      this.redirectedTo = to;
    },
  };
  errorHandler(new ValidationError('Reason is required.'), req, res, () => {});
  return { res, flashed };
}

describe('errorHandler: ValidationError redirects back safely', () => {
  test('flashes the message and goes to "/" when there is no Referer header', () => {
    const { res, flashed } = run({ host: 'localhost:3000' });
    assert.equal(res.redirectedTo, '/');
    assert.deepEqual(flashed, [['error', 'Reason is required.']]);
  });

  test('goes back to the page the form came from (same host)', () => {
    const { res } = run({ host: 'localhost:3000', referer: 'http://localhost:3000/leave/new?type=ANNUAL' });
    assert.equal(res.redirectedTo, '/leave/new?type=ANNUAL');
  });

  test('ignores a Referer from another site', () => {
    const { res } = run({ host: 'localhost:3000', referer: 'https://evil.example/phish' });
    assert.equal(res.redirectedTo, '/');
  });
});