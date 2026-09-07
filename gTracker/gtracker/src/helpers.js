/* ============================================================
   Small formatting helpers shared across the Sessions, Hand
   Breakdown, and Live Game tabs.
   ============================================================ */

// Formats a number as "$12.34" or "-$5.00" (sign in front of the $, not behind it)
export function fmtMoney(n) {
  const sign = n < 0 ? '-' : '';
  return `${sign}$${Math.abs(n).toFixed(2)}`;
}
