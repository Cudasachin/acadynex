/**
 * demoFeedbackRequest.js — sales manual §8.2 Email 2 (rate the trial class).
 * Category engagement: it asks for a favour and nudges enrollment, so consent is
 * required before it goes out.
 */

'use strict';

const L = require('./_layout');

module.exports = {
  key: 'demo_feedback_request',
  category: 'engagement',

  subject(data) {
    return data.teacherName
      ? `How was your trial class with ${data.teacherName}?`
      : 'How was your trial class today?';
  },

  render(data, ctx) {
    const name = data.name || 'there';
    const institute = ctx.institute.name || 'our institute';
    const teacher = data.teacherName ? ` with ${data.teacherName}` : '';
    const feedbackUrl = ctx.url(data.feedbackPath || '/dashboard');
    const enrollUrl = ctx.url('/dashboard/courses');
    const team = 'Academic Coordination Team';
    const options = [
      'Full tuition payment (best value)',
      '50/50 installment plan',
      'Monthly split terms',
    ];

    const html = L.shell({
      ctx,
      preheader: 'Tell us how the trial went — it takes 30 seconds.',
      title: `How was your trial class${teacher}, ${name}?`,
      blocks: [
        L.p(`Congratulations on completing your trial session at <strong>${L.esc(institute)}</strong>!`),
        L.p('We would love your feedback so we can place you in the right learning cohort.'),
        L.p('<strong>Take 30 seconds to rate the class</strong>', 'margin-bottom:8px;'),
        L.button(feedbackUrl, 'Submit trial feedback'),
        L.p('Ready to secure your seat? This cohort has limited spots, and you can confirm enrollment and unlock your full class credits from your dashboard.'),
        L.p('<strong>Available payment options</strong>', 'margin-bottom:8px;'),
        L.kv(options.map((label, i) => ({ label: `Option ${i + 1}`, value: label }))),
        L.signOff(ctx, team),
      ],
      cta: { url: enrollUrl, label: 'Complete your enrollment now' },
    });

    const text = L.textShell({
      ctx,
      title: `How was your trial class${teacher}, ${name}?`,
      paragraphs: [
        `Congratulations on completing your trial session at ${institute}!`,
        'We would love your feedback so we can place you in the right learning cohort.',
        'Take 30 seconds to rate the class.',
        `Submit trial feedback: ${feedbackUrl}`,
        'Ready to secure your seat? This cohort has limited spots, and you can confirm enrollment and unlock your full class credits from your dashboard.',
        'AVAILABLE PAYMENT OPTIONS',
        ...options.map((o) => `- ${o}`),
      ],
      rows: [],
      cta: { label: 'Complete your enrollment now', url: enrollUrl },
      signOffTeam: team,
    });

    return { html, text };
  },
};
