'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createCorsOptions, createCsrfOriginProtection } = require('../src/server');

const allowed = (origin, environment) => new Promise((resolve) => {
  createCorsOptions(environment).origin(origin, (error) => resolve(!error));
});

// The same rule guards every signed-in save (cookie requests), not only cross-site reads.
function saveAllowed(origin, environment) {
  let passed = false;
  const response = { status: () => response, json: () => response };
  const request = {
    method: 'POST',
    cookies: { zamorin_access_token: 'x' },
    get: (name) => (name.toLowerCase() === 'origin' ? origin : undefined),
  };
  createCsrfOriginProtection(environment)(request, response, () => { passed = true; });
  return passed;
}

test('only the app website and listed origins are trusted in production', async () => {
  const env = { production: true, allowedOrigins: ['https://erp.example.com'] };
  assert.equal(await allowed('https://zamorin-cafe-erp.vercel.app', env), true);
  assert.equal(await allowed('https://erp.example.com', env), true);
  assert.equal(saveAllowed('https://zamorin-cafe-erp.vercel.app', env), true);
  assert.equal(saveAllowed('https://erp.example.com', env), true);
  for (const origin of [
    'https://zamorin-evil.vercel.app',
    'https://estate-erp.vercel.app',
    'https://real-estate.vercel.app',
    'http://zamorin-cafe-erp.vercel.app',
    'http://localhost:3000',
  ]) {
    assert.equal(await allowed(origin, env), false, origin);
    assert.equal(saveAllowed(origin, env), false, origin);
  }
});
