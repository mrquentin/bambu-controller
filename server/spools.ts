import type { PrinterTray, Spool, SpoolLocation, SpoolRequest } from '../shared/api.ts';
import { colorDistance, sameMaterial } from '../shared/filament.ts';
import { SPOOL } from '../shared/forms.ts';
import { EXTERNAL_TRAY, trayId, trayLabel } from '../shared/printer.ts';
import { hexColor } from './bambu/job-objects.ts';
import type { Queryable } from './database/types.ts';
import { db } from './db.ts';
import { HttpError } from './http-error.ts';

/**
 * Filament inventory: spools, where they are loaded (a printer's AMS tray or
 * external holder), and what is left on them. Jobs subtract what they used
 * (job-usage.ts). A Bambu spool's RFID tag, once known, follows the spool to
 * whatever tray it is moved to.
 */

export interface SpoolRow {
  id: number;
  name: string | null;
  brand: string | null;
  material: string;
  color: string;
  weight_g: number;
  remaining_g: number;
  price: number | null;
  printer_id: number | null;
  tray: number | null;
  tag_uid: string | null;
  notes: string | null;
  created_at: number;
  last_used_at: number | null;
  archived_at: number | null;
}

const SELECT = `SELECT s.*, p.name AS printer_name FROM spools s LEFT JOIN printers p ON p.id = s.printer_id`;

function toSpool(r: SpoolRow & { printer_name: string | null }): Spool {
  const placed = r.printer_id !== null && r.tray !== null;
  return {
    id: r.id,
    name: r.name,
    brand: r.brand,
    material: r.material,
    color: r.color,
    weightG: r.weight_g,
    remainingG: r.remaining_g,
    price: r.price,
    printerId: placed ? r.printer_id : null,
    printerName: placed ? r.printer_name : null,
    tray: placed ? r.tray : null,
    tagUid: r.tag_uid,
    notes: r.notes,
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at,
    archivedAt: r.archived_at,
  };
}

export async function listSpools(): Promise<Spool[]> {
  const rows = await db.all<SpoolRow & { printer_name: string | null }>(
    `${SELECT} ORDER BY CASE WHEN s.archived_at IS NULL THEN 0 ELSE 1 END, s.material, s.brand, s.name, s.id`,
  );
  return rows.map(toSpool);
}

export async function getSpool(id: number): Promise<Spool | null> {
  const row = await db.get<SpoolRow & { printer_name: string | null }>(`${SELECT} WHERE s.id = ?`, id);
  return row ? toSpool(row) : null;
}

const clean = (v: string | null, max: number) => (v?.trim() ? v.trim().slice(0, max) : null);

function values(req: SpoolRequest) {
  const color = hexColor(req.color);
  if (!color) throw new HttpError(400, 'Color must be #RRGGBB');
  const material = clean(req.material, SPOOL.material.maxLength)?.toUpperCase();
  if (!material) throw new HttpError(400, 'Material is required');
  if (req.remainingG > req.weightG) throw new HttpError(400, 'The remaining weight cannot exceed the spool weight');
  return {
    name: clean(req.name, SPOOL.name.maxLength),
    brand: clean(req.brand, SPOOL.brand.maxLength),
    material,
    color,
    notes: clean(req.notes, SPOOL.notes.maxLength),
  };
}

export async function createSpool(req: SpoolRequest, now = Date.now()): Promise<Spool> {
  const v = values(req);
  const { n } = (await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM spools'))!;
  if (n >= SPOOL.maxSpools) throw new HttpError(409, `At most ${SPOOL.maxSpools} spools`);
  const created = await db.get<{ id: number }>(
    `INSERT INTO spools (name, brand, material, color, weight_g, remaining_g, price, notes, created_at, archived_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    v.name, v.brand, v.material, v.color, req.weightG, req.remainingG, req.price, v.notes, now, req.archived ? now : null,
  );
  return (await getSpool(created!.id))!;
}

export async function updateSpool(id: number, req: SpoolRequest, now = Date.now()): Promise<Spool | null> {
  const v = values(req);
  const changed = await db.run(
    `UPDATE spools SET name = ?, brand = ?, material = ?, color = ?, weight_g = ?, remaining_g = ?, price = ?, notes = ?,
       archived_at = CASE WHEN ? = 1 THEN COALESCE(archived_at, ?) ELSE NULL END
     WHERE id = ?`,
    v.name, v.brand, v.material, v.color, req.weightG, req.remainingG, req.price, v.notes, req.archived ? 1 : 0, now, id,
  );
  if (!changed) return null;
  // An archived spool isn't in a printer any more.
  if (req.archived) await db.run('UPDATE spools SET printer_id = NULL, tray = NULL WHERE id = ?', id);
  return getSpool(id);
}

export async function deleteSpool(id: number): Promise<boolean> {
  return (await db.run('DELETE FROM spools WHERE id = ?', id)) > 0;
}

// ---------------------------------------------------------------- trays

/** What a printer reports in one tray. */
export interface ReportedTray {
  tray: number;
  label: string;
  material: string | null;
  color: string | null;
  remainPercent: number | null;
  /** RFID tag of a Bambu spool (tray_uuid), null for none. */
  tagUid: string | null;
  /** Product name the printer knows (tray_sub_brands, e.g. "PLA Basic"), and the spool's net weight (tray_weight). */
  name: string | null;
  weightG: number | null;
}

function tagOf(tray: Record<string, any>): string | null {
  const uuid = typeof tray.tray_uuid === 'string' ? tray.tray_uuid.trim().toUpperCase() : '';
  return /^[0-9A-F]{16,64}$/.test(uuid) && /[1-9A-F]/.test(uuid) ? uuid : null;
}

function reported(id: number, t: Record<string, any>): ReportedTray {
  const label = trayLabel(id);
  const material = typeof t.tray_type === 'string' && t.tray_type.trim() ? t.tray_type.trim().slice(0, 32) : null;
  const remain = typeof t.remain === 'number' && t.remain >= 0 && t.remain <= 100 ? t.remain : null;
  const name = material && typeof t.tray_sub_brands === 'string' && t.tray_sub_brands.trim() ? t.tray_sub_brands.trim().slice(0, 64) : null;
  const weight = Number(t.tray_weight);
  return {
    tray: id,
    label,
    material,
    color: material ? hexColor(t.tray_color) : null,
    remainPercent: material ? remain : null,
    tagUid: material ? tagOf(t) : null,
    name,
    weightG: material && Number.isFinite(weight) && weight >= SPOOL.weight.min && weight <= SPOOL.weight.max ? weight : null,
  };
}

/**
 * The trays a printer reports: AMS units ("A1"…"D4", AMS HT units "HT1"…) and
 * the external spool holder ("Ext"). Labels follow Bambu Studio's naming.
 */
export function reportedTrays(state: Record<string, any>): ReportedTray[] {
  const out: ReportedTray[] = [];
  const units: any[] = Array.isArray(state.ams?.ams) ? state.ams.ams : [];
  for (const unit of units) {
    const unitId = Number(unit?.id);
    if (!Number.isInteger(unitId) || unitId < 0) continue;
    for (const t of Array.isArray(unit.tray) ? unit.tray : []) {
      const slot = Number(t?.id);
      if (!Number.isInteger(slot) || slot < 0 || slot > 3) continue;
      if (unitId >= 128 && slot > 0) continue; // AMS HT: one slot
      out.push(reported(trayId(unitId, slot), t));
    }
  }
  if (state.vt_tray && typeof state.vt_tray === 'object') out.push(reported(EXTERNAL_TRAY, state.vt_tray));
  return out;
}

/** Spools found in a printer's trays: by RFID tag first, then by assignment. */
export async function spoolsInTrays(printerId: number, trays: ReportedTray[], q: Queryable = db): Promise<Map<number, SpoolRow>> {
  const out = new Map<number, SpoolRow>();
  const assigned = await q.all<SpoolRow>('SELECT * FROM spools WHERE printer_id = ? AND tray IS NOT NULL AND archived_at IS NULL', printerId);
  const tags = trays.map((t) => t.tagUid).filter((t): t is string => t !== null);
  const tagged = tags.length
    ? await q.all<SpoolRow>(`SELECT * FROM spools WHERE archived_at IS NULL AND tag_uid IN (${tags.map(() => '?').join(', ')})`, ...tags)
    : [];
  const taken = new Set<number>();
  for (const t of trays) {
    const byTag = t.tagUid ? tagged.find((s) => s.tag_uid === t.tagUid) : undefined;
    if (byTag) {
      out.set(t.tray, byTag);
      taken.add(byTag.id);
    }
  }
  for (const t of trays) {
    if (out.has(t.tray)) continue;
    const spool = assigned.find((s) => s.tray === t.tray && !taken.has(s.id));
    // A tagged spool elsewhere was replaced by another tagged spool: the assignment is stale.
    if (spool && !(t.tagUid && spool.tag_uid && spool.tag_uid !== t.tagUid)) out.set(t.tray, spool);
  }
  return out;
}

export const pricePerGram = (s: Pick<SpoolRow, 'price' | 'weight_g'>) => (s.price !== null && s.weight_g > 0 ? s.price / s.weight_g : null);

/** A printer's trays with their spools (filament page, print preview). */
export async function printerTrays(printerId: number, state: Record<string, any>): Promise<PrinterTray[]> {
  const trays = reportedTrays(state);
  const spools = await spoolsInTrays(printerId, trays);
  return trays.map((t) => {
    const s = spools.get(t.tray);
    return {
      tray: t.tray,
      label: t.label,
      material: t.material,
      color: t.color,
      remainPercent: t.remainPercent,
      name: t.name,
      tagged: t.tagUid !== null,
      reportedWeightG: t.weightG,
      spool: s
        ? { id: s.id, name: s.name, brand: s.brand, material: s.material, color: s.color, remainingG: s.remaining_g, weightG: s.weight_g, pricePerG: pricePerGram(s) }
        : null,
    };
  });
}

/**
 * Put a spool in a printer's tray (one spool per tray: the previous one is
 * unloaded), or take it out (`printerId` null). The tray's RFID tag, if it
 * reports one, becomes the spool's.
 */
export async function setSpoolLocation(id: number, location: SpoolLocation, state: Record<string, any> | null): Promise<Spool | null> {
  const spool = await db.get<SpoolRow>('SELECT * FROM spools WHERE id = ?', id);
  if (!spool) return null;
  if (location.printerId === null || location.tray === null) {
    await db.run('UPDATE spools SET printer_id = NULL, tray = NULL WHERE id = ?', id);
    return getSpool(id);
  }
  if (spool.archived_at !== null) throw new HttpError(409, 'This spool is archived');
  const tray = state ? reportedTrays(state).find((t) => t.tray === location.tray) : undefined;
  if (state && !tray) throw new HttpError(400, 'This printer has no such tray');
  const { printerId } = location;
  await db.transaction(async (tx) => {
    await tx.run('UPDATE spools SET printer_id = NULL, tray = NULL WHERE printer_id = ? AND tray = ? AND id <> ?', printerId, location.tray, id);
    if (tray?.tagUid) await tx.run('UPDATE spools SET tag_uid = NULL WHERE tag_uid = ? AND id <> ?', tray.tagUid, id);
    await tx.run(
      'UPDATE spools SET printer_id = ?, tray = ?, tag_uid = COALESCE(?, tag_uid) WHERE id = ?',
      printerId,
      location.tray,
      tray?.tagUid ?? null,
      id,
    );
  });
  return getSpool(id);
}

/** A tagged spool was found in another tray than recorded: follow it. */
export async function followSpool(q: Queryable, spoolId: number, printerId: number, tray: number) {
  await q.run('UPDATE spools SET printer_id = NULL, tray = NULL WHERE printer_id = ? AND tray = ? AND id <> ?', printerId, tray, spoolId);
  await q.run('UPDATE spools SET printer_id = ?, tray = ? WHERE id = ?', printerId, tray, spoolId);
}

// ---------------------------------------------------------------- import and auto-linking

/** Spool weight assumed when the printer doesn't report one (non-Bambu spools). */
export const DEFAULT_SPOOL_G = 1000;

/** Colors this close (squared RGB distance) are taken as the same filament. */
const SAME_COLOR = 3 * 40 ** 2;

/** A tray that holds filament but no spool of the inventory. */
export interface TrayRef {
  printerId: number;
  tray: number;
}

/**
 * Add the filament loaded in these trays to the inventory, one spool each,
 * assigned to its tray: material, color, product name and RFID tag as the
 * printer reports them, and what is left from its remaining percentage
 * (Bambu spools; others start full). Trays that are empty or already have a
 * spool are skipped.
 */
export async function importTrays(refs: TrayRef[], stateOf: (printerId: number) => Record<string, any> | null, now = Date.now()): Promise<Spool[]> {
  const created: number[] = [];
  await db.transaction(async (tx) => {
    const { n } = (await tx.get<{ n: number }>('SELECT COUNT(*) AS n FROM spools'))!;
    if (n + refs.length > SPOOL.maxSpools) throw new HttpError(409, `At most ${SPOOL.maxSpools} spools`);
    for (const ref of refs) {
      const state = stateOf(ref.printerId);
      if (!state) continue;
      const trays = reportedTrays(state);
      const t = trays.find((x) => x.tray === ref.tray);
      if (!t?.material) continue;
      if ((await spoolsInTrays(ref.printerId, [t], tx)).has(t.tray)) continue;
      const weight = t.weightG ?? DEFAULT_SPOOL_G;
      const remaining = t.remainPercent === null ? weight : Math.round(weight * t.remainPercent) / 100;
      if (t.tagUid) await tx.run('UPDATE spools SET tag_uid = NULL WHERE tag_uid = ?', t.tagUid);
      await tx.run('UPDATE spools SET printer_id = NULL, tray = NULL WHERE printer_id = ? AND tray = ?', ref.printerId, t.tray);
      const row = await tx.get<{ id: number }>(
        `INSERT INTO spools (name, brand, material, color, weight_g, remaining_g, printer_id, tray, tag_uid, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        t.name,
        t.tagUid ? 'Bambu Lab' : null,
        t.material.toUpperCase(),
        t.color ?? '#808080',
        weight,
        remaining,
        ref.printerId,
        t.tray,
        t.tagUid,
        now,
      );
      created.push(row!.id);
    }
  });
  return (await listSpools()).filter((s) => created.includes(s.id));
}

const matchesTray = (s: SpoolRow, t: ReportedTray) =>
  s.tag_uid && t.tagUid ? s.tag_uid === t.tagUid : sameMaterial(s.material, t.material) && colorDistance(s.color, t.color) <= SAME_COLOR;

/**
 * Filament was (re)loaded in these trays: find its spool. A tagged spool is
 * found by its tag wherever it was; the spool assigned to the tray stays if
 * it matches (and learns the tag), and is unloaded if it doesn't. Otherwise a
 * single unplaced spool of the same material and color is taken. When none
 * or several match, the tray stays without a spool for the user to pick.
 */
export async function linkLoadedTrays(printerId: number, trays: ReportedTray[]): Promise<{ tray: number; spoolId: number | null }[]> {
  const out: { tray: number; spoolId: number | null }[] = [];
  await db.transaction(async (tx) => {
    for (const t of trays) {
      if (!t.material) continue;
      const active = await tx.all<SpoolRow>('SELECT * FROM spools WHERE archived_at IS NULL');
      const tagged = t.tagUid ? active.find((s) => s.tag_uid === t.tagUid) : undefined;
      if (tagged) {
        if (tagged.printer_id !== printerId || tagged.tray !== t.tray) await followSpool(tx, tagged.id, printerId, t.tray);
        out.push({ tray: t.tray, spoolId: tagged.id });
        continue;
      }
      const current = active.find((s) => s.printer_id === printerId && s.tray === t.tray);
      if (current && matchesTray(current, t)) {
        if (t.tagUid && !current.tag_uid) await tx.run('UPDATE spools SET tag_uid = ? WHERE id = ?', t.tagUid, current.id);
        out.push({ tray: t.tray, spoolId: current.id });
        continue;
      }
      if (current) await tx.run('UPDATE spools SET printer_id = NULL, tray = NULL WHERE id = ?', current.id);
      const candidates = active.filter(
        (s) => s.printer_id === null && !(t.tagUid && s.tag_uid) && sameMaterial(s.material, t.material) && colorDistance(s.color, t.color) <= SAME_COLOR,
      );
      if (candidates.length === 1) {
        const [spool] = candidates;
        await tx.run('UPDATE spools SET printer_id = ?, tray = ?, tag_uid = COALESCE(?, tag_uid) WHERE id = ?', printerId, t.tray, t.tagUid, spool.id);
        out.push({ tray: t.tray, spoolId: spool.id });
      } else {
        out.push({ tray: t.tray, spoolId: null });
      }
    }
  });
  return out;
}

/**
 * Follows every printer's trays and links newly loaded filament to its spool
 * (see linkLoadedTrays). The first report of a printer only sets the
 * baseline (and follows tagged spools); a tray whose filament changes after
 * that is looked at again. Emptied trays keep their spool: printers report
 * blanks while the AMS reads a tray, and a spool put back stays linked.
 */
export class TrayWatcher {
  private last = new Map<number, Map<number, string>>();
  private queue: Promise<unknown> = Promise.resolve();
  private onError: (err: Error) => void;

  constructor(onError: (err: Error) => void = () => {}) {
    this.onError = onError;
  }

  observe(printerId: number, state: Record<string, any>) {
    const trays = reportedTrays(state);
    if (!trays.length) return;
    const signatures = new Map(trays.map((t) => [t.tray, t.material ? `${t.material}|${t.color}|${t.tagUid ?? ''}` : '']));
    const previous = this.last.get(printerId);
    this.last.set(printerId, signatures);
    const changed = previous
      ? trays.filter((t) => t.material && previous.get(t.tray) !== signatures.get(t.tray))
      : trays.filter((t) => t.tagUid);
    if (changed.length) this.enqueue(() => linkLoadedTrays(printerId, changed));
  }

  forget(printerId: number) {
    this.last.delete(printerId);
  }

  private enqueue(task: () => Promise<unknown>) {
    this.queue = this.queue.then(task).catch((err) => this.onError(err as Error));
  }

  /** Resolves once the links started so far are written (tests). */
  idle() {
    return this.queue;
  }
}
