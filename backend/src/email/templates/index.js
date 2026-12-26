/**
 * templates/index.js — the lifecycle email registry.
 *
 * Keyed by the string callers pass to notify({ email: { template } }), so a
 * typo fails loudly at queue time instead of silently mailing nothing.
 */

'use strict';

const { buildContext } = require('../instituteContext');

const registry = {
  demo_activation: require('./demoActivation'),
  demo_feedback_request: require('./demoFeedbackRequest'),
  enrollment_confirmation: require('./enrollmentConfirmation'),
  overdue_installment_reminder: require('./overdueInstallmentReminder'),
  device_lock_alert: require('./deviceLockAlert'),
  device_code: require('./deviceCode'),
  fee_receipt_available: require('./feeReceiptAvailable'),
  class_scheduled: require('./classScheduled'),
  test_results_published: require('./testResultsPublished'),
  password_reset: require('./passwordReset'),
  academic_risk_briefing: require('./academicRiskBriefing'),
  direct_message: require('./directMessage'),
};

function getTemplate(key) {
  return registry[key] || null;
}

function templateKeys() {
  return Object.keys(registry);
}

/**
 * Render -> { key, category, subject, html, text }. Synchronous on purpose: the
 * outbox worker resolves the institute block once per send and hands it in as
 * `ctx`, and /api/comms/templates/preview passes `data.institute` directly, so
 * neither path may await a DB read it does not control.
 *
 * Throws for an unknown template — a typo must fail loudly at the call site
 * instead of silently mailing nothing.
 */
function renderEmail(key, data = {}, ctx = null) {
  const tpl = getTemplate(key);
  if (!tpl) throw new Error(`Unknown email template: ${key}`);
  const context = ctx || buildContext({ institute: data.institute, userId: data.userId || null });
  const body = tpl.render(data || {}, context);
  return {
    key: tpl.key,
    category: tpl.category,
    subject: tpl.subject(data || {}, context),
    html: body.html,
    text: body.text,
  };
}

module.exports = { registry, getTemplate, templateKeys, renderEmail };
