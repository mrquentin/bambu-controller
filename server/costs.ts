import type { CostsInfo, CostsRequest } from '../shared/api.ts';
import { db } from './db.ts';
import { HttpError } from './http-error.ts';
import { getSetting, setSetting } from './settings.ts';

/** Cost settings: prices (app_settings `costs`) and each printer's power draw (printers.power_w). */
export async function costsInfo(): Promise<CostsInfo> {
  const settings = await getSetting('costs');
  const printers = await db.all<{ id: number; name: string; model: string; power_w: number | null }>(
    'SELECT id, name, model, power_w FROM printers ORDER BY name, id',
  );
  return { ...settings, printers: printers.map((p) => ({ id: p.id, name: p.name, model: p.model, powerW: p.power_w })) };
}

export async function saveCosts(req: CostsRequest): Promise<CostsInfo> {
  const settings = { currency: req.currency, filamentPerKg: req.filamentPerKg, energyPerKwh: req.energyPerKwh };
  const ids = new Set((await db.all<{ id: number }>('SELECT id FROM printers')).map((p) => p.id));
  const unknown = req.printers.find((p) => !ids.has(p.id));
  if (unknown) throw new HttpError(400, `Unknown printer ${unknown.id}`);
  await setSetting('costs', settings);
  for (const p of req.printers) await db.run('UPDATE printers SET power_w = ? WHERE id = ?', p.powerW, p.id);
  return costsInfo();
}
