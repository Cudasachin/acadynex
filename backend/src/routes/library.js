/**
 * library.js — RECORDING LIBRARY routes (flag: learn.library).
 *
 * Mount (server.js — snippet only, central file is frozen):
 *   app.use('/api/library', require('./routes/library'));
 *
 * Recordings themselves live under /api/recordings (recordings.js); this
 * router only adds library behaviour on top of the existing tables:
 *
 * GET  /search?q=               transcript full-text search (recording_transcripts)
 * POST /:id/transcribe          queue transcription via aiService.transcribeRecording
 * GET  /clips                   my clips (?recording_id= filter)
 * POST /clips                   create a clip {recording_id, title, starts_at_sec, ends_at_sec}
 * PUT  /clips/:clipId           rename / re-trim an owned clip
 * DELETE /clips/:clipId         delete an owned clip
 * GET  /clips/shared/:token     public share link (no auth)
 */

'use strict';

const express = require('express');
const crypto = require('crypto');
const router = express.Router();

const { numericIdParam } = require('../utils/params');
router.param('id', numericIdParam('id'));
router.param('clipId', numericIdParam('clipId'));

const { auth, authorize } = require('../middleware/auth');
const { tenantIdOf, isPrivileged } = require('../middleware/scope');
const pool = require('../config/database');

let flagCheck = (req, res, next) => next();
try {
  flagCheck = require('../services/featureFlags').requireFlag('learn.library');
} catch (_) { /* fail open */ }

const ROLES = ['student', 'teacher', 'admin', 'sub_admin', 'channel_partner'];

function snippet(text, q, radius = 80) {
  if (!text) return '';
  const i = text.toLowerCase().indexOf(String(q || '').toLowerCase());
  if (i < 0) return text.slice(0, radius * 2);
  return text.slice(Math.max(0, i - radius), i + String(q).length + radius);
}

// Transcript full-text search across this tenant's completed transcripts.
// A transcript is the recording's content, so a match is only returned when the
// caller may actually watch that class (batch enrollment + fee lock). Search
// must not become a side door around the recording authorization.
router.get('/search', auth, flagCheck, authorize(...ROLES), async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    if (!q) return res.json({ results: [] });
    // Over-fetch candidates: the per-class filter below drops rows the caller
    // cannot read, and a SQL LIMIT 25 first could hide accessible matches behind
    // denied ones. The batched authorizer costs a constant number of queries.
    const { rows } = await pool.query(
      `SELECT t.recording_id, t.language, t.text, cr.class_id, cr.file_name,
              lc.batch_id, lc.instructor_id
         FROM recording_transcripts t
         JOIN class_recordings cr ON cr.id = t.recording_id
         LEFT JOIN live_classes lc ON lc.id = cr.class_id
        WHERE t.tenant_id = $1 AND cr.tenant_id = $1
          AND t.status = 'completed' AND t.text ILIKE $2
        ORDER BY t.updated_at DESC LIMIT 200`,
      [tenantIdOf(req.user), `%${q}%`]
    );

    let verdicts;
    try {
      const { canReadClassRecordingsBatch } = require('../controllers/recordingController');
      verdicts = await canReadClassRecordingsBatch(req.user, rows);
    } catch (err) {
      console.error('❌ [library] recording authorization unavailable:', err.message);
      return res.status(503).json({ error: 'Recording authorization is unavailable' });
    }

    const results = rows
      .filter((r) => { const v = verdicts.get(String(r.class_id)); return v && v.ok; })
      .slice(0, 25)
      .map((r) => ({
        recording_id: r.recording_id,
        language: r.language,
        text: r.text,
        class_id: r.class_id,
        file_name: r.file_name,
        snippet: snippet(r.text, q),
      }));
    return res.json({ results });
  } catch (err) {
    console.error('❌ [library] GET /search failed:', err.message);
    return res.status(500).json({ error: 'Search failed' });
  }
});

// Queue (or re-check) transcription for one recording via the existing service.
router.post('/:id/transcribe', auth, flagCheck, authorize(...ROLES), async (req, res) => {
  try {
    let out;
    try {
      out = await require('../services/aiService').transcribeRecording({
        user: req.user,
        recordingId: Number(req.params.id),
        language: req.body?.language || req.query.language || 'en',
      });
    } catch (err) {
      return res.status(err.status || 500).json({ error: err.message || 'Transcription failed' });
    }
    return res.status(202).json(out);
  } catch (err) {
    console.error('❌ [library] POST /:id/transcribe failed:', err.message);
    return res.status(500).json({ error: 'Transcription failed' });
  }
});

router.get('/clips', auth, flagCheck, authorize(...ROLES), async (req, res) => {
  try {
    const params = [tenantIdOf(req.user)];
    let sql = 'SELECT * FROM recording_clips WHERE tenant_id = $1';
    // "My clips": non-privileged users see only their own. Listing every clip in
    // the tenant leaked other users' share tokens (public recording capabilities).
    if (!isPrivileged(req.user)) {
      params.push(req.user.id);
      sql += ` AND owner_id = $${params.length}`;
    }
    if (req.query.recording_id) {
      params.push(Number(req.query.recording_id));
      sql += ` AND recording_id = $${params.length}`;
    }
    sql += ' ORDER BY created_at DESC LIMIT 100';
    const { rows } = await pool.query(sql, params);
    return res.json({ clips: rows });
  } catch (err) {
    console.error('❌ [library] GET /clips failed:', err.message);
    return res.status(500).json({ error: 'Failed to load clips' });
  }
});

router.post('/clips', auth, flagCheck, authorize(...ROLES), async (req, res) => {
  try {
    const { recording_id, title, starts_at_sec, ends_at_sec } = req.body || {};
    const start = Number(starts_at_sec);
    const end = Number(ends_at_sec);
    if (!Number.isInteger(Number(recording_id)) || !Number.isFinite(start) || !Number.isFinite(end)) {
      return res.status(400).json({ error: 'recording_id, starts_at_sec and ends_at_sec are required' });
    }
    if (!(start >= 0 && end > start)) {
      return res.status(400).json({ error: 'Invalid clip range' });
    }

    // A clip is a capability on a recording: the caller must be in the recording's
    // tenant AND allowed to read it. Without this gate any user could mint a
    // public share link to ANY recording — even another tenant's (the DRM entry
    // chain). Reuse the canonical recording authorization (tenant + enrollment +
    // fee lock), lazily so a hot recordingController cannot crash this route.
    const rec = await pool.query(
      'SELECT id, tenant_id, class_id FROM class_recordings WHERE id = $1',
      [Number(recording_id)]
    );
    const recording = rec.rows[0];
    if (!recording) return res.status(404).json({ error: 'Recording not found' });
    if (recording.tenant_id != null && Number(recording.tenant_id) !== tenantIdOf(req.user)) {
      return res.status(404).json({ error: 'Recording not found' });
    }
    let access;
    try {
      const { canReadClassRecordings } = require('../controllers/recordingController');
      access = await canReadClassRecordings(req.user, recording.class_id);
    } catch (err) {
      console.error('❌ [library] recording authorization unavailable:', err.message);
      return res.status(503).json({ error: 'Recording authorization is unavailable' });
    }
    if (!access || !access.ok) {
      return res.status(access?.status || 403).json({ error: access?.error || 'Access denied' });
    }

    const token = crypto.randomBytes(16).toString('hex');
    const { rows } = await pool.query(
      `INSERT INTO recording_clips (tenant_id, recording_id, owner_id, title, starts_at_sec, ends_at_sec, share_token)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [tenantIdOf(req.user), Number(recording_id), req.user.id, title || null, Math.floor(start), Math.floor(end), token]
    );
    return res.status(201).json(rows[0]);
  } catch (err) {
    console.error('❌ [library] POST /clips failed:', err.message);
    return res.status(500).json({ error: 'Failed to create clip' });
  }
});

router.put('/clips/:clipId', auth, flagCheck, authorize(...ROLES), async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT * FROM recording_clips WHERE id = $1 AND tenant_id = $2',
      [req.params.clipId, tenantIdOf(req.user)]
    );
    if (!rows.length) return res.status(404).json({ error: 'Clip not found' });
    if (rows[0].owner_id && Number(rows[0].owner_id) !== Number(req.user.id)
      && !['admin', 'sub_admin'].includes(req.user.role)) {
      return res.status(403).json({ error: 'Access denied' });
    }
    const next = {
      title: req.body?.title !== undefined ? req.body.title : rows[0].title,
      starts_at_sec: req.body?.starts_at_sec !== undefined ? Math.floor(Number(req.body.starts_at_sec)) : rows[0].starts_at_sec,
      ends_at_sec: req.body?.ends_at_sec !== undefined ? Math.floor(Number(req.body.ends_at_sec)) : rows[0].ends_at_sec,
    };
    if (!(next.starts_at_sec >= 0 && next.ends_at_sec > next.starts_at_sec)) {
      return res.status(400).json({ error: 'Invalid clip range' });
    }
    const { rows: updated } = await pool.query(
      'UPDATE recording_clips SET title = $1, starts_at_sec = $2, ends_at_sec = $3 WHERE id = $4 RETURNING *',
      [next.title, next.starts_at_sec, next.ends_at_sec, req.params.clipId]
    );
    return res.json(updated[0]);
  } catch (err) {
    console.error('❌ [library] PUT /clips/:clipId failed:', err.message);
    return res.status(500).json({ error: 'Failed to update clip' });
  }
});

router.delete('/clips/:clipId', auth, flagCheck, authorize(...ROLES), async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT * FROM recording_clips WHERE id = $1 AND tenant_id = $2',
      [req.params.clipId, tenantIdOf(req.user)]
    );
    if (!rows.length) return res.status(404).json({ error: 'Clip not found' });
    if (rows[0].owner_id && Number(rows[0].owner_id) !== Number(req.user.id)
      && !['admin', 'sub_admin'].includes(req.user.role)) {
      return res.status(403).json({ error: 'Access denied' });
    }
    await pool.query('DELETE FROM recording_clips WHERE id = $1', [req.params.clipId]);
    return res.json({ deleted: true });
  } catch (err) {
    console.error('❌ [library] DELETE /clips/:clipId failed:', err.message);
    return res.status(500).json({ error: 'Failed to delete clip' });
  }
});

// Public share link — intentionally no auth/flag: the token is the secret.
router.get('/clips/shared/:token', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT c.*, cr.class_id, cr.file_name
         FROM recording_clips c
         JOIN class_recordings cr ON cr.id = c.recording_id
        WHERE c.share_token = $1`,
      [String(req.params.token)]
    );
    if (!rows.length) return res.status(404).json({ error: 'Clip not found' });
    return res.json(rows[0]);
  } catch (err) {
    console.error('❌ [library] GET /clips/shared/:token failed:', err.message);
    return res.status(500).json({ error: 'Failed to load shared clip' });
  }
});

module.exports = router;
