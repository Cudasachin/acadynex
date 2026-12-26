/**
 * bugfixes-regression.test.cjs — Regression guard for Steps 1–7 fixes.
 * Run: node tests/bugfixes-regression.test.cjs
 */

'use strict';

const fs = require('fs');
const path = require('path');

let passed = 0;
let failed = 0;
function check(label, condition, detail = '') {
  if (condition) {
    passed++;
    console.log(`  ✅ ${label}`);
  } else {
    failed++;
    console.error(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

(async () => {
  console.log('\n=== Bugfixes Regression Suite (Steps 1-7) ===');

  // Step 1: Money / Installment Floor+Ceil Split Math
  const money = require('../src/utils/money');
  const exactParts = money.splitInstallments(10000, 3);
  check(
    'splitInstallments(10000, 3) yields [3334, 3333, 3333]',
    Array.isArray(exactParts) && exactParts[0] === 3334 && exactParts[1] === 3333 && exactParts[2] === 3333,
    JSON.stringify(exactParts)
  );
  const roundedParts = money.splitBatchRupeeInstallments(10000, 3);
  check(
    'splitBatchRupeeInstallments(10000, 3) yields [3400, 3300, 3300]',
    Array.isArray(roundedParts) && roundedParts[0] === 3400 && roundedParts[1] === 3300 && roundedParts[2] === 3300,
    JSON.stringify(roundedParts)
  );
  check(
    'installment parts sum back exactly to principal',
    exactParts.reduce((a, b) => a + b, 0) === 10000 && roundedParts.reduce((a, b) => a + b, 0) === 10000
  );

  // Step 2A: Learning Analytics thresholds & Risk Trend SQL
  const la = require('../src/services/features/learningAnalytics');
  check(
    'learningAnalytics inactivity warn < critical (14 < 21)',
    la.DEFAULT_THRESHOLDS.inactivityWarnDays === 14 && la.DEFAULT_THRESHOLDS.inactivityCriticalDays === 21,
    JSON.stringify(la.DEFAULT_THRESHOLDS)
  );
  check(
    'learningAnalytics engagement warn < critical (21 < 35)',
    la.DEFAULT_THRESHOLDS.engagementWarnDays === 21 && la.DEFAULT_THRESHOLDS.engagementCriticalDays === 35
  );
  const riskTrendSrc = fs.readFileSync(
    path.join(__dirname, '../src/services/features/riskTrend.js'),
    'utf8'
  );
  check('riskTrend.snapshotBatch writes required level column', riskTrendSrc.includes('level') && riskTrendSrc.includes('levelFor'));

  // Step 2B: Per-tenant AI runtime key isolation
  const aiProvider = require('../src/services/aiProvider');
  aiProvider.setRuntimeKey('sk-tenant-one-test', 'openai', 101);
  aiProvider.setRuntimeKey('sk-tenant-two-test', 'openai', 202);
  check('tenant 101 resolves its own runtime key', aiProvider.resolveConfig(101).apiKey === 'sk-tenant-one-test');
  check('tenant 202 resolves its own runtime key', aiProvider.resolveConfig(202).apiKey === 'sk-tenant-two-test');
  aiProvider.clearRuntimeKey(101);
  check('clearing tenant 101 leaves tenant 202 untouched', aiProvider.resolveConfig(202).apiKey === 'sk-tenant-two-test');
  aiProvider.clearRuntimeKey(202);

  // Step 2C: H5P security & UI fixes
  const h5pCtrlSrc = fs.readFileSync(
    path.join(__dirname, '../src/controllers/h5pController.js'),
    'utf8'
  );
  check('h5pController checks student batch access lock & published gating', h5pCtrlSrc.includes('checkStudentBatchAccessLock') && h5pCtrlSrc.includes('is_published'));

  // Step 5A: Auth middleware, multi-tab sockets & WebPush helper
  const authMw = require('../src/middleware/auth');
  check('middleware/auth exports verifyUserSession & invalidateSessionCache', typeof authMw.verifyUserSession === 'function' && typeof authMw.invalidateSessionCache === 'function');
  const pushSvc = require('../src/services/pushService');
  check('pushService exports sendWebPushOnly', typeof pushSvc.sendWebPushOnly === 'function');
  const serverSrc = fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8');
  check('server.js uses multi-tab safe userSocketsMap Set', serverSrc.includes('userSocketsMap') && !serverSrc.includes('prevSocket.emit(\'session-invalidated\''));
  check('server.js shutdown stops node-cron tasks, closes Redis, and stops waBridge', serverSrc.includes('cron.getTasks') && serverSrc.includes('closeRedis') && serverSrc.includes('stopBridge'));

  // Step 6: Database timeouts, Atomic Redis Lua, Class Completion TX boundary, LRU chat cache
  const dbPool = require('../src/config/database');
  check('database pool sets statement_timeout & idle_in_transaction_session_timeout', dbPool.options.statement_timeout === 15000 && dbPool.options.idle_in_transaction_session_timeout === 30000);
  const security = require('../src/middleware/security');
  check('security exports closeRedis', typeof security.closeRedis === 'function');
  const securitySrc = fs.readFileSync(path.join(__dirname, '../src/middleware/security.js'), 'utf8');
  check('RedisFixedWindowStore uses atomic Lua eval', securitySrc.includes('redis.eval(INCREMENT_LUA'));
  const classUnitSrc = fs.readFileSync(path.join(__dirname, '../src/controllers/classUnitController.js'), 'utf8');
  const commitIdx = classUnitSrc.indexOf("await client.query('COMMIT')");
  const endRoomIdx = classUnitSrc.indexOf('await provider.endRoom(classId)');
  check('processClassCompletion calls provider.endRoom AFTER COMMIT', commitIdx > 0 && endRoomIdx > commitIdx);
  const waBridge = require('../src/services/waBridge');
  check('waBridge exports stopBridge', typeof waBridge.stopBridge === 'function');

  // Step 7: PlugNMeet auto_record, teacher_left_at, Migrations 076 & 077
  const pnm = require('../src/services/plugnmeetAdapter');
  check('plugnmeetAdapter respects per-class autoRecord=false', pnm.shouldAutoRecord({ autoRecord: false }) === false);
  const m076 = fs.readFileSync(path.join(__dirname, '../src/migrations/076_batch_monthly_snapshot_and_emi_constraints.sql'), 'utf8');
  const m077 = fs.readFileSync(path.join(__dirname, '../src/migrations/077_vps_capacity_4vcpu.sql'), 'utf8');
  check('migration 076 includes monthly_amount, auto_record, teacher_left_at, reminder_sent_at', m076.includes('monthly_amount') && m076.includes('auto_record') && m076.includes('teacher_left_at') && m076.includes('reminder_sent_at'));
  check('migration 077 sets 4-vCPU baseline without shrinking', m077.includes('GREATEST') && m077.includes('350') && m077.includes('6'));

  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
})();
