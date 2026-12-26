/**
 * preferencesRouter.js — the endpoint the List-Unsubscribe header points at.
 *
 * Lives in src/email/ (not src/routes/) so it is a new file that cannot collide
 * with the routes being edited for multi-tenancy; server.js mounts it as
 *   app.use('/api/email', require('./email/preferencesRouter'));
 *
 * Auth is the HMAC token itself: a student reading mail on a borrowed laptop
 * must be able to change preferences without remembering a password, and the
 * token leaks nothing (see preferences.js). Transactional/security categories are
 * rendered as always-on and are refused on write, in code and by the DB CHECK.
 */

'use strict';

const express = require('express');
const pool = require('../config/database');
const {
  CATEGORIES,
  CATEGORY_MAP,
  verifyUnsubscribeToken,
  setPreference,
  getPreferenceMap,
  isBlockable,
  defaultEnabled,
} = require('./preferences');

const router = express.Router();

function esc(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

async function identify(req, res) {
  const userId = verifyUnsubscribeToken(req.params.token);
  if (!userId) {
    res.status(400).send('<!DOCTYPE html><html><body><p>This unsubscribe link is not valid. Sign in to the portal to manage your email settings.</p></body></html>');
    return null;
  }
  try {
    const userRes = await pool.query('SELECT id, name, email FROM users WHERE id = $1', [userId]);
    if (userRes.rows.length === 0) {
      res.status(404).send('<!DOCTYPE html><html><body><p>Account not found.</p></body></html>');
      return null;
    }
    return userRes.rows[0];
  } catch (err) {
    console.error('[EMAIL-PREF] Lookup failed:', err.message);
    res.status(500).send('<!DOCTYPE html><html><body><p>Preferences are unavailable right now. Please try again later.</p></body></html>');
    return null;
  }
}

function page({ user, token, state, saved }) {
  const rows = CATEGORIES.map((category) => [category, CATEGORY_MAP[category]]).map(([category, info]) => {
    const blockable = isBlockable(category);
    const enabled = state[category] === undefined ? defaultEnabled(category) : state[category];
    return `<tr>
      <td style="padding:12px 10px;border-bottom:1px solid #e5e7eb;font-size:15px;color:#1f2937;">${esc(info.label)}</td>
      <td style="padding:12px 10px;border-bottom:1px solid #e5e7eb;font-size:15px;text-align:right;">
        ${blockable
          ? `<label><input type="checkbox" name="${esc(category)}" value="on" ${enabled ? 'checked' : ''}> ${enabled ? 'On' : 'Off'}</label>`
          : `<span style="color:#5b6472;">Always on</span>`}
      </td></tr>`;
  }).join('');

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Email preferences</title></head>
<body style="margin:0;padding:24px 14px;background:#f4f6fb;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1f2937;">
<main style="max-width:620px;margin:0 auto;background:#fff;border:1px solid #e5e7eb;border-radius:10px;padding:22px;">
  <h1 style="margin:0 0 6px;font-size:21px;">Email preferences</h1>
  <p style="margin:0 0 16px;font-size:15px;color:#5b6472;">Signed in as <strong>${esc(user.email)}</strong>${user.name ? ` (${esc(user.name)})` : ''}.</p>
  ${saved ? '<p style="margin:0 0 16px;padding:10px 12px;background:#e9f7ef;border-left:3px solid #2f855a;font-size:14px;">Saved.</p>' : ''}
  <form method="post" action="/api/email/preferences/${esc(token)}">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;">
      <tbody>${rows}</tbody>
    </table>
    <p style="font-size:13px;color:#5b6472;">Account access, receipts and security alerts stay on — a portal you cannot log in to, or a payment you are not told about, is not a choice we can offer you.</p>
    <button type="submit" name="action" value="save" style="padding:11px 20px;font-size:15px;font-weight:600;color:#fff;background:#2f6df6;border:0;border-radius:6px;">Save preferences</button>
    <button type="submit" name="action" value="unsubscribe_all" style="margin-left:8px;padding:11px 20px;font-size:15px;color:#5b6472;background:#eef1f6;border:1px solid #d7dce5;border-radius:6px;">Unsubscribe from all optional email</button>
  </form>
</main></body></html>`;
}

router.get('/preferences/:token', async (req, res) => {
  const user = await identify(req, res);
  if (!user) return;
  const state = await getPreferenceMap(user.id, 'email');
  res.send(page({ user, token: req.params.token, state, saved: req.query.saved === '1' }));
});

router.post('/preferences/:token', async (req, res) => {
  const user = await identify(req, res);
  if (!user) return;

  const body = req.body || {};
  const isOneClick = String(body['List-Unsubscribe'] || '').toLowerCase() === 'List-Unsubscribe=One-Click';
  const action = body.action || (isOneClick ? 'unsubscribe_all' : 'save');

  if (action === 'unsubscribe_all' || isOneClick) {
    for (const category of CATEGORIES) {
      if (isBlockable(category)) {
        await setPreference({ userId: user.id, category, enabled: false, consentSource: 'unsubscribe_link' });
      }
    }
    return res.send(page({ user, token: req.params.token, state: await getPreferenceMap(user.id, 'email'), saved: true }));
  }

  for (const category of CATEGORIES) {
    if (!isBlockable(category)) continue;
    const enabled = Boolean(body[category]);
    await setPreference({ userId: user.id, category, enabled, consentSource: 'preference_screen' });
  }
  res.send(page({ user, token: req.params.token, state: await getPreferenceMap(user.id, 'email'), saved: true }));
});

/** JSON mirror of the same page, for the portal UI and for tests. */
router.get('/preferences/:token/state', async (req, res) => {
  const userId = verifyUnsubscribeToken(req.params.token);
  if (!userId) return res.status(400).json({ error: 'Invalid token' });
  try {
    const state = await getPreferenceMap(userId, 'email');
    res.json({
      userId,
      categories: CATEGORIES.map((category) => [category, CATEGORY_MAP[category]]).map(([category, info]) => ({
        category,
        label: info.label,
        blockable: isBlockable(category),
        enabled: state[category] === undefined ? defaultEnabled(category) : state[category],
      })),
    });
  } catch (err) {
    console.error('[EMAIL-PREF] State read failed:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;
