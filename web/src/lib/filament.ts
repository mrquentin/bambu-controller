/** Filament, cost and timelapse display helpers. */
import type { CostSettings } from '../../../shared/api.ts';
import { formatNumber } from './i18n.ts';

/** "1.2 kg" / "350 g". */
export function formatGrams(g: number | null | undefined) {
  if (g === null || g === undefined || !Number.isFinite(g)) return '—';
  if (Math.abs(g) >= 1000) return `${formatNumber(g / 1000, { maximumFractionDigits: 2 })} kg`;
  return `${formatNumber(g, { maximumFractionDigits: g < 10 ? 1 : 0 })} g`;
}

/** An amount in the configured currency ("€1.24"); small amounts keep their cents. */
export function formatMoney(amount: number | null | undefined, currency: string) {
  if (amount === null || amount === undefined || !Number.isFinite(amount)) return '—';
  try {
    return formatNumber(amount, { style: 'currency', currency, maximumFractionDigits: 2, minimumFractionDigits: 2 });
  } catch {
    return `${formatNumber(amount, { maximumFractionDigits: 2 })} ${currency}`;
  }
}

export function formatKwh(kwh: number | null | undefined) {
  if (kwh === null || kwh === undefined) return '—';
  return `${formatNumber(kwh, { maximumFractionDigits: kwh < 10 ? 2 : 1 })} kWh`;
}

/** Filament plus energy, when either is known. */
export function totalCost(filament: number | null, energy: number | null) {
  return filament === null && energy === null ? null : (filament ?? 0) + (energy ?? 0);
}

/** Estimated cost of `grams` at `perGram` (or the default price per kg), plus `seconds` at `powerW`. */
export function estimateCost(
  parts: { grams: number; perGram: number | null }[],
  seconds: number | null,
  powerW: number | null,
  costs: CostSettings,
) {
  let filament: number | null = null;
  for (const p of parts) {
    const price = p.perGram ?? (costs.filamentPerKg === null ? null : costs.filamentPerKg / 1000);
    if (price !== null) filament = (filament ?? 0) + p.grams * price;
  }
  const kwh = seconds && powerW ? (powerW * seconds) / 3_600_000 : null;
  const energy = kwh !== null && costs.energyPerKwh !== null ? kwh * costs.energyPerKwh : null;
  return { filament, kwh, energy, total: totalCost(filament, energy) };
}

/** A readable text color on a filament swatch. */
export function contrastOn(color: string | null) {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(color ?? '');
  if (!m) return 'var(--text)';
  const [r, g, b] = [m[1], m[2], m[3]].map((h) => parseInt(h, 16));
  return 0.299 * r + 0.587 * g + 0.114 * b > 150 ? '#111' : '#fff';
}
