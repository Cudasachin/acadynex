/**
 * aiController.js — HTTP surface for the AI layer.
 *
 * Thin on purpose: authorisation of the RESOURCE (which batch, which recording,
 * whose doubt) happens in services/aiService.js, because that is where the row
 * is loaded. What is here is auth/role middleware, parameter picking, and the
 * error shape. Two rules this file must keep:
 *
 *   1. Never forward a body field into a prompt-building parameter that the
 *      service does not explicitly whitelist. `req.body` is passed as-is to
 *      aiService, and aiService reads exactly the keys it documents — that is
 *      the guardrail-1 shape argument, and widening it here would break it.
 *   2. Never 500 without a code. Every failure the AI layer can produce is an
 *      AiError with a machine-readable `code` the frontend switches on
 *      (AI_BUDGET_EXCEEDED, AI_DISABLED, AI_NOT_CONFIGURED, AI_TIMEOUT, ...).
 *
 * Mount it with:
 *   const ai = require('./controllers/aiController');
 *   app.use('/api/ai', ai.router);
 *
 * There is deliberately NO publish route in here. Publishing a generated
 * question is a teacher action that goes through the existing assessment
 * endpoints (routes/assessments.js), so that "AI wrote it, a human approved it"
 * has exactly one implementation to audit.
 */

'use strict';

const express = require('express');
const pool = require('../config/database');
const ai = require('../services/aiService');
const provider = require('../services/aiProvider');
const guard = require('../services/aiGuardrails');
const { auth, authorize, requireAdminOnly, requireManagerPermission } = require('../middleware/auth');
const { tenantIdOf } = require('../middleware/scope');

/** Turn whatever the service threw into the response the client should see. */
function reply(res, error, context = {}) {
  if (error && typeof error.code === 'string' && error.code.startsWith('AI_')) {
    // A guardrail or provider error. Anything that carries an AI_* code but no
    // status is an unwrapped guardrail rejection: 422, never a bare 500, because
    // 500 tells the owner nothing and tells the client "try again" when retrying
    // is exactly what must not happen.
    const status = Number(error.status) || 422;
    if (status >= 500) console.error(`[AI] ${error.code}: ${error.message}`);
    return res.status(status).json({
      error: error.message || 'AI request failed',
      code: error.code,
      ...(error.detail ? { detail: error.detail } : {}),
      ...(error.generationId ? { generation_id: Number(error.generationId) } : {}),
      ...context,
    });
  }
  if (error && error.code === 'OUT_OF_SCOPE') {
    return res.status(403).json({ error: error.message || 'Access denied', code: 'OUT_OF_SCOPE' });
  }
  // An unknown error is a bug, not a guardrail. Say as little as possible and
  // log the whole thing — provider messages can carry echo'd prompt fragments.
  console.error('[AI] unexpected failure:', error);
  return res.status(500).json({ error: 'AI request failed', code: 'AI_INTERNAL' });
}

// ── question generation (teacher / admin) ────────────────────────────────────

async function generateQuestions(req, res) {
  try {
    const out = await ai.generateQuestions({ user: req.user, body: req.body || {} });
    return res.status(201).json(out);
  } catch (error) {
    return reply(res, error);
  }
}

async function listGenerations(req, res) {
  try {
    const generations = await ai.listGenerations({
      user: req.user,
      kind: req.query.kind || null,
      limit: req.query.limit,
    });
    return res.json({ generations, prompt_version: guard.PROMPT_VERSION });
  } catch (error) {
    return reply(res, error);
  }
}

async function getGeneration(req, res) {
  try {
    return res.json(await ai.getGeneration({ user: req.user, id: req.params.id }));
  } catch (error) {
    return reply(res, error);
  }
}

// ── doubt tutor (student-facing) ─────────────────────────────────────────────

async function answerDoubt(req, res) {
  try {
    const out = await ai.answerDoubt({ user: req.user, body: req.body || {} });
    // A refusal is a successful, complete answer to the request: the guardrail
    // fired before any money moved. 200 + refused:true keeps the client honest
    // about why there is no answer.
    return res.status(out.refused ? 200 : 201).json(out);
  } catch (error) {
    return reply(res, error);
  }
}

async function myDoubtAnswers(req, res) {
  try {
    if (req.user.role !== 'student' && !req.user.is_demo) {
      return res.status(403).json({ error: 'Only students can list their own tutor answers', code: 'AI_ROLE_DENIED' });
    }
    const answers = await ai.ownDoubtAnswers({ user: req.user, limit: req.query.limit });
    return res.json({ answers });
  } catch (error) {
    return reply(res, error);
  }
}

// ── transcription ────────────────────────────────────────────────────────────

async function queueTranscription(req, res) {
  try {
    const out = await ai.transcribeRecording({
      user: req.user,
      recordingId: Number(req.params.recordingId),
      language: req.body && req.body.language ? req.body.language : 'en',
    });
    return res.status(out.already_queued ? 200 : 202).json({
      ...out,
      notice: 'Queued. Nothing has been transcribed yet — a worker tick picks it up.',
    });
  } catch (error) {
    return reply(res, error);
  }
}

async function getTranscript(req, res) {
  try {
    const transcript = await ai.getTranscript({
      user: req.user,
      recordingId: Number(req.params.recordingId),
      language: req.query.language || 'en',
    });
    return res.json({ transcript });
  } catch (error) {
    return reply(res, error);
  }
}

async function listBatchTranscripts(req, res) {
  try {
    const transcripts = await ai.listTranscripts({ user: req.user, batchId: Number(req.params.batchId), limit: req.query.limit });
    return res.json({ transcripts });
  } catch (error) {
    return reply(res, error);
  }
}

/**
 * Drain the transcription queue. Admin-only and synchronous for up to `limit`
 * rows; server.js may also call services/aiService#runTranscriptionQueue() from
 * a cron tick, which is the intended steady-state path. This endpoint exists so
 * an operator can force one tick after fixing a recording path without a deploy.
 */
async function runTranscriptionNow(req, res) {
  try {
    const result = await ai.runTranscriptionQueue({
      limit: req.body && req.body.limit,
      tenantId: req.body && req.body.scope_tenant_id ? Number(req.body.scope_tenant_id) : null,
    });
    return res.json(result);
  } catch (error) {
    return reply(res, error);
  }
}

// ── ledger, ceilings, capability ─────────────────────────────────────────────

async function usage(req, res) {
  try {
    return res.json(await ai.usageSummary({ user: req.user }));
  } catch (error) {
    return reply(res, error);
  }
}

async function budget(req, res) {
  try {
    if (req.user.role !== 'admin' && req.user.role !== 'sub_admin') {
      return res.status(403).json({ error: 'Not allowed to read the AI budget', code: 'AI_ROLE_DENIED' });
    }
    const budget = await ai.getBudget(tenantIdOf(req.user));
    return res.json({
      budget: { ...budget, monthly_limit_inr: Number(budget.monthly_limit_paise) / 100 },
      prices_as_of: guard.PRICE_TABLE_DATE,
      note: 'Cost estimates come from the hand-maintained price table in services/aiGuardrails.js, not from a provider invoice.',
    });
  } catch (error) {
    return reply(res, error);
  }
}

async function updateBudget(req, res) {
  try {
    const row = await ai.updateBudget({
      user: req.user,
      // The tenant is the caller's own, except for the platform owner.
      //
      // `role === 'admin'` is the PLATFORM OWNER in this deployment (a
      // per-institute administrator is `sub_admin`), and the service already
      // refuses a cross-tenant write for anyone else
      // (aiService.updateBudget → 'Only the platform owner may change another
      // institute's budget'). The controller therefore only forwards an
      // explicit tenant for the owner, and lets the service decide.
      tenantId: req.user.role === 'admin' ? req.body.tenant_id : undefined,
      body: req.body || {},
    });
    return res.json({ budget: { ...row, monthly_limit_inr: Number(row.monthly_limit_paise) / 100 } });
  } catch (error) {
    return reply(res, error);
  }
}

/** Kill switch. Owner-only, because it is the thing that stops the invoice. */
async function setKillSwitch(req, res) {
  try {
    const enabled = req.body && req.body.enabled === true;
    const tenantId = tenantIdOf(req.user);
    await pool.query(
      `INSERT INTO system_settings (key, value, description, tenant_id, updated_at)
       VALUES ('ai_enabled', $2, 'AI kill switch. See services/aiService.js#isAiEnabled().', $1, NOW())
       ON CONFLICT (tenant_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [tenantId, enabled ? 'true' : 'false']
    );
    await ai.logGuardrailEvent({
      tenantId, event: 'kill_switch', code: enabled ? 'AI_REENABLED' : 'AI_DISABLED',
      userId: req.user.id, detail: { by: 'admin_ui' },
    });
    return res.json({ ai_enabled: enabled, tenant_id: tenantId });
  } catch (error) {
    return reply(res, error);
  }
}

async function status(req, res) {
  try {
    return res.json(await ai.capabilityStatus({ user: req.user }));
  } catch (error) {
    return reply(res, error);
  }
}

// ── DB-managed provider keys (AdminAiPage; owner-only writes) ────────────────
// Replace semantics: one row per tenant, a save overwrites. The runtime picks
// the new key up immediately — no restart, no env edit.

async function getKeys(req, res) {
  try {
    const tenantId = tenantIdOf(req.user);
    const r = await pool.query(
      `SELECT key, value, updated_at FROM system_settings
        WHERE tenant_id = $1 AND key IN ('ai_api_key', 'ai_api_provider')`,
      [tenantId]
    );
    const row = Object.fromEntries(r.rows.map((x) => [x.key, x]));
    const hasDb = Boolean(row.ai_api_key && row.ai_api_key.value);
    return res.json({
      source: provider.runtimeSource(tenantId),
      provider: hasDb && row.ai_api_provider ? row.ai_api_provider.value : null,
      masked: hasDb ? provider.maskApiKey(row.ai_api_key.value) : null,
      updated_at: hasDb ? row.ai_api_key.updated_at : null,
      tenant_id: tenantId,
    });
  } catch (error) {
    return reply(res, error);
  }
}

async function putKeys(req, res) {
  try {
    const tenantId = tenantIdOf(req.user);
    const body = req.body || {};
    const p = String(body.provider || '').toLowerCase();
    const key = String(body.key || '').trim();
    if (!Object.hasOwn(provider.PROVIDERS, p)) {
      return res.status(400).json({ error: 'Unknown provider', code: 'AI_BAD_PROVIDER' });
    }
    if (!key || key.length < 8) {
      return res.status(400).json({ error: 'Key looks empty', code: 'AI_BAD_KEY' });
    }
    await pool.query(
      `INSERT INTO system_settings (key, value, description, tenant_id, updated_at)
       VALUES ('ai_api_key', $2, 'DB-managed AI provider key (AdminAiPage). Save replaces.', $1, NOW())
       ON CONFLICT (tenant_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [tenantId, key]
    );
    await pool.query(
      `INSERT INTO system_settings (key, value, description, tenant_id, updated_at)
       VALUES ('ai_api_provider', $2, 'Provider for the DB-managed AI key.', $1, NOW())
       ON CONFLICT (tenant_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [tenantId, p]
    );
    provider.setRuntimeKey(key, p, tenantId);
    await ai.logGuardrailEvent({
      tenantId, event: 'key_saved', code: 'AI_KEY_SAVED',
      userId: req.user.id, detail: { provider: p, masked: provider.maskApiKey(key) },
    });
    return res.json({ saved: true, provider: p, masked: provider.maskApiKey(key), source: 'database' });
  } catch (error) {
    return reply(res, error);
  }
}

async function deleteKeys(req, res) {
  try {
    const tenantId = tenantIdOf(req.user);
    await pool.query(
      `DELETE FROM system_settings WHERE tenant_id = $1 AND key IN ('ai_api_key', 'ai_api_provider')`,
      [tenantId]
    );
    provider.clearRuntimeKey(tenantId);
    await ai.logGuardrailEvent({
      tenantId, event: 'key_deleted', code: 'AI_KEY_DELETED',
      userId: req.user.id, detail: { by: 'admin_ui' },
    });
    return res.json({ deleted: true, source: provider.runtimeSource(tenantId) });
  } catch (error) {
    return reply(res, error);
  }
}

// ── router ───────────────────────────────────────────────────────────────────

const router = express.Router();

router.get('/status', auth, authorize('admin', 'sub_admin', 'teacher'), requireManagerPermission('ai', 'read'), status);

router.post('/questions', auth, authorize('teacher', 'admin', 'sub_admin'), requireManagerPermission('ai', 'write'), generateQuestions);
router.get('/generations', auth, authorize('teacher', 'admin', 'sub_admin'), requireManagerPermission('ai', 'read'), listGenerations);
router.get('/generations/:id', auth, authorize('teacher', 'admin', 'sub_admin'), requireManagerPermission('ai', 'read'), getGeneration);

router.post('/doubt/answer', auth, answerDoubt);
router.get('/doubt/mine', auth, myDoubtAnswers);

router.post('/recordings/:recordingId/transcribe', auth, authorize('teacher', 'admin', 'sub_admin'), requireManagerPermission('ai', 'write'), queueTranscription);
router.get('/recordings/:recordingId/transcript', auth, getTranscript);
router.get('/transcripts/batch/:batchId', auth, authorize('teacher', 'admin', 'sub_admin'), listBatchTranscripts);
router.post('/transcriptions/run', auth, requireAdminOnly, runTranscriptionNow);

router.get('/usage', auth, authorize('admin', 'sub_admin'), usage);
router.get('/budget', auth, authorize('admin', 'sub_admin'), budget);
router.put('/budget', auth, requireAdminOnly, updateBudget);
router.put('/kill-switch', auth, requireAdminOnly, setKillSwitch);

router.get('/keys', auth, authorize('admin', 'sub_admin'), getKeys);
router.put('/keys', auth, requireAdminOnly, putKeys);
router.delete('/keys', auth, requireAdminOnly, deleteKeys);

module.exports = {
  router,
  generateQuestions,
  listGenerations,
  getGeneration,
  answerDoubt,
  myDoubtAnswers,
  queueTranscription,
  getTranscript,
  listBatchTranscripts,
  runTranscriptionNow,
  usage,
  budget,
  updateBudget,
  setKillSwitch,
  status,
  getKeys,
  putKeys,
  deleteKeys,
  // Re-exported so a caller (or a test) can reach the layers underneath without
  // going through HTTP.
  ai,
  provider,
  guard,
};
