/**
 * creditAccess.js — the one rule for credit-backed classroom access.
 *
 * Two independent facts live on `batch_students`:
 *   status         'active' | 'deactivated' | ...  (ADMIN hold)
 *   access_status  'active' | 'locked'             (PAYMENT/credit hold)
 *
 * A student is payment-locked as soon as their remaining balance drops below
 * one full class (a 0.5-credit balance cannot join a class). Crediting units
 * lifts that lock again on the next financial sync.
 *
 * An administrator's deactivation is carried by `status` and must survive a
 * payment sync. Only the system's own deactivated skeleton — a brand-new
 * enrollment waiting for its first cleared payment, which is written as
 * status='deactivated' + access_status='locked' — may be auto-activated by a
 * credit grant. If the admin already cleared access_status to 'active', the
 * hold is theirs and stays.
 */

'use strict';

const CREDIT_THRESHOLD = 1.0;

function deriveCreditAccess({
  granted_units = 0,
  used_units = 0,
  current_status = 'active',
  current_access_status = 'active',
  fee_locked = false,
} = {}) {
  const granted = Number(granted_units) || 0;
  const used = Number(used_units) || 0;
  const remaining = Math.max(0, granted - used);
  // A fee lock (installment overdue past grace) holds access even when the
  // student still has credits — otherwise a sync would re-activate a defaulter
  // and the live-class door would let them back in. Credits alone never lift it.
  const accessStatus = (remaining >= CREDIT_THRESHOLD && !fee_locked) ? 'active' : 'locked';

  const status = (
    remaining >= CREDIT_THRESHOLD
    && !fee_locked
    && current_status === 'deactivated'
    && current_access_status === 'locked'
  ) ? 'active' : current_status;

  return {
    remaining_units: remaining,
    access_status: accessStatus,
    status,
  };
}

module.exports = { CREDIT_THRESHOLD, deriveCreditAccess };
