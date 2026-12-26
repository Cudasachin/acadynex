'use strict';

/**
 * crmRules — pure CRM CORE rules. No database, no imports.
 *
 * The service layer (services/crmService.js) fetches rows with SQL and applies
 * these functions in memory, so scoring, the stage machine, round-robin
 * assignment, follow-up due dates and the chatbot qualifier are unit-testable
 * without a database (see backend/tests/crm.test.cjs).
 *
 * Funnel concepts reused from demo_requests (025): a closed lead-source set for
 * reporting and a per-lead activity timeline. This pipeline never writes to
 * demo_requests — the two flows must not collide.
 */

const STAGES = ['new', 'contacted', 'qualified', 'enrolled', 'lost'];

// Forward-only pipeline; any open stage may drop to lost; lost may reopen.
const STAGE_EDGES = {
  new: ['contacted', 'lost'],
  contacted: ['qualified', 'lost'],
  qualified: ['enrolled', 'lost'],
  enrolled: [],
  lost: ['new'],
};

const LEAD_SOURCES = [
  'website', 'walk_in', 'phone', 'referral', 'whatsapp', 'social',
  'partner', 'campaign', 'other',
];

const SOURCE_ALIASES = {
  web: 'website', online: 'website', form: 'website',
  walkin: 'walk_in', front_desk: 'walk_in',
  tel: 'phone', call: 'phone',
  friend: 'referral',
  wa: 'whatsapp',
  facebook: 'social', instagram: 'social',
  ad: 'campaign', ads: 'campaign',
};

function isValidStage(stage) {
  return STAGES.includes(String(stage || '').toLowerCase());
}

function canTransitionStage(from, to) {
  const f = String(from || '').toLowerCase();
  const t = String(to || '').toLowerCase();
  if (f === t) return true;
  return (STAGE_EDGES[f] || []).includes(t);
}

function normalizeLeadSource(value) {
  const v = String(value ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!v) return 'website';
  if (LEAD_SOURCES.includes(v)) return v;
  return SOURCE_ALIASES[v] || 'other';
}

/**
 * Score events against a rule set.
 * @param {Array<string|{event:string,count?:number}>} events
 * @param {Array<{event:string,points:number}>|Object} rules
 * @returns {{ score:number, breakdown:Object }} (floored at 0)
 */
function computeScore(events, rules) {
  const table = {};
  if (Array.isArray(rules)) {
    for (const r of rules) {
      if (r && r.event) table[String(r.event)] = Number(r.points) || 0;
    }
  } else if (rules && typeof rules === 'object') {
    for (const [k, v] of Object.entries(rules)) table[String(k)] = Number(v) || 0;
  }
  const breakdown = {};
  let score = 0;
  for (const e of events || []) {
    const name = typeof e === 'string' ? e : e && e.event;
    const count = typeof e === 'string' ? 1 : Math.max(1, Number((e && e.count) || 1));
    if (!name || !(name in table)) continue;
    const pts = table[name] * count;
    breakdown[name] = (breakdown[name] || 0) + pts;
    score += pts;
  }
  return { score: Math.max(0, score), breakdown };
}

/**
 * Round-robin counsellor pick. Pure: caller persists nextIndex (e.g. in meta).
 * @returns {{ id:number, nextIndex:number }|null}
 */
function pickCounsellor(counsellorIds, lastIndex = -1) {
  const ids = (counsellorIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  if (!ids.length) return null;
  const nextIndex = (Number.isInteger(lastIndex) ? lastIndex + 1 : 0) % ids.length;
  const safe = nextIndex < 0 ? 0 : nextIndex;
  return { id: ids[safe], nextIndex: safe };
}

/** True when the lead still needs chasing and its follow-up time has passed. */
function isFollowupDue(lead, nowMs = Date.now()) {
  if (!lead || !lead.next_followup_at) return false;
  const stage = String(lead.stage || 'new').toLowerCase();
  if (stage === 'enrolled' || stage === 'lost') return false;
  const at = new Date(lead.next_followup_at).getTime();
  return !Number.isNaN(at) && at <= nowMs;
}

/** Next follow-up instant (ISO, UTC) `hours` after `base`. */
function nextFollowupAt(base, hours = 24) {
  const t = base instanceof Date ? base.getTime() : Date.parse(base);
  if (Number.isNaN(t)) return null;
  const h = Number(hours);
  if (!Number.isFinite(h) || h <= 0) return null;
  return new Date(t + h * 3600 * 1000).toISOString();
}

// ── chatbot: rule-tree qualifier + FAQ + escalation (pure) ────────────────────

const CHAT_STEPS = ['ask_name', 'ask_course', 'ask_phone', 'qualified'];

const FAQ_ANSWERS = [
  { keys: ['fee', 'price', 'cost', 'charge'], reply: 'Our course fees vary by program and batch. Share your course of interest and a counsellor will send the exact fee plan.' },
  { keys: ['timing', 'schedule', 'batch time', 'class time'], reply: 'We run morning, evening and weekend batches. Tell us your preferred timing and we will match a batch.' },
  { keys: ['demo', 'trial', 'free class'], reply: 'Yes — you can book a free demo class. Share your name, course and phone number here and we will schedule it.' },
  { keys: ['course', 'program', 'subject'], reply: 'We offer career and academic programs across levels. Tell us which course you want and we will share the syllabus.' },
  { keys: ['location', 'address', 'where', 'contact', 'phone number'], reply: 'You can reach our counselling team through this chat — share your phone number and we will call you back shortly.' },
];

const ESCALATION_KEYS = ['human', 'agent', 'person', 'call me', 'callback', 'complaint', 'refund', 'urgent'];

function matchFaq(message) {
  const m = String(message || '').toLowerCase();
  if (!m.trim()) return null;
  for (const faq of FAQ_ANSWERS) {
    if (faq.keys.some((k) => m.includes(k))) return faq.reply;
  }
  return null;
}

function wantsHuman(message) {
  const m = String(message || '').toLowerCase();
  return ESCALATION_KEYS.some((k) => m.includes(k));
}

/**
 * One chatbot turn. State shape: { step, name, course, phone, escalated }.
 * FAQ answers do NOT advance the qualifier; escalation freezes it.
 */
function chatNextStep(state, message) {
  const s = { step: 'ask_name', name: null, course: null, phone: null, escalated: false, ...(state || {}) };
  const text = String(message || '').trim();

  if (s.escalated) {
    return { reply: 'A counsellor has your request and will reach out shortly. Anything else I can note down?', state: s, qualified: false, escalated: true };
  }
  if (wantsHuman(text)) {
    s.escalated = true;
    return { reply: 'Connecting you to a counsellor — they will pick this up shortly. Your details so far are saved.', state: s, qualified: false, escalated: true };
  }

  const faq = matchFaq(text);
  if (faq && s.step === 'qualified') return { reply: faq, state: s, qualified: true, escalated: false };

  switch (s.step) {
    case 'ask_name': {
      if (text && !faq) {
        s.name = text.slice(0, 120);
        s.step = 'ask_course';
        return { reply: `Thanks ${s.name}! Which course are you interested in?`, state: s, qualified: false, escalated: false };
      }
      return { reply: faq || 'Hi! I can help you pick a course or book a free demo. What is your name?', state: s, qualified: false, escalated: false };
    }
    case 'ask_course': {
      if (text && !faq) {
        s.course = text.slice(0, 120);
        s.step = 'ask_phone';
        return { reply: `Great choice. What is your phone number so a counsellor can reach you about ${s.course}?`, state: s, qualified: false, escalated: false };
      }
      return { reply: faq || 'Which course are you interested in?', state: s, qualified: false, escalated: false };
    }
    case 'ask_phone': {
      const digits = text.replace(/\D/g, '');
      if (digits.length >= 8 && digits.length <= 15) {
        s.phone = digits;
        s.step = 'qualified';
        return { reply: 'You are all set! A counsellor will call you shortly to schedule your free demo.', state: s, qualified: true, escalated: false };
      }
      return { reply: faq || 'Please share a valid phone number (8–15 digits) so we can reach you.', state: s, qualified: false, escalated: false };
    }
    default:
      s.step = 'qualified';
      return { reply: faq || 'Thanks! A counsellor will be in touch shortly.', state: s, qualified: true, escalated: false };
  }
}

// ── offline-conversion CSV (Google Ads import shape) ──────────────────────────

const CONVERSION_COLUMNS = ['Google Click ID', 'Conversion Name', 'Conversion Time', 'Conversion Value', 'Conversion Currency'];

function csvCell(value) {
  const s = value === null || value === undefined ? '' : String(value);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function toConversionCsv(rows) {
  const lines = [CONVERSION_COLUMNS.join(',')];
  for (const r of rows || []) {
    lines.push([r.gclid, r.conversion_name, r.conversion_time, r.conversion_value, r.conversion_currency].map(csvCell).join(','));
  }
  return lines.join('\n') + '\n';
}

module.exports = {
  STAGES,
  STAGE_EDGES,
  LEAD_SOURCES,
  CHAT_STEPS,
  CONVERSION_COLUMNS,
  isValidStage,
  canTransitionStage,
  normalizeLeadSource,
  computeScore,
  pickCounsellor,
  isFollowupDue,
  nextFollowupAt,
  matchFaq,
  wantsHuman,
  chatNextStep,
  toConversionCsv,
};
