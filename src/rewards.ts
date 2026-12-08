/**
 * Points multiplier by merchant category code (MCC). The MCC is a 4-digit code
 * the card network attaches to every merchant; rewards programs key off it.
 */
const MULTIPLIERS: Record<string, number> = {
  '5411': 3, // grocery stores, supermarkets
  '5412': 3,
  '5541': 2, // service stations
  '5542': 2, // automated fuel dispensers
  '5812': 2, // restaurants
  '5814': 2, // fast food
};

export function multiplierFor(mcc: string): number {
  return MULTIPLIERS[mcc] ?? 1;
}

/** Points earned on a purchase: multiplier points per whole dollar, rounded down. */
export function pointsFor(amountCents: number, mcc: string): number {
  return Math.floor((amountCents * multiplierFor(mcc)) / 100);
}
