/**
 * Filament matching shared by the server (which tray a job printed from) and
 * the print dialog (suggested AMS mapping). Platform-neutral.
 */

function rgb(color: string | null): [number, number, number] | null {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(color ?? '');
  return m ? [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)] : null;
}

/** Squared RGB distance; unknown colors are farther than any two known ones. */
export function colorDistance(a: string | null, b: string | null): number {
  const x = rgb(a);
  const y = rgb(b);
  if (!x || !y) return 3 * 255 ** 2 + 1;
  return (x[0] - y[0]) ** 2 + (x[1] - y[1]) ** 2 + (x[2] - y[2]) ** 2;
}

/** Same base material: "PLA" matches "PLA Basic" and "PLA-CF" doesn't match "PETG". */
export const sameMaterial = (a: string | null, b: string | null) =>
  a !== null && b !== null && a.trim().toUpperCase().split(/[\s-]/)[0] === b.trim().toUpperCase().split(/[\s-]/)[0];

export interface MatchSlot {
  slot: number;
  material: string | null;
  color: string | null;
}

export interface MatchTray {
  tray: number;
  material: string | null;
  color: string | null;
}

/**
 * For each slot, the loaded tray with the same material and the nearest
 * color, using each tray once while others remain. Slots without a tray of
 * their material are left out.
 */
export function matchTrays(slots: MatchSlot[], trays: MatchTray[], taken: Iterable<number> = []): Map<number, number> {
  const out = new Map<number, number>();
  const used = new Set(taken);
  for (const s of slots) {
    const best = trays
      .filter((t) => t.material !== null && (s.material === null || sameMaterial(t.material, s.material)))
      .sort((a, b) => Number(used.has(a.tray)) - Number(used.has(b.tray)) || colorDistance(s.color, a.color) - colorDistance(s.color, b.color))[0];
    if (best) {
      out.set(s.slot, best.tray);
      used.add(best.tray);
    }
  }
  return out;
}
