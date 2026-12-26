/**
 * classScheduled.js — class scheduled / starting-soon reminder / cancelled, all
 * in one template because they share the same payload. Category academic:
 * opt-in-able, and the in-app notification plus the classroom gate still carry a
 * cancellation, so suppressing this never hides information irrecoverably.
 */

'use strict';

const L = require('./_layout');

const MODES = {
  scheduled: {
    title: 'A new class is scheduled',
    subject: (d) => `Class "${d.title}" is scheduled for ${L.formatWhen(d.scheduledAt)}`,
    preheader: 'Your next live class is on the calendar.',
    cta: 'See my class schedule',
    body: (d) => `A new class <strong>${L.esc(d.title)}</strong> has been scheduled for <strong>${L.esc(L.formatWhen(d.scheduledAt))}</strong>.`,
    bodyText: (d) => `A new class "${d.title}" has been scheduled for ${L.formatWhen(d.scheduledAt)}.`,
  },
  reminder: {
    title: 'Your class starts soon',
    subject: (d) => `Reminder: "${d.title}" starts ${L.formatWhen(d.scheduledAt)}`,
    preheader: 'Join a few minutes early so you do not lose the first part.',
    cta: 'Enter my classroom',
    body: (d) => `This is your reminder for <strong>${L.esc(d.title)}</strong> at <strong>${L.esc(L.formatWhen(d.scheduledAt))}</strong>. Please sign in a few minutes early.`,
    bodyText: (d) => `Reminder: "${d.title}" starts ${L.formatWhen(d.scheduledAt)}. Please sign in a few minutes early.`,
  },
  cancelled: {
    title: 'Class cancelled',
    subject: (d) => `Cancelled: "${d.title}" at ${L.formatWhen(d.scheduledAt)}`,
    preheader: 'The scheduled class will not take place.',
    cta: 'See my class schedule',
    body: (d) => `The class <strong>${L.esc(d.title)}</strong> scheduled for <strong>${L.esc(L.formatWhen(d.scheduledAt))}</strong> has been cancelled.`,
    bodyText: (d) => `The class "${d.title}" scheduled for ${L.formatWhen(d.scheduledAt)} has been cancelled.`,
  },
};

module.exports = {
  key: 'class_scheduled',
  category: 'academic',

  subject(data) {
    const m = MODES[data.mode] || MODES.scheduled;
    return m.subject(data);
  },

  render(data, ctx) {
    const mode = MODES[data.mode] || MODES.scheduled;
    const name = data.name || 'there';
    const classesUrl = ctx.url(data.classesPath || '/dashboard/classes');
    const team = data.mode === 'cancelled' ? 'Academic Coordination Team' : 'Class Schedule';

    const rows = [
      { label: 'Class', value: data.title || '' },
      { label: 'Batch', value: data.batchName || '' },
      { label: 'Scheduled for', value: L.formatWhen(data.scheduledAt) },
      { label: 'Duration', value: data.duration ? `${data.duration} minutes` : '' },
      { label: 'Teacher', value: data.teacherName || '' },
    ];

    const html = L.shell({
      ctx,
      preheader: mode.preheader,
      title: mode.title,
      blocks: [
        L.p(`Hello ${L.esc(name)},`),
        L.p(mode.body(data)),
        L.kv(rows),
        data.mode === 'cancelled'
          ? L.p('No action is needed from you. Class credits are only deducted for sessions that actually ran.')
          : L.p('When the class starts, sign in to your dashboard and click <strong>Enter Classroom</strong>.'),
        L.signOff(ctx, team),
      ],
      cta: { url: classesUrl, label: mode.cta },
    });

    const text = L.textShell({
      ctx,
      title: mode.title,
      paragraphs: [
        `Hello ${name},`,
        mode.bodyText(data),
        'CLASS DETAILS',
        data.mode === 'cancelled'
          ? 'No action is needed from you. Class credits are only deducted for sessions that actually ran.'
          : 'When the class starts, sign in to your dashboard and click "Enter Classroom".',
      ],
      rows,
      cta: { label: mode.cta, url: classesUrl },
      signOffTeam: team,
    });

    return { html, text };
  },
};
