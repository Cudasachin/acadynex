/**
 * feature-pack.test.cjs — the arithmetic gate for the seven feature-pack services.
 *
 * NO DATABASE, BY DESIGN AND THEN BY ASSERTION.
 * `src/config/database.js` is replaced in the module cache with a recorder before
 * any feature file is required (same technique as tests/payment-integrity.test.cjs),
 * and the final line of the run fails if that recorder saw even one query. The
 * point: everything tested here is pure logic — fee and GST rounding, who counts
 * as blocked, whether a token is still valid, how many minutes belong to which
 * day — and if any of it silently reached Postgres, the test would be describing
 * the database rather than the rules.
 *
 * WHAT IS PINNED, AND WHY IT MATTERS COMMERCIALLY
 *   - Settlement fee/GST/MDR to the paisa, including a PARTIAL REFUND where the
 *     gateway keeps its fee. This is the number projected in a trial to justify
 *     0 % commission; being one paisa off in the wrong direction loses the deal.
 *   - Recovered-money totals against fixtures, including the enrollment that must
 *     NOT count (a completed batch) — the widget a director quotes back at
 *     renewal.
 *   - CSV quoting for apostrophes, embedded commas, newlines and quotes, plus
 *     formula-injection neutralisation. A dues sheet that shifts a column in
 *     Excel is a broken product on the first export.
 *   - QR token issue -> verify -> reject after expiry -> reject second use, and
 *     the geo radius accept/reject boundary. Attendance integrity is the feature's
 *     whole reason to exist.
 *   - Payroll minutes across an IST midnight, and per-entry paise rounding whose
 *     parts sum to the total.
 *   - Parent digest assembly with a guardian opt-out honoured — the DPDP case.
 *
 * Run: node backend/tests/feature-pack.test.cjs
 */

'use strict';

const path = require('path');

const backendRoot = path.resolve(__dirname, '..');
const dbPath = path.join(backendRoot, 'src', 'config', 'database.js');

// ── the no-database guarantee ────────────────────────────────────────────────
const queryLog = [];
function fakePool() {
  return {
    query: async (sql, params) => {
      queryLog.push({ sql: String(sql).replace(/\s+/g, ' ').trim().slice(0, 120), params });
      return { rows: [], rowCount: 0 };
    },
    connect: async () => fakePool(),
    release: () => {},
    on: () => {},
  };
}
require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: Object.assign(fakePool(), { Pool: undefined }),
};

const csv = require('../src/utils/csv');
const money = require('../src/utils/money');
const settlement = require('../src/services/features/settlementTransparency');
const recovered = require('../src/services/features/recoveredMoney');
const qr = require('../src/services/features/attendanceQr');
const payroll = require('../src/services/features/facultyPayroll');
const digest = require('../src/services/features/parentDigest');
const usageMeter = require('../src/services/features/usageMeter');
const exporter = require('../src/services/features/exportService');
const { buildContext } = require('../src/email/instituteContext');

// ── tiny assertion harness, matching the house style ─────────────────────────
let passed = 0;
let failed = 0;
function check(label, condition, detail = '') {
  if (condition) {
    passed++;
    console.log(`  ✅ ${label}`);
  } else {
    failed++;
    console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`);
  }
}
function eq(label, actual, expected) {
  check(label, actual === expected, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
function scenario(name, fn) {
  console.log(`\n${name}`);
  return fn();
}

const P = money.toPaise; // rupees -> integer paise, the only money entry point here

// A CSV field parser, so the escaping assertions are checked by round-trip and
// not by a hand-written string the test could get wrong in the same way.
function parseCsv(text) {
  const body = text.startsWith('\ufeff') ? text.slice(1) : text;
  const rows = [];
  let field = '';
  let row = [];
  let quoted = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quoted) {
      if (ch === '"') {
        if (body[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"') { quoted = true; continue; }
    if (ch === ',') { row.push(field); field = ''; continue; }
    if (ch === '\r' && body[i + 1] === '\n') { i++; row.push(field); field = ''; rows.push(row); row = []; continue; }
    if (ch === '\n') { row.push(field); field = ''; rows.push(row); row = []; continue; }
    field += ch;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

(async () => {
  // ══ 1. CSV: quoting, escaping and injection ═══════════════════════════════
  scenario('CSV quote-aware serializer', () => {
    eq('plain cell is not quoted', csv.escapeCell('Ravi Kumar'), 'Ravi Kumar');
    eq('apostrophe survives untouched', csv.escapeCell("O'Brien Fee"), "O'Brien Fee");
    eq('embedded comma forces quoting', csv.escapeCell('Kumar, Anil'), '"Kumar, Anil"');
    eq('embedded quote is doubled', csv.escapeCell('He said "pay now"'), '"He said ""pay now"""');
    eq('embedded newline is preserved inside quotes',
      csv.escapeCell('line one\nline two'), '"line one\nline two"');
    eq('CRLF inside a cell stays quoted',
      csv.escapeCell('a\r\nb'), '"a\r\nb"');
    eq('leading space forces quoting', csv.escapeCell(' Ravi'), '" Ravi"');
    eq('empty cell renders empty', csv.escapeCell(''), '');
    eq('null renders empty', csv.escapeCell(null), '');
    eq('boolean renders TRUE', csv.escapeCell(true), 'TRUE');

    // Formula injection: a note typed by staff must not execute in Excel.
    eq('leading = is neutralised', csv.escapeCell('=SUM(A1:A9)'), "'=SUM(A1:A9)");
    eq('leading + is neutralised', csv.escapeCell('+1+1'), "'+1+1");
    eq('leading @ is neutralised', csv.escapeCell('@x'), "'@x");
    eq('negative RUPEE amount is NOT neutralised', csv.escapeCell('-2000.00'), '-2000.00');
    eq('minus followed by a space IS neutralised', csv.escapeCell('-1+cmd|\' /C calc\'!A0'), "'-1+cmd|' /C calc'!A0");

    const doc = csv.toCsv({
      columns: [
        { header: 'Student', key: 'name' },
        { header: 'Note', key: 'note' },
        { header: 'Amount', key: 'amount', type: 'money' },
      ],
      rows: [
        { name: 'Kumar, Anil', note: 'Paid by father\'s UPI', amount: '10000.00' },
        { name: 'She "Boss" Sharma', note: 'two\nlines', amount: '999.99' },
      ],
    });
    check('document starts with a UTF-8 BOM for Excel', doc.startsWith('\ufeff'));
    eq('line endings are CRLF', doc.includes('\r\n'), true);

    const parsed = parseCsv(doc);
    eq('header row has three fields', parsed[0].length, 3);
    eq('row 1 header label', parsed[0][1], 'Note');
    eq('data row one keeps its comma', parsed[1][0], 'Kumar, Anil');
    eq('data row one keeps its apostrophe', parsed[1][1], "Paid by father's UPI");
    eq('data row two keeps its quotes', parsed[2][0], 'She "Boss" Sharma');
    eq('data row two keeps its newline', parsed[2][1], 'two\nlines');
    eq('every data row still has three fields',
      parsed[1].length === 3 && parsed[2].length === 3, true);
    eq('field count never drifted', parsed.length, 3);
  });

  await scenario('CSV streaming and export plumbing', async () => {
    const columns = [{ header: 'A', key: 'a' }, { header: 'B', key: 'b' }];
    const streamed = await csv.collect(csv.csvStream({ columns, rows: [{ a: 'x,y', b: 2 }, { a: 'z', b: 3 }] }));
    eq('stream emits a header line then one line per row', parseCsv(streamed).length, 3);
    eq('streamed quote-aware cell', parseCsv(streamed)[1][0], 'x,y');

    eq('content disposition names the file',
      exporter.contentDisposition('dues_receivables', 'csv').includes('dues-receivables'), true);
    eq('xlsx content type is the OOXML one',
      exporter.contentTypeFor('xlsx'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    eq('six datasets are offered', exporter.listKinds().length, 6);
    eq('unknown kind is refused', exporter.getDataset('salaries'), null);

    const html = exporter.renderPrintDocument({
      kind: 'dues_receivables',
      rows: [{
        student_name: '<script>alert(1)</script>', roll_number: 'R-1', batch_name: 'X', phone: '9', installment_number: 1,
        due_date: '2026-10-01', amount: '1000.00', grace_period_days: 5, days_overdue: 3, status: 'overdue',
        access_status: 'locked', total_course_price: '10000.00', paid_amount: '0.00', pending_amount: '1000.00',
      }],
      meta: { period: 'October' },
      institute: { name: 'Vidyamandir', gstin: '29AAACE1234F1Z5' },
    });
    check('printable HTML escapes markup', html.includes('&lt;script&gt;') && !html.includes('<script>alert'));
    check('printable HTML carries print CSS', html.includes('@media print') && html.includes('window.print()'));
    check('printable HTML renders rupees from paise', html.includes('₹1000.00'), html.slice(0, 0));
    check('printable HTML shows the totals footer', html.includes('₹1000.00') && html.includes('Total across 1 row'));
  });

  // ══ 2. Settlement transparency: fee, GST, MDR, partial refund ══════════════
  scenario('Settlement arithmetic on a ₹5,000 capture at 2 % + 18 % GST on the fee', () => {
    const line = settlement.computeLine({ grossPaise: P('5000.00'), rateCard: settlement.DEFAULTS });
    eq('gross is 500000 paise', line.gross_paise, 500000);
    eq('fee is ₹100.00', line.fee_paise, 10000);
    eq('GST is charged on the FEE (₹18.00)', line.fee_gst_paise, 1800);
    eq('total deduction is ₹118.00', line.total_deduction_paise, 11800);
    eq('net settled is ₹4,882.00', line.net_settled_paise, 488200);
    eq('effective MDR is 236 basis points', line.effective_mdr_bps_on_captured, 236);
    eq('effective MDR prints as 2.36 %', line.effective_mdr_percent_on_captured, 2.36);
    eq('fee is attributed to the rate card', line.source, 'rate_card');
    check('the fee formula is stated in words', line.formula.fee.includes('₹5000.00') && line.formula.fee.includes('₹100.00'));
    check('the net formula is stated in words', line.formula.net.includes('₹4882.00'));
  });

  await scenario('Gateway-reported fee is used as-is, never recomputed', async () => {
    const line = settlement.computeLine({
      grossPaise: P('1000.00'), feePaise: 1450, rateCard: settlement.DEFAULTS,
    });
    eq('fee comes from the gateway row', line.fee_paise, 1450);
    eq('GST derived on that fee: round(1450 x 0.18) = 261', line.fee_gst_paise, 261);
    eq('source is gateway_reported', line.source, 'gateway_reported');
    eq('net = 100000 - 1450 - 261', line.net_settled_paise, 100000 - 1711);
  });

  await scenario('Half-up rounding at each step, on an awkward amount', () => {
    // ₹333.33 = 33333 paise; 2 % = 666.66 -> 667; 18 % of 667 = 120.06 -> 120.
    const line = settlement.computeLine({ grossPaise: 33333, rateCard: settlement.DEFAULTS });
    eq('fee rounds half-up to 667 paise', line.fee_paise, 667);
    eq('GST rounds half-up to 120 paise', line.fee_gst_paise, 120);
    eq('net is exact', line.net_settled_paise, 33333 - 667 - 120);
    eq('MDR on 33333 paise is 236 bp', line.effective_mdr_bps_on_captured, 236);
  });

  await scenario('PARTIAL REFUND: the gateway keeps its fee', () => {
    const line = settlement.computeLine({
      grossPaise: P('5000.00'),
      refundPaise: P('2000.00'),
      rateCard: settlement.DEFAULTS,
    });
    eq('fee is still charged on the full capture', line.fee_paise, 10000);
    eq('no fee was reversed', line.fee_reversed_paise, 0);
    eq('retained money is ₹3,000.00', line.retained_paise, 300000);
    eq('net settled is 500000 - 11800 - 200000', line.net_settled_paise, 288200);
    eq('MDR on captured money is unchanged at 236 bp', line.effective_mdr_bps_on_captured, 236);
    eq('MDR on RETAINED money rises to 393 bp', line.effective_mdr_bps_on_retained, 393);
    check('the refund line says the fee was kept', /NOT reversed/.test(line.formula.refund || ''), line.formula.refund);

    // And the opposite configuration: a gateway that DOES refund the fee.
    const reversed = settlement.computeLine({
      grossPaise: P('5000.00'),
      refundPaise: P('2000.00'),
      feeRefundedOnRefund: true,
      rateCard: { ...settlement.DEFAULTS, fee_refunded_on_refund: true },
    });
    // 40 % of the capture came back, so 40 % of ₹100.00 = ₹40.00, and its GST.
    eq('fee reversal is pro-rata (₹40.00)', reversed.fee_paise, 6000);
    eq('GST reversal is pro-rata (₹7.20)', reversed.fee_gst_paise, 1080);
    eq('net after reversal', reversed.net_settled_paise, 500000 - 6000 - 1080 - 200000);
  });

  await scenario('The 5 % commission aggregator comparison', () => {
    const agg = settlement.aggregatorComparison(P('5000.00'), { rateCard: settlement.DEFAULTS });
    eq('commission base is gross collected', agg.base_paise, 500000);
    eq('5 % commission is ₹250.00', agg.commission_paise, 25000);
    eq('18 % GST on the commission is ₹45.00', agg.commission_gst_paise, 4500);
    eq('aggregator total is ₹295.00', agg.total_paise, 29500);
    eq('scaled to ₹1,00,000 collected: ₹5,900.00', agg.per_100000_paise, 590000);

    const report = settlement.buildTransparency({
      lines: [{ grossPaise: P('5000.00') }],
      rateCard: settlement.DEFAULTS,
      tenantId: 7,
    });
    eq('our cost is the gateway fee + GST', report.comparison.your_actual_cost_paise, 11800);
    eq('savings are ₹295.00 - ₹118.00 = ₹177.00', report.comparison.savings_paise, 17700);
    eq('platform commission is published as 0', report.rate_card.platform_commission_percent, 0);
    check('the headline names the money kept', report.comparison.headline.includes('₹177.00'), report.comparison.headline);
    check('the comparison line states the rate', report.comparison.line.includes('5 %'));
    eq('the screen flags the computed line so it is not passed off as gateway data',
      report.totals.rate_card_lines, 1);

    // Aggregate across two transactions: the parts must sum to the total exactly.
    const two = settlement.aggregateLines([
      settlement.computeLine({ grossPaise: 33333, rateCard: settlement.DEFAULTS }),
      settlement.computeLine({ grossPaise: P('5000.00'), rateCard: settlement.DEFAULTS }),
    ]);
    eq('gross sums exactly', two.gross_paise, 33333 + 500000);
    eq('fees sum exactly', two.fee_paise, 667 + 10000);
    eq('GST sums exactly', two.fee_gst_paise, 120 + 1800);
    eq('net equals gross minus deductions minus refunds',
      two.net_settled_paise, two.gross_paise - two.total_deduction_paise - two.refund_paise);
    eq('transactions counted', two.transactions, 2);
  });

  // ══ 3. Recovered money ════════════════════════════════════════════════════
  scenario('Recovered money against fixtures', () => {
    const fixtures = [
      {
        student_id: 501, student_name: 'Anil Kumar', batch_id: 7, batch_name: '10th Science',
        access_status: 'locked', enrollment_status: 'active',
        batch_price_paise: P('12000.00'), outstanding_paise: P('5000.00'), overdue_count: 2,
        locked_on: '2026-09-30',
      },
      {
        student_id: 502, student_name: 'Priya N', batch_id: 8, batch_name: '12th Physics',
        access_status: 'locked', enrollment_status: 'active',
        batch_price_paise: P('9000.00'), outstanding_paise: P('2500.00'), overdue_count: 1,
        locked_on: '2026-10-02',
      },
      {
        // Was locked, paid, and unlocked inside the window: recovered money.
        student_id: 503, student_name: 'Ravi S', batch_id: 7, batch_name: '10th Science',
        access_status: 'active', enrollment_status: 'active',
        batch_price_paise: P('12000.00'), outstanding_paise: 0, overdue_count: 0,
        recovered_paise: P('4000.00'), recovered_count: 2,
      },
      {
        // Completed enrollment: NOT blocked, even though access says locked.
        student_id: 504, student_name: 'Dropped Out', batch_id: 9, batch_name: 'Crash Course',
        access_status: 'locked', enrollment_status: 'completed',
        batch_price_paise: P('6000.00'), outstanding_paise: P('6000.00'), overdue_count: 3,
      },
      {
        // On-time payer: deliberately NOT counted as recovered.
        student_id: 505, student_name: 'Early Bird', batch_id: 8, batch_name: '12th Physics',
        access_status: 'active', enrollment_status: 'active',
        batch_price_paise: P('9000.00'), outstanding_paise: 0, recovered_paise: 0, recovered_count: 0,
      },
    ];
    const report = recovered.computeRecoveredMoney(fixtures, { now: '2026-10-09' });

    eq('two students are currently blocked', report.blocked_now.count, 2);
    eq('blocked dues are ₹7,500.00', report.blocked_now.outstanding_paise, P('7500.00'));
    eq('blocked value at batch price is ₹21,000.00', report.blocked_now.value_at_batch_price_paise, P('21000.00'));
    eq('the completed enrollment was excluded',
      report.blocked_now.students.some((s) => s.student_id === 504), false);
    eq('blocked list is ordered by money at stake', report.blocked_now.students[0].student_id, 501);
    eq('average blocked dues', report.blocked_now.average_outstanding_paise, P('3750.00'));

    eq('one student recovered', report.recovered.count, 1);
    eq('recovered money is ₹4,000.00', report.recovered.recovered_paise, P('4000.00'));
    eq('instalments cleared late', report.recovered.instalments_cleared, 2);
    eq('the recovery is marked as access restored', report.recovered.students[0].access_restored, true);

    eq('headline is the money actually brought back', report.headline_paise, P('4000.00'));
    eq('headline display is ₹4,000.00', report.headline_display, '₹4000.00');
    eq('at-stake is what is still blocked', report.at_stake_paise, P('7500.00'));
    eq('total outstanding across the ledger', report.total_outstanding_paise, P('13500.00'));
    // 4000 recovered / (4000 + 7500 outstanding at stake) = 34.78 %
    eq('recovery ratio', report.recovery_ratio_percent, 34.78);
    check('copy spells the blocked number for the UI', report.copy.blocked.includes('₹7500.00'));
    check('combined line carries both numbers', report.copy.combined.includes('₹4000.00') && report.copy.combined.includes('₹7500.00'));

    const list = recovered.callList(report, { limit: 1 });
    eq('call list respects the limit', list.length, 1);
    eq('call list puts the biggest dues first', list[0].name, 'Anil Kumar');
  });

  await scenario('The lock boundary matches the grace-period cron', () => {
    eq('due 1 Oct + 5 grace days locks on 7 Oct', recovered.lockDateFor('2026-10-01', 5), '2026-10-07');
    eq('zero grace locks the day after the due date', recovered.lockDateFor('2026-10-01', 0), '2026-10-02');
    eq('payment on day 5 of grace is on time',
      recovered.isLateSettlement({ dueDate: '2026-10-01', gracePeriodDays: 5, paidAt: '2026-10-06T10:00:00Z' }), false);
    eq('payment on the lock date is a recovery',
      recovered.isLateSettlement({ dueDate: '2026-10-01', gracePeriodDays: 5, paidAt: '2026-10-07T02:00:00Z' }), true);
    eq('days between two dates', recovered.daysBetween('2026-10-02', '2026-10-09'), 7);
    eq('empty date is not a day count', recovered.daysBetween(null, '2026-10-09'), 0);
  });

  // ══ 4. Attendance QR: issue, verify, expiry, replay, geo ═══════════════════
  scenario('QR token issue and verify', () => {
    const token = qr.generateToken();
    eq('token length is 20 characters', token.length, 20);
    check('token is alphanumeric', /^[0-9A-Za-z]{20}$/.test(token));
    check('two tokens differ', qr.generateToken() !== token);
    eq('hash is stable sha256 hex', qr.hashToken('abc'), qr.hashToken('abc'));
    eq('hash is 64 hex characters', qr.hashToken('abc').length, 64);
    check('hash does not contain the token', !qr.hashToken(token).includes(token));
    eq('prefix is the first 8 characters', qr.tokenPrefix(token), token.slice(0, 8));
    eq('a 12-character token is malformed', qr.tokenLooksValid('short1234567'), false);
    eq('a token with punctuation is malformed', qr.tokenLooksValid('abc-def_ghi-jkl-mno-pqrs'), false);
    eq('TTL is clamped into 15..900 from below', qr.clampTtl(1), 15);
    eq('TTL is clamped into 15..900 from above', qr.clampTtl(999999), 900);
    eq('default TTL is honoured when absent', qr.clampTtl(undefined), qr.DEFAULT_TTL_SECONDS);
    check('scan URL carries the token', qr.scanUrlFor('TOK-EN_ABC').includes('token='), qr.scanUrlFor('TOK'));
  });

  await scenario('QR verify: accept, reject-after-expiry, reject-second-use', async () => {
    const token = qr.generateToken();
    const base = {
      tenant_id: 1, batch_id: 7, class_id: 41, id: 5,
      token_hash: qr.hashToken(token),
      expires_at: new Date(Date.now() + 120000),
      status: 'open', radius_meters: 0, max_scans: 0, scan_count: 0,
    };
    const student = { id: 501, tenant_id: 1, batch_ids: [7], is_demo: false };

    const first = qr.evaluateScan(base, { token, student });
    eq('valid token is accepted', first.ok, true);
    eq('accept code', first.code, 'ACCEPTED');

    // SECOND USE: the same student, same session, same token.
    const replay = qr.evaluateScan(base, { token, student, already_scanned: true });
    eq('second use by the same student is rejected', replay.ok, false);
    eq('replay code', replay.code, 'ALREADY_MARKED');

    // EXPIRY.
    const expired = { ...base, expires_at: new Date(Date.now() - 1000) };
    const late = qr.evaluateScan(expired, { token, student });
    eq('an expired token is rejected', late.ok, false);
    eq('expiry code', late.code, 'TOKEN_EXPIRED');
    eq('a token exactly at its expiry is rejected (no boundary generosity)',
      qr.evaluateScan({ ...base, expires_at: new Date(Date.now()) }, { token, student }).ok, false);

    // STALE / ROTATED.
    const stale = qr.evaluateScan(base, { token: qr.generateToken(), student });
    eq('a token that is not the session current one is rejected', stale.ok, false);
    eq('stale code', stale.code, 'TOKEN_STALE');

    // CLOSED, FOREIGN TENANT, NOT ENROLLED, DEMO, MALFORMED, MISSING SESSION.
    eq('closed session is rejected',
      qr.evaluateScan({ ...base, status: 'closed' }, { token, student }).code, 'SESSION_CLOSED');
    eq('a foreign tenant cannot tell a missing session from a foreign one',
      qr.evaluateScan({ ...base, tenant_id: 2 }, { token, student }).code, 'SESSION_NOT_FOUND');
    eq('a student outside the batch is rejected',
      qr.evaluateScan(base, { token, student: { ...student, batch_ids: [9] } }).code, 'NOT_ENROLLED');
    eq('a demo account cannot be marked present',
      qr.evaluateScan(base, { token, student: { ...student, is_demo: true } }).code, 'DEMO_NOT_MARKABLE');
    eq('a malformed token never reaches the session lookup',
      qr.evaluateScan(base, { token: '!!', student }).code, 'TOKEN_MALFORMED');
    eq('a missing session is a 404-shaped not-found',
      qr.evaluateScan(null, { token, student }).code, 'SESSION_NOT_FOUND');
    eq('scan limit is enforced',
      qr.evaluateScan({ ...base, max_scans: 2, scan_count: 2 }, { token, student }).code, 'SESSION_FULL');

    // The QR itself renders with the installed qrcode package.
    const rendered = await qr.renderQr(qr.scanUrlFor(token), { width: 256 });
    check('data URL is a PNG', rendered.dataUrl.startsWith('data:image/png;base64,'));
    check('PNG buffer carries the PNG signature',
      rendered.pngBuffer[0] === 0x89 && rendered.pngBuffer.toString('ascii', 1, 4) === 'PNG');
    check('PNG is a real buffer of nonzero size', Buffer.isBuffer(rendered.pngBuffer) && rendered.pngBuffer.length > 100);
  });

  await scenario('QR geo radius accept/reject', () => {
    const token = qr.generateToken();
    const room = { latitude: 12.9716, longitude: 77.5946 }; // a Bengaluru classroom
    const session = {
      tenant_id: 1, batch_id: 7, class_id: 41, id: 6,
      token_hash: qr.hashToken(token),
      expires_at: new Date(Date.now() + 120000),
      status: 'open', radius_meters: 100, max_scans: 0, scan_count: 0, ...room,
    };
    const student = { id: 501, tenant_id: 1, batch_ids: [7] };

    eq('same point is 0 m', qr.haversineMeters(12.9716, 77.5946, 12.9716, 77.5946), 0);
    // ~0.0004 deg of latitude is about 44 m: inside a 100 m radius.
    const near = qr.evaluateScan(session, { token, student, location: { latitude: 12.9720, longitude: 77.5946 } });
    eq('a student 44 m away is accepted', near.ok, true);
    eq('acceptance ran the geo check', near.geo_checked, true);
    check('distance is reported in whole metres', Number.isInteger(near.distance_m) && near.distance_m < 100, String(near.distance_m));

    // ~1.1 km away: outside.
    const far = qr.evaluateScan(session, { token, student, location: { latitude: 12.9816, longitude: 77.5946 } });
    eq('a student 1.1 km away is rejected', far.ok, false);
    eq('rejection code', far.code, 'OUT_OF_RANGE');
    check('the rejection quotes the distance', /1[01]\d\d m/.test(far.message), far.message);

    // Delhi -> Mumbai sanity check on the haversine itself (~1,150 km).
    const delhiMumbai = qr.haversineMeters(28.6139, 77.209, 18.9322, 72.8347);
    check('haversine is sane across two cities (1100-1200 km)',
      delhiMumbai > 1100000 && delhiMumbai < 1200000, String(delhiMumbai));

    // Withheld location: marked, but the gap is recorded rather than hidden.
    const withheld = qr.evaluateScan(session, { token, student, location: null });
    eq('a student who will not share a location is still marked', withheld.ok, true);
    eq('withheld reason code', withheld.code, 'ACCEPTED_LOCATION_WITHHELD');
    eq('geo check was skipped and said so', withheld.geo_checked, false);

    // Batch has no coordinates: same degradation, different reason.
    const noRoom = qr.evaluateScan({ ...session, latitude: null, longitude: null }, { token, student, location: { latitude: 1, longitude: 1 } });
    eq('a batch with no saved room still marks attendance', noRoom.ok, true);
    eq('missing room coordinates are reported', noRoom.code, 'ACCEPTED_NO_ROOM_LOCATION');

    // radius 0 means no check at all.
    const open = qr.evaluateScan({ ...session, radius_meters: 0 }, { token, student });
    eq('radius 0 skips the geo rule entirely', open.ok && open.geo_checked === false, true);
  });

  // ══ 5. Faculty payroll: midnight split and per-entry rounding ══════════════
  scenario('Payroll minutes across an IST midnight', () => {
    // 23:10 -> 00:40 IST on the 14th/15th of October.
    const entry = {
      joined_at: '2026-10-14T17:40:00Z', // 23:10 IST
      left_at: '2026-10-14T18:10:00Z',   // 23:40 IST — 30 min before midnight
      // and a second slice after midnight, modelled as one 90-minute class:
    };
    void entry;
    const longClass = {
      joined_at: '2026-10-14T17:40:00Z', // 23:10 IST on 14 Oct
      left_at: '2026-10-14T19:10:00Z',   // 00:40 IST on 15 Oct
    };
    eq('total minutes are 90', payroll.minutesBetween(longClass.joined_at, longClass.left_at), 90);
    const buckets = payroll.splitEntryByDay(longClass);
    eq('the class splits into two calendar days', buckets.length, 2);
    eq('first day is 14 Oct in IST', buckets[0].date, '2026-10-14');
    eq('first slice is 50 minutes (23:10 to 00:00)', buckets[0].minutes, 50);
    eq('second day is 15 Oct', buckets[1].date, '2026-10-15');
    eq('second slice is 40 minutes (00:00 to 00:40)', buckets[1].minutes, 40);
    eq('the slices sum back to the entry exactly', buckets[0].minutes + buckets[1].minutes, 90);

    // A class that ends exactly at IST midnight must not spill into the next day.
    const boundary = payroll.splitEntryByDay({ joined_at: '2026-10-14T17:00:00Z', left_at: '2026-10-14T18:30:00Z' });
    eq('a class ending at IST midnight stays on one day', boundary.length, 1);
    eq('and keeps its 90 minutes', boundary[0].minutes, 90);

    // Cap: a teacher who never left is paid for the scheduled duration only.
    const forgot = payroll.minutesBetween('2026-10-01T05:00:00Z', null, { capMinutes: 60, now: Date.parse('2026-10-01T23:00:00Z') });
    eq('an open-ended session is capped at the class duration', forgot, 60);
    eq('negative span cannot create minutes', payroll.minutesBetween('2026-10-02T05:00:00Z', '2026-10-01T05:00:00Z'), 0);
    eq('hours from 90 minutes is 1.50', payroll.hoursFromMinutes(90), 1.5);
    eq('hours from 1 minute is 0.02', payroll.hoursFromMinutes(1), 0.02);
    eq('hours from 0 minutes is 0', payroll.hoursFromMinutes(0), 0);
  });

  await scenario('Payroll pricing: per-hour, per-class and exclusions', async () => {
    const rates = {
      900: [{ teacher_id: 900, rate_kind: 'per_hour', amount_paise: 600000, effective_from: '2026-01-01', effective_to: null }],
      901: [{ teacher_id: 901, rate_kind: 'per_class', amount_paise: 150000, effective_from: '2026-01-01', effective_to: null }],
    };
    const entries = [
      { teacher_id: 900, teacher_name: 'Ms Iyer', class_id: 41, joined_at: '2026-10-14T17:40:00Z', left_at: '2026-10-14T19:10:00Z', duration: 90, batch_name: '10A' },
      { teacher_id: 900, teacher_name: 'Ms Iyer', class_id: 42, joined_at: '2026-10-15T05:00:00Z', left_at: '2026-10-15T06:00:00Z', duration: 60, batch_name: '10B' },
      { teacher_id: 900, teacher_name: 'Ms Iyer', class_id: 43, joined_at: '2026-10-16T05:00:00Z', left_at: '2026-10-16T05:07:00Z', duration: 60, batch_name: '10C', payable: false, exclusion_reason: 'BELOW_BATCH_MINIMUM_30MIN' },
      { teacher_id: 901, teacher_name: 'Mr Rao', class_id: 44, joined_at: '2026-10-14T04:00:00Z', left_at: '2026-10-14T05:30:00Z', duration: 90, batch_name: '12A' },
    ];
    const report = payroll.computePayroll(entries, rates, { from: '2026-10-01', to: '2026-10-31' });

    const iyer = report.teachers.find((t) => t.teacher_id === 900);
    eq('per-hour teacher taught three classes', iyer.classes_total, 3);
    eq('one class was excluded for being below the batch minimum', iyer.classes_payable, 2);
    eq('excluded count is reported, not hidden', iyer.classes_excluded, 1);
    // 90 min at ₹6,000/h = ₹9,000.00 ; 60 min = ₹6,000.00 ; total ₹15,000.00
    eq('payable is ₹15,000.00 in paise', iyer.payable_paise, 1500000);
    eq('payable hours are 2.50', iyer.hours_payable, 2.5);
    eq('total minutes include the excluded class', iyer.minutes_total, 90 + 60 + 7);
    eq('payable minutes exclude it', iyer.minutes_payable, 150);
    eq('per-entry formulas are stated', iyer.entries[0].formula, '90 min × ₹6000.00/h ÷ 60 = ₹9000.00');
    const dayMap = new Map(iyer.days.map((d) => [d.date, d.minutes]));
    eq('midnight-crossing class put 50 minutes on the 14th', dayMap.get('2026-10-14'), 50);
    eq('and 40 minutes on the 15th', dayMap.get('2026-10-15'), 40 + 60);

    // The parts must add to the total: this is what makes a payslip defensible.
    const sum = iyer.entries.reduce((s, e) => s + e.payable_paise, 0);
    eq('entry payables sum exactly to the period payable', sum, iyer.payable_paise);

    const rao = report.teachers.find((t) => t.teacher_id === 901);
    eq('per-class teacher is paid once per class', rao.payable_paise, 150000);
    eq('per-class basis is recorded on the entry', rao.entries[0].rate_basis, 'per_class');

    eq('institute total is the sum of both teachers', report.totals.payable_paise, 1500000 + 150000);
    eq('institute payable hours', report.totals.hours_payable, 4);
    eq('no money is moved by a payroll run', report.money_moved, false);

    // Effective dating: a rate change must not re-price history.
    const history = [
      { teacher_id: 900, rate_kind: 'per_hour', amount_paise: 400000, effective_from: '2026-01-01', effective_to: '2026-09-30' },
      { teacher_id: 900, rate_kind: 'per_hour', amount_paise: 600000, effective_from: '2026-10-01', effective_to: null },
    ];
    eq('October prices at the new rate', payroll.rateForDate(history, '2026-10-14').amount_paise, 600000);
    eq('September prices at the old rate', payroll.rateForDate(history, '2026-09-14').amount_paise, 400000);
    eq('a date with no covering rate has no rate', payroll.rateForDate(history, '2025-12-31'), null);
    eq('voucher numbers are deterministic',
      payroll.voucherNumber({ tenantId: 1, teacherId: 900, periodStart: '2026-10-01', periodEnd: '2026-10-31' }),
      'PAY-1-900-2026100120261031-001');
  });

  // ══ 6. Parent digest: payload assembly and the opt-out ═════════════════════
  scenario('Parent digest payload and consent', () => {
    const window = digest.weekWindow(new Date('2026-10-09T04:00:00Z'));
    eq('the week is Monday-anchored', window.week_start, '2026-10-05');
    eq('and seven days long', window.week_end, '2026-10-12');
    check('the label is human-readable', window.label === '2026-10-05 to 2026-10-11', window.label);

    const payload = digest.assembleDigest({
      student: { id: 501, name: "Anil Kumar", roll_number: 'R-14', batch_id: 7, batch_name: '10th Science', tenant_id: 1 },
      attendance: { held: 6, present: 5 },
      fee: {
        access_status: 'locked', outstanding_amount: '1500.00', paid_amount: '8500.00',
        total_course_price: '10000.00', overdue_count: 1, next_due_date: '2026-10-20', next_due_amount: '1500.00',
      },
      upcoming: [{ id: 88, title: 'Trigonometry', scheduled_at: '2026-10-12T11:00:00Z', duration: 60 }],
      lastTest: { assessment_id: 3, title: 'Unit Test 2', subject: 'Maths', score: '48', max_score: '60', percentage: '80.00', rank: 4, outcome: 'pass', starts_at: '2026-10-06T10:00:00Z' },
      announcements: [{ id: 9, title: 'Diwali break', content: 'Classes reopen on 3 November', created_at: new Date('2026-10-07T09:00:00Z') }],
      week_start: window.week_start, week_end: window.week_end, week_label: window.label,
    });

    eq('attendance is 5 of 6', payload.attendance.present, 5);
    eq('attendance percentage is 83.33', payload.attendance.percent, 83.33);
    eq('a single absent class is counted', payload.attendance.absent, 1);
    eq('fee outstanding is in paise', payload.fee.outstanding_paise, 150000);
    eq('fee outstanding displays ₹1,500.00', payload.fee.outstanding_inr, '₹1500.00');
    eq('a locked student is flagged as locked', payload.fee.access_locked, true);
    eq('next due is labelled with its amount', payload.fee.next_due_label, '2026-10-20 (₹1500.00)');
    eq('the last test carried its rank', payload.lastTest.rank, 4);
    eq('one upcoming class', payload.upcoming.length, 1);
    eq('the notice is truncated for the email', payload.announcements[0].content.length <= 400, true);
    eq('the email payload carries the user id for the unsubscribe token', payload.emailData.userId, 501);
    eq('the tenant travels with the message', payload.emailData.tenantId, 1);
    check('WhatsApp text is a short plain summary', payload.whatsapp_text.includes('83.33') && payload.whatsapp_text.includes('₹1500.00'));

    // THE OPT-OUT. `academic` is blockable, so a false row must silence the mail.
    const optedOut = digest.resolveChannels({ emailPrefMap: { academic: false }, wantEmail: true });
    eq('a guardian who opted out gets no digest', optedOut.email, false);
    eq('the reason is recorded for the audit trail', optedOut.reasons.email, 'preference_disabled');
    const optedIn = digest.resolveChannels({ emailPrefMap: { academic: true }, wantEmail: true });
    eq('an explicit opt-in sends', optedIn.email, true);
    const noRow = digest.resolveChannels({ emailPrefMap: {}, wantEmail: true });
    eq('no preference row falls back to the category default (on)', noRow.email, true);
    const feeOnly = digest.resolveChannels({ emailPrefMap: { fee: false }, wantEmail: true });
    eq('a fee-category opt-out does not silence an academic digest', feeOnly.email, true);
    const waOut = digest.resolveChannels({
      emailPrefMap: { academic: true }, whatsappPrefMap: { academic: false }, wantEmail: true, wantWhatsapp: true,
    });
    eq('the WhatsApp channel has its own consent row', waOut.email, true);
    eq('and it can be off while email is on', waOut.whatsapp, false);
    eq('an unrequested channel is not_requested, not a suppression',
      digest.resolveChannels({ wantEmail: false }).whatsapp, false);

    // The digest template renders without a database and carries the numbers.
    digest.ensureDigestTemplate();
    const ctx = buildContext({ institute: { name: 'Vidyamandir', city: 'Pune' }, userId: 501 });
    const rendered = digest.digestTemplate.render(payload.emailData, ctx);
    check('rendered HTML includes the student name', rendered.html.includes('Anil Kumar'));
    check('rendered HTML includes the outstanding amount', rendered.html.includes('₹1500.00'));
    check('rendered HTML warns about the locked access', /on hold/i.test(rendered.html));
    check('the text alternative is non-empty', rendered.text.length > 60);
    eq('the category is academic, so the existing switch governs it', digest.digestTemplate.category, 'academic');
  });

  // ══ 7. Usage meter: no number, no claim ═══════════════════════════════════
  scenario('Published usage meter', () => {
    const meter = usageMeter.buildMeter({
      tenantId: 1,
      limits: {
        plan: 'institute', status: 'active', max_students: 500, max_branches: 3,
        max_concurrent_rooms: 3, max_students_per_room: 150, storage_gb: 500,
        replay_retention_days: 30, quota_enforced: true, quota_grace_until: null,
      },
      usage: { day: '2026-10-09', emails_sent: 120, whatsapp_sent: 8, ai_requests: 40, room_hours: 4, room_minutes: 210, peak_concurrent_rooms: 3 },
      gauges: { storage_bytes: 148 * 1024 ** 3, seats: 412, branches: 2, live_rooms: 3, peak_live_room: 120, largest_roster: 150, retention_oldest_days: 22, expiring_7_days: 4 },
      ai: { month_cost_paise: 125000, month_requests: 900, monthly_limit_paise: 500000, per_student_daily_requests: 20, per_staff_daily_requests: 200 },
      caps: { emails_sent: 2000, whatsapp_sent: 500, ai_requests: 2000 },
    });

    eq('the plan name is attached to the meter', meter.plan, 'institute');
    eq('storage used is 148 GB', meter.hard_numbers.storage.used, 148);
    eq('storage cap is 500 GB', meter.hard_numbers.storage.cap, 500);
    eq('storage display is a hard pair of numbers',
      meter.hard_numbers.storage.display, '148 of 500 GB (institute plan)');
    eq('seats are 412 of 500', meter.hard_numbers.students.display, '412 of 500 seats (institute plan)');
    eq('rooms at the ceiling read as near_cap', meter.hard_numbers.concurrent_rooms.state, 'near_cap');
    eq('students per room uses the larger of live and roster', meter.hard_numbers.students_per_room.used, 150);
    eq('retention is 22 of 30 days', meter.hard_numbers.recording_retention.display, '22 of 30 days retained (institute plan)');
    eq('AI spend is ₹1,250.00 against a ₹5,000.00 ceiling',
      meter.hard_numbers.ai_budget.display, '1250 of 5000 ₹ spend cap (institute plan)');
    eq('emails today are metered against a published cap', meter.hard_numbers.emails_today.cap, 2000);
    eq('a cap-free line still publishes a physical ceiling',
      meter.hard_numbers.room_minutes_today.cap, 4320);
    eq('platform commission is zero and says so', meter.platform_commission.percent, 0);
    check('the commission line contains no percentage of revenue', meter.platform_commission.line.includes('0.00 %'));

    // THE RULE: the word must never appear without a number attached.
    eq('no line is un-linted', meter.lint_offences.length, 0);
    eq('the meter is publishable', meter.published, true);
    const json = JSON.stringify(meter);
    check('the word "unlimited" appears nowhere', !/unlimited/i.test(json));
    check('nor "uncapped"', !/uncapped/i.test(json));
    check('nor "no cap"', !/no cap/i.test(json));

    const offending = usageMeter.lintPublished([{ key: 'x', label: 'Storage', display: 'Unlimited storage included' }]);
    eq('the lint does catch a violation when one is written', offending.length, 1);
    const degraded = usageMeter.buildMeter({
      tenantId: 2,
      limits: { plan: 'pilot', max_students: 250, max_branches: 1, max_concurrent_rooms: 1, max_students_per_room: 60, storage_gb: 250, replay_retention_days: 14, quota_enforced: false, quota_grace_until: '2027-01-01' },
      usage: {}, gauges: {}, ai: {}, caps: {},
    });
    eq('enforcement is off during a grace window', degraded.enforcement_active, false);
    eq('the pilot plan is named', degraded.plan_label, 'Pilot');
    eq('a zero-usage meter is still publishable', degraded.published, true);
    eq('bytes to GB truncates rather than rounds up', usageMeter.bytesToGb(500 * 1024 ** 3 - 1), 499.9);
  });

  // ══ done ═════════════════════════════════════════════════════════════════
  console.log('');
  check('THE RUN TOUCHED NO DATABASE', queryLog.length === 0, `${queryLog.length} query attempt(s): ${JSON.stringify(queryLog.slice(0, 3))}`);

  console.log(`\n${failed ? '❌' : '✅'} ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error('Test harness crashed:', err);
  process.exit(1);
});
