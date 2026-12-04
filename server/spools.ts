import type { PrinterTray, Spool, SpoolLocation, SpoolRequest } from '../shared/api.ts';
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
}

function tagOf(tray: Record<string, any>): string | null {
  const uuid = typeof tray.tray_uuid === 'string' ? tray.tray_uuid.trim().toUpperCase() : '';
  return /^[0-9A-F]{16,64}$/.test(uuid) && /[1-9A-F]/.test(uuid) ? uuid : null;
}

function reported(id: number, t: Record<string, any>): ReportedTray {
  const label = trayLabel(id);
  const material = typeof t.tray_type === 'string' && t.tray_type.trim() ? t.tray_type.trim().slice(0, 32) : null;
  const remain = typeof t.remain === 'number' && t.remain >= 0 && t.remain <= 100 ? t.remain : null;
  return { tray: id, label, material, color: material ? hexColor(t.tray_color) : null, remainPercent: material ? remain : null, tagUid: material ? tagOf(t) : null };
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
