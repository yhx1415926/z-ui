import type { AppConfig } from './config-schema.ts';

/**
 * Sales tax (US states have no VAT: the receipt shows price + tax). Rates are percentages from
 * the config (`tax.regions`), e.g. NY 8.875 (New York City), OR 0.
 */
export function taxRate(cfg: Pick<AppConfig, 'tax'>, region: string | null | undefined): number | null {
  if (!region) return null;
  return cfg.tax.regions.find((r) => r.code === region)?.rate ?? null;
}

/** Tax contained in a total that already includes it (minor units). */
export function taxIncluded(total: number, ratePct: number): number {
  if (!ratePct || total <= 0) return 0;
  return Math.round(total - total / (1 + ratePct / 100));
}

/** Total paid for a pre-tax price (minor units). */
export function withTax(price: number, ratePct: number): number {
  return Math.round(price * (1 + ratePct / 100));
}

/**
 * Introductory pricing of a subscription: the first `count` charges cost `amount` (0 = free
 * trial), then the next phase, then the bill's regular amount.
 */
export interface BillPhase {
  count: number;
  amount: number;
}

/** Amount of the k-th charge (k = 0 is the first). */
export function billAmountAt(regular: number, phases: BillPhase[] | null | undefined, k: number): number {
  let seen = 0;
  for (const p of phases ?? []) {
    seen += p.count;
    if (k < seen) return p.amount;
  }
  return regular;
}

/** Index of the first charge at the regular price (= number of introductory charges). */
export function introCount(phases: BillPhase[] | null | undefined): number {
  return (phases ?? []).reduce((a, p) => a + p.count, 0);
}
