// =============================================================================
// ZAMORIN CAFE ERP — AUTOMATED API PERFORMANCE BENCHMARK
// scripts/audit_api_performance.mjs
//
// Tier 0 perf-harness (repaired Dec 2026):
//   - Logs in via POST /api/v1/auth/login and sends a real Bearer token
//     (the old version sent x-user-id/x-role headers, so every protected
//     endpoint returned 401 and the benchmark measured error paths).
//   - Endpoint list verified against backend/src/routes (the old version
//     hit 4 dead paths: /dashboard/master-summary, /procurement/
//     purchase-orders, /inventory/valuation, /settings/system).
//   - PASS now requires BOTH p95 <= 500ms AND a 2xx status.
//   - Boots the backend via src/scripts/startDev.js (self-configured dev
//     secrets + in-memory/local Mongo + demo seed); plain src/server.js
//     cannot boot without MONGODB_URI.
//
// Credentials default to the startDev.js seed; override with env:
//   PERF_ORG_ID / PERF_EMAIL / PERF_PASSWORD / PERF_BASE_URL
// =============================================================================

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_DIR = path.resolve(__dirname, '../backend');
const BASE_URL = process.env.PERF_BASE_URL || 'http://127.0.0.1:4000';
const API_BASE = `${BASE_URL}/api/v1`;

const PERF_ORG_ID = process.env.PERF_ORG_ID || 'ZAMORIN';
const PERF_EMAIL = process.env.PERF_EMAIL || 'pradeeshk331@gmail.com';
// Generated when the script boots its own backend. Set it to test a running one.
const PERF_PASSWORD = process.env.PERF_PASSWORD || `Perf-${randomBytes(12).toString('base64url')}-1a!`;

const P95_TARGET_MS = 500;

// Verified against backend/src/routes (Dec 2026).
const REPRESENTATIVE_ENDPOINTS = [
  { name: 'Health Check', path: '/health', method: 'GET' },
  { name: 'Readiness Check', path: '/readiness', method: 'GET' },
  { name: 'Auth Profile (/auth/me)', path: '/auth/me', method: 'GET' },
  { name: 'Cafes List', path: '/cafes', method: 'GET' },
  { name: 'Dashboard Overview', path: '/dashboard', method: 'GET' },
  { name: 'Dashboard Metrics', path: '/dashboard/metrics', method: 'GET' },
  { name: 'Inventory Items', path: '/inventory/items', method: 'GET' },
  { name: 'Inventory Valuation', path: '/inventory/reports/valuation', method: 'GET' },
  { name: 'Procurement Orders', path: '/procurement/orders', method: 'GET' },
  { name: 'Procurement Overview', path: '/procurement/overview', method: 'GET' },
  { name: 'Vendors Directory', path: '/vendors', method: 'GET' },
  { name: 'Customers Directory', path: '/customers', method: 'GET' },
  { name: 'Employee Directory', path: '/employees', method: 'GET' },
  { name: 'Payroll Runs', path: '/payroll/runs', method: 'GET' },
  { name: 'Bills List', path: '/bills', method: 'GET' },
  { name: 'Expenses List', path: '/expenses', method: 'GET' },
  { name: 'Finance Chart of Accounts', path: '/finance/coa', method: 'GET' },
  { name: 'Finance Overview', path: '/finance/overview', method: 'GET' },
  { name: 'Personal Ledger Balance', path: '/personal-ledger/balance', method: 'GET' },
  { name: 'Passbook Overview', path: '/passbook/overview', method: 'GET' },
  { name: 'Passbook Accounts', path: '/passbook/accounts', method: 'GET' },
  { name: 'Passbook Transactions', path: '/passbook/transactions?limit=25', method: 'GET' },
  { name: 'Reports Catalogue', path: '/reports/catalogue', method: 'GET' },
  { name: 'Revenue Share Agreements', path: '/revenue-share/agreements', method: 'GET' },
  { name: 'Settings Overview', path: '/settings/overview', method: 'GET' },
  { name: 'Notification Centre', path: '/notifications', method: 'GET' },
  { name: 'Trash Bin', path: '/trash', method: 'GET' },
];

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function isBackendUp() {
  try {
    const res = await fetch(`${API_BASE}/health`, { signal: AbortSignal.timeout(1000) });
    return res.ok;
  } catch {
    return false;
  }
}

async function ensureBackend() {
  if (await isBackendUp()) {
    console.log('✅ Backend API is already running at', API_BASE);
    return null;
  }

  console.log('🚀 Starting dev backend for API performance benchmarking...');
  console.log('   (src/scripts/startDev.js — dev secrets + Mongo + demo seed; first boot may take up to ~3 min)');

  // detached so the whole tree (incl. in-memory mongod) can be group-killed
  const proc = spawn('node', ['src/scripts/startDev.js'], {
    cwd: BACKEND_DIR,
    env: {
      ...process.env,
      INITIAL_MASTER_EMAIL: PERF_EMAIL,
      INITIAL_MASTER_PASSWORD: PERF_PASSWORD,
      PORT: new URL(API_BASE).port || '4000',
      NODE_ENV: 'development',
      FORCE_IN_MEMORY_DB: 'true',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });

  let bootLog = '';
  const capture = (chunk) => {
    bootLog += chunk.toString();
    if (bootLog.length > 8000) bootLog = bootLog.slice(-8000);
  };
  proc.stdout.on('data', capture);
  proc.stderr.on('data', capture);

  for (let i = 0; i < 360; i++) {
    await delay(500);
    if (proc.exitCode !== null) break;
    if (await isBackendUp()) {
      console.log('✅ Backend API ready at', API_BASE);
      return proc;
    }
  }

  console.error('❌ Failed to start backend API server. Last boot output:');
  console.error(bootLog.slice(-3000));
  try { process.kill(-proc.pid, 'SIGTERM'); } catch {}
  process.exit(1);
}

function killBackend(proc) {
  if (!proc) return;
  try {
    process.kill(-proc.pid, 'SIGTERM');
  } catch {
    try { proc.kill(); } catch {}
  }
}

async function login() {
  const t0 = performance.now();
  const res = await fetch(`${API_BASE}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: JSON.stringify({
      organisationId: PERF_ORG_ID,
      email: PERF_EMAIL,
      password: PERF_PASSWORD,
      rememberDevice: false,
      device: {
        deviceId: process.env.PERF_DEVICE_ID || 'PERF-BENCH-DEVICE-001',
        deviceName: 'Perf Benchmark Runner',
        deviceType: 'WEB',
        operatingSystem: 'Linux',
        browser: 'node',
      },
    }),
    signal: AbortSignal.timeout(15000),
  });
  const durationMs = Math.round(performance.now() - t0);

  const body = await res.json().catch(() => ({}));
  const token = body?.data?.accessToken;

  if (!res.ok || !token) {
    console.error(`❌ Login failed (${res.status}) for ${PERF_EMAIL} @ ${PERF_ORG_ID}.`);
    console.error('   ', JSON.stringify(body).slice(0, 600));
    console.error('    Override credentials with PERF_ORG_ID / PERF_EMAIL / PERF_PASSWORD.');
    return null;
  }

  console.log(`✅ Authenticated as ${PERF_EMAIL} (login ${durationMs}ms)`);
  return token;
}

function percentile(arr, p) {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const index = (p / 100) * (sorted.length - 1);
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  const weight = index - lower;
  if (lower === upper) return sorted[lower];
  return sorted[lower] * (1 - weight) + sorted[upper] * weight;
}

export async function runApiBenchmark(iterations = 10) {
  console.log('=============================================================================');
  console.log(`ZAMORIN CAFÉ ERP — API PERFORMANCE BENCHMARK (${iterations} iterations per endpoint)`);
  console.log('=============================================================================\n');

  const backendProc = await ensureBackend();
  const token = await login();
  if (!token) {
    killBackend(backendProc);
    process.exit(1);
  }

  const headers = {
    'Accept': 'application/json',
    'Authorization': `Bearer ${token}`,
    'x-organisation-id': PERF_ORG_ID,
  };

  const results = [];

  for (const ep of REPRESENTATIVE_ENDPOINTS) {
    const latencies = [];
    let responseSizeBytes = 0;
    let statusCode = 0;
    let serverTiming = '';

    // Warm-up single request
    try {
      await fetch(`${API_BASE}${ep.path}`, { headers, signal: AbortSignal.timeout(5000) });
    } catch {}

    for (let i = 0; i < iterations; i++) {
      const t0 = performance.now();
      try {
        const res = await fetch(`${API_BASE}${ep.path}`, {
          method: ep.method,
          headers,
          signal: AbortSignal.timeout(10000),
        });
        const t1 = performance.now();
        latencies.push(t1 - t0);
        statusCode = res.status;
        serverTiming = res.headers.get('server-timing') || serverTiming;
        const text = await res.text();
        responseSizeBytes = Buffer.byteLength(text, 'utf8');
      } catch {
        const t1 = performance.now();
        latencies.push(t1 - t0);
        statusCode = 0; // network/timeout error
      }
      await delay(20);
    }

    const p50 = Math.round(percentile(latencies, 50) * 10) / 10;
    const p95 = Math.round(percentile(latencies, 95) * 10) / 10;
    const max = Math.round(Math.max(...latencies) * 10) / 10;

    const okStatus = statusCode >= 200 && statusCode < 300;
    const fastEnough = p95 <= P95_TARGET_MS;
    const verdict = okStatus && fastEnough ? 'PASS' : okStatus ? 'WARN' : 'FAIL';

    results.push({
      name: ep.name,
      path: ep.path,
      statusCode,
      p50,
      p95,
      max,
      responseSizeBytes,
      serverTiming,
      status: verdict,
    });

    console.log(
      `[${verdict}] ${ep.name.padEnd(30)} | ${ep.path.padEnd(38)} | p50: ${String(p50).padStart(7)}ms | p95: ${String(p95).padStart(7)}ms | Max: ${String(max).padStart(7)}ms | Size: ${String(responseSizeBytes).padStart(7)}B | Status: ${statusCode}`
    );
  }

  const okResults = results.filter(r => r.status !== 'FAIL');
  const allP50 = okResults.map(r => r.p50);
  const allP95 = okResults.map(r => r.p95);
  const overallP50 = Math.round(percentile(allP50, 50) * 10) / 10;
  const overallP95 = Math.round(percentile(allP95, 95) * 10) / 10;

  const passCount = results.filter(r => r.status === 'PASS').length;
  const warnCount = results.filter(r => r.status === 'WARN').length;
  const failCount = results.filter(r => r.status === 'FAIL').length;

  console.log('\n=============================================================================');
  console.log(`SUMMARY: p50 Overall: ${overallP50}ms | p95 Overall: ${overallP95}ms`);
  console.log(`Endpoints: ${passCount} PASS / ${warnCount} WARN (p95 > ${P95_TARGET_MS}ms) / ${failCount} FAIL (non-2xx)`);
  console.log(`Targets: p50 <= 200ms preferred, p95 <= ${P95_TARGET_MS}ms preferred`);
  console.log('=============================================================================\n');

  killBackend(backendProc);

  return { results, overallP50, overallP95, passCount, warnCount, failCount };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runApiBenchmark().then((summary) => {
    process.exitCode = summary.failCount > 0 ? 1 : 0;
  }).catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
