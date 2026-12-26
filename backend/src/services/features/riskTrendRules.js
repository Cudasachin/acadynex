'use strict';

// A change smaller than this is noise: the score is built from weighted
// signals that move by a few points when one homework is graded.
const TREND_EPSILON = 5;

function trendDirection(delta) {
  const d = Number(delta) || 0;
  if (d <= -TREND_EPSILON) return { direction: 'improving', label: `down ${Math.abs(Math.round(d))} pts` };
  if (d >= TREND_EPSILON) return { direction: 'worsening', label: `up ${Math.round(d)} pts` };
  return { direction: 'stable', label: 'stable' };
}

module.exports = { TREND_EPSILON, trendDirection };
