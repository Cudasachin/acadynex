/**
 * Money utilities (INR) — decimal-safe.
 *
 * Rule: do all calculations in integer paise and only convert at the edges.
 * This avoids JS floating point rounding issues for financial amounts.
 */

/**
 * Convert an INR value to integer paise.
 * Accepts number or string (e.g. "2000", "666.67").
 */
function toPaise(value) {
  if (value === null || value === undefined || value === '') return 0;
  
  // Prevent potential integer overflows by rejecting values equal or greater than 90 Million INR
  let valNum = typeof value === 'number' ? value : parseFloat(String(value).replace(/,/g, '').trim());
  if (Number.isFinite(valNum) && Math.abs(valNum) >= 90000000) {
    throw new RangeError('Financial value is too large and exceeds maximum safe limit.');
  }

  // A number goes through the SAME decimal-string path as a string, so the two
  // can never disagree.
  //
  // They used to: the numeric path was Math.round(value * 100), so
  // toPaise(0.145) was 14 paise (0.145 * 100 = 14.499999999999998) while
  // toPaise("0.145") was 15 (half-up on the 3rd decimal). Every caller that
  // passed a parseFloat(...) of a price could therefore book one paisa less
  // than the invoice showed, and the gateway then rejected the payment with
  // "Amount mismatch".
  //
  // toFixed(3) reproduces the decimal the caller meant (0.145 -> "0.145"), and
  // the string path rounds it half-up.
  const s = (typeof value === 'number' && Number.isFinite(value))
    ? value.toFixed(3)
    : String(value).trim();
  if (!s) return 0;
  // Normalize commas in "1,234.56"
  const normalized = s.replace(/,/g, '');
  // Avoid float parsing: split integer/decimal
  const m = normalized.match(/^(-?\d+)(?:\.(\d{0,}))?$/);
  if (!m) return 0;
  const sign = m[1].startsWith('-') ? -1 : 1;
  const intPart = Math.abs(parseInt(m[1], 10));
  const decRaw = (m[2] || '').slice(0, 3); // keep 3 to round to 2
  const decPadded = (decRaw + '000').slice(0, 3);
  const d0 = decPadded.charCodeAt(0) - 48;
  const d1 = decPadded.charCodeAt(1) - 48;
  const d2 = decPadded.charCodeAt(2) - 48;
  let paise = intPart * 100 + d0 * 10 + d1;
  // round half-up using the 3rd decimal digit
  if (d2 >= 5) paise += 1;
  return sign * paise;
}

/**
 * Convert integer paise to a JS number INR with 2 decimals.
 * (Safe as a representation, but keep paise for math.)
 */
function fromPaise(paise) {
  const p = Number(paise) || 0;
  return Math.round(p) / 100;
}

/**
 * Format integer paise to a fixed "0.00" string.
 */
function paiseToFixed(paise) {
  const p = Math.round(Number(paise) || 0);
  const sign = p < 0 ? '-' : '';
  const abs = Math.abs(p);
  const rupees = Math.floor(abs / 100);
  const cents = abs % 100;
  return `${sign}${rupees}.${String(cents).padStart(2, '0')}`;
}

/**
 * Split a total in paise into N installments that sum exactly to total.
 * Remainder is allocated into the early installment(s) ("floor + ceil on remainder")
 * unless `remainderFirst: false` is passed, so e.g. 10,000 / 3 grants >= 10/30 classes on EMI #1.
 */
function splitInstallments(totalPaise, n, { remainderFirst = true } = {}) {
  const total = Math.max(0, Math.round(Number(totalPaise) || 0));
  const count = Math.max(1, parseInt(n, 10) || 1);
  const base = Math.floor(total / count);
  const rem = total - base * count;
  const arr = Array(count).fill(base);
  if (remainderFirst) {
    for (let i = 0; i < rem; i++) arr[i] += 1;
  } else {
    arr[count - 1] += rem;
  }
  return arr;
}

/**
 * Split a total (in paise) into N whole-rupee-preferred EMI amounts (in paise)
 * using integer rupee floor division + +₹1 on the early installments (`ceil`),
 * only carrying sub-rupee paise if totalPaise itself has paise.
 * Example: ₹10,000 across 3 months -> [₹3,334, ₹3,333, ₹3,333] = ₹10,000 exact!
 */
function splitBatchRupeeInstallments(totalPaise, n) {
  const total = Math.max(0, Math.round(Number(totalPaise) || 0));
  const count = Math.max(1, parseInt(n, 10) || 1);
  if (count === 1) return [total];
  if (total % 100 === 0) {
    const totalRupees = total / 100;
    const baseRupees = Math.floor(totalRupees / count);
    const remRupees = totalRupees - baseRupees * count;
    return Array.from({ length: count }, (_, i) => (baseRupees + (i < remRupees ? 1 : 0)) * 100);
  }
  return splitInstallments(total, count, { remainderFirst: true });
}

/**
 * Add `months` in UTC without overflowing shorter months (e.g., Jan 31 + 1m -> Feb 28/29).
 */
function addUtcMonthsClamped(dateInput, months) {
  const src = new Date(dateInput);
  if (Number.isNaN(src.getTime())) throw new RangeError('Invalid date');
  const y = src.getUTCFullYear();
  const m = src.getUTCMonth() + Number(months || 0);
  const d = src.getUTCDate();
  const lastDayOfTarget = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(
    y,
    m,
    Math.min(d, lastDayOfTarget),
    src.getUTCHours(),
    src.getUTCMinutes(),
    src.getUTCSeconds(),
    src.getUTCMilliseconds()
  ));
}

/**
 * Whole calendar months covered by a batch [startDate .. endDate].
 * A 1-month batch (e.g. Apr 1..Apr 30 or Apr 1..May 1 -> <= 35 days) returns 1.
 */
function batchSpanMonths(startDate, endDate) {
  if (!startDate || !endDate) return null;
  const s = new Date(startDate);
  const e = new Date(endDate);
  if (Number.isNaN(s.getTime()) || Number.isNaN(e.getTime()) || e <= s) return 1;
  const diffDays = (e.getTime() - s.getTime()) / (1000 * 60 * 60 * 24);
  if (diffDays <= 35) return 1;
  const yearDiff = e.getUTCFullYear() - s.getUTCFullYear();
  const monthDiff = e.getUTCMonth() - s.getUTCMonth();
  const dayAdj = e.getUTCDate() >= s.getUTCDate() ? 0 : -1;
  return Math.max(1, yearDiff * 12 + monthDiff + dayAdj || Math.round(diffDays / 30));
}

/**
 * Validate and normalize batch pricing & monthly installment config.
 * Rule: if monthlyAmount > 0, price / monthlyAmount MUST be a positive whole integer!
 * Also blocks multi-month EMIs from exceeding an explicit batch end_date duration.
 */
function validateBatchMonthlyPlan({
  price = 0,
  monthlyAmount = 0,
  paymentMonths = 0,
  startDate = null,
  endDate = null,
  isDemoBatch = false,
} = {}) {
  if (isDemoBatch) {
    return { ok: true, price: 0, monthly_amount: 0, payment_months: 0 };
  }
  const pricePaise = toPaise(price || 0);
  const monthlyPaise = toPaise(monthlyAmount || 0);
  let months = parseInt(paymentMonths, 10) || 0;

  if (pricePaise <= 0) {
    if (monthlyPaise > 0 || months >= 2) {
      return { ok: false, error: 'Set a Batch Price greater than ₹0 before enabling monthly installments.' };
    }
    return { ok: true, price: 0, monthly_amount: 0, payment_months: 0 };
  }

  let normalizedMonthly = 0;
  if (monthlyPaise > 0) {
    if (monthlyPaise > pricePaise) {
      return { ok: false, error: 'Monthly payment amount cannot exceed the full batch price.' };
    }
    if (pricePaise % monthlyPaise !== 0) {
      const ratio = (pricePaise / monthlyPaise).toFixed(2);
      return {
        ok: false,
        error: `Batch Price (${fromPaise(pricePaise)}) divided by Monthly Amount (${fromPaise(monthlyPaise)}) = ${ratio}, which must be a whole number (e.g. 10,000 ÷ 5,000 = 2 months).`,
      };
    }
    months = pricePaise / monthlyPaise;
    if (months <= 1) {
      return { ok: true, price: fromPaise(pricePaise), monthly_amount: 0, payment_months: 0 };
    }
    normalizedMonthly = fromPaise(monthlyPaise);
  } else if (months >= 2) {
    normalizedMonthly = fromPaise(splitBatchRupeeInstallments(pricePaise, months)[0]);
  } else {
    months = 0;
    normalizedMonthly = 0;
  }

  if (months >= 2 && startDate && endDate) {
    const span = batchSpanMonths(startDate, endDate);
    if (span !== null && months > span) {
      return {
        ok: false,
        error: `This batch spans ${span} month${span === 1 ? '' : 's'}, so a ${months}-month EMI plan exceeds the batch end date. Reduce monthly EMIs or extend the batch end date.`,
      };
    }
  }

  return {
    ok: true,
    price: fromPaise(pricePaise),
    monthly_amount: normalizedMonthly,
    payment_months: months,
  };
}

/**
 * Class units unlocked for a payment, snapping tiny sub-0.01 underflows up to whole units
 * (e.g., 3334/10000 * 30 = 10.002 -> 10, 3333/10000 * 30 = 9.999 -> 10 if rounded cleanly).
 */
function unlockUnitsForFraction(paidRupees, totalPriceRupees, totalClasses) {
  const paid = Number(paidRupees) || 0;
  const total = Number(totalPriceRupees) || 0;
  const classes = Number(totalClasses) || 0;
  if (!(total > 0) || !(classes > 0) || !(paid > 0)) return 0;
  return Math.min(classes, Math.round((paid / total) * classes * 100) / 100);
}

module.exports = {
  toPaise,
  fromPaise,
  paiseToFixed,
  splitInstallments,
  splitBatchRupeeInstallments,
  addUtcMonthsClamped,
  batchSpanMonths,
  validateBatchMonthlyPlan,
  unlockUnitsForFraction,
};

