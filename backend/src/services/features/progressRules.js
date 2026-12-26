/**
 * progressRules.js — PURE rules for PROGRESS-PATH + PRONUNCIATION + TRAINING.
 *
 * No database, no clock, no randomness, no secrets. Tested by
 * tests/progress.test.cjs (plain node, no DB).
 */

'use strict';

const FLAGS = { PATH: 'learn.gamify', VOICE: 'learn.voice' };

// ── CEFR ─────────────────────────────────────────────────────────────────────

const CEFR_ORDER = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'];

function normalizeCefr(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim().toUpperCase();
  return CEFR_ORDER.includes(s) ? s : null;
}

function cefrRank(v) {
  const n = normalizeCefr(v);
  return n === null ? CEFR_ORDER.length : CEFR_ORDER.indexOf(n);
}

/** -1 / 0 / 1 by CEFR rank. Unknown levels sort AFTER C2. */
function compareCefr(a, b) {
  const ra = cefrRank(a);
  const rb = cefrRank(b);
  return ra < rb ? -1 : ra > rb ? 1 : 0;
}

/** Next CEFR level, or null at C2 / on invalid input. */
function nextCefr(v) {
  const n = normalizeCefr(v);
  if (!n) return null;
  const i = CEFR_ORDER.indexOf(n);
  return i >= CEFR_ORDER.length - 1 ? null : CEFR_ORDER[i + 1];
}

/** Sort level rows by CEFR rank, then sort, then id. Pure copy. */
function sortLevelRows(rows) {
  return [...(rows || [])].sort((a, b) =>
    compareCefr(a.cefr, b.cefr)
    || (Number(a.sort) || 0) - (Number(b.sort) || 0)
    || (Number(a.id) || 0) - (Number(b.id) || 0)
  );
}

// ── Milestones ───────────────────────────────────────────────────────────────

/** Integer 0..100. Empty level = 0. Clamped so over-completion never exceeds 100. */
function milestonePct(done, total) {
  const d = Number(done);
  const t = Number(total);
  if (!Number.isFinite(d) || !Number.isFinite(t) || t <= 0 || d <= 0) return 0;
  return Math.min(100, Math.round((d / t) * 100));
}

// ── Pronunciation bands ──────────────────────────────────────────────────────

const PRON_BANDS = [
  { band: 'excellent', min: 90, label: 'Excellent' },
  { band: 'good', min: 75, label: 'Good' },
  { band: 'fair', min: 60, label: 'Fair' },
  { band: 'developing', min: 40, label: 'Developing' },
  { band: 'needs-practice', min: 0, label: 'Needs practice' },
];

/** {band, label} for a 0..100 score, or null on invalid input. */
function pronunciationBand(score) {
  const s = Number(score);
  if (!Number.isFinite(s) || s < 0 || s > 100) return null;
  const b = PRON_BANDS.find((x) => s >= x.min) || PRON_BANDS[PRON_BANDS.length - 1];
  return { band: b.band, label: b.label };
}

// ── Training ─────────────────────────────────────────────────────────────────

const TRAINING_PASS_MARK = 60;

function trainingPassed(score) {
  const s = Number(score);
  return Number.isFinite(s) && s >= TRAINING_PASS_MARK;
}

// ── Pronunciation input ──────────────────────────────────────────────────────

const AUDIO_EXTS = ['.mp3', '.wav', '.webm', '.m4a', '.ogg'];

/** Stored audio reference only (upload lives elsewhere). Rejects traversal. */
function isAudioPath(p) {
  if (typeof p !== 'string') return false;
  const s = p.trim();
  if (!s || s.includes('..')) return false;
  const lower = s.toLowerCase();
  return AUDIO_EXTS.some((ext) => lower.endsWith(ext));
}

// ── STUB scorer (clearly labeled, deterministic, no network) ─────────────────
// Used when Azure Speech is not wired (see progressService.scorePronunciation).
// FNV-1a over prompt+audio_path → stable 55.00..97.00 so the same attempt
// always scores the same and demos are reproducible.

function stubPronunciationScore(prompt, audioPath) {
  const s = `${String(prompt || '')}::${String(audioPath || '')}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  const score = Number((55 + (h % 4201) / 100).toFixed(2)); // 55.00..97.00
  return {
    score,
    provider: 'stub',
    detail: {
      stub: true,
      label: 'STUB-SCORER: deterministic hash fallback, not a speech model',
      prompt_chars: String(prompt || '').length,
    },
  };
}

module.exports = {
  FLAGS,
  CEFR_ORDER,
  normalizeCefr,
  compareCefr,
  nextCefr,
  sortLevelRows,
  milestonePct,
  PRON_BANDS,
  pronunciationBand,
  TRAINING_PASS_MARK,
  trainingPassed,
  AUDIO_EXTS,
  isAudioPath,
  stubPronunciationScore,
};
