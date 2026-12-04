import type { FastifyInstance } from 'fastify';
import type { CostsRequest, PrinterTrays, SpoolLocation, SpoolRequest, TrayImportRequest } from '../../shared/api.ts';
import { COSTS, SPOOL } from '../../shared/forms.ts';
import { audit } from '../audit.ts';
import { costsInfo, saveCosts } from '../costs.ts';
import { manager } from '../manager.ts';
import { createSpool, deleteSpool, getSpool, importTrays, listSpools, printerTrays, setSpoolLocation, updateSpool } from '../spools.ts';
import { idParams, type IdParams } from '../validation.ts';

const admin = { access: 'admin' as const };

const nullableString = (maxLength: number, label: string) => ({
  type: ['string', 'null'],
  maxLength,
  errorMessage: `${label} must be at most ${maxLength} characters`,
});
const grams = (label: string) => ({
  type: 'number',
  minimum: 0,
  maximum: SPOOL.weight.max,
  errorMessage: `${label} must be between 0 and ${SPOOL.weight.max} g`,
});
const price = (label: string) => ({
  type: ['number', 'null'],
  minimum: COSTS.price.min,
  maximum: COSTS.price.max,
  errorMessage: `${label} must be a positive amount`,
});

const spoolBody = {
  type: 'object',
  required: ['material', 'color', 'weightG', 'remainingG'],
  additionalProperties: false,
  properties: {
    name: nullableString(SPOOL.name.maxLength, 'Name'),
    brand: nullableString(SPOOL.brand.maxLength, 'Brand'),
    material: { type: 'string', minLength: 1, maxLength: SPOOL.material.maxLength, errorMessage: 'Material is required' },
    color: { type: 'string', pattern: '^#[0-9A-Fa-f]{6}$', errorMessage: 'Color must be #RRGGBB' },
    weightG: { ...grams('Spool weight'), minimum: SPOOL.weight.min },
    remainingG: grams('Remaining weight'),
    price: price('Price'),
    notes: nullableString(SPOOL.notes.maxLength, 'Notes'),
    archived: { type: 'boolean' },
  },
};

const locationBody = {
  type: 'object',
  required: ['printerId', 'tray'],
  additionalProperties: false,
  properties: {
    printerId: { type: ['integer', 'null'], minimum: 1, errorMessage: 'Invalid printer' },
    tray: { type: ['integer', 'null'], minimum: 0, maximum: 255, errorMessage: 'Invalid tray' },
  },
};

const importBody = {
  type: 'object',
  required: ['trays'],
  additionalProperties: false,
  properties: {
    trays: {
      type: 'array',
      minItems: 1,
      maxItems: 256,
      errorMessage: 'Pick at least one tray',
      items: {
        type: 'object',
        required: ['printerId', 'tray'],
        additionalProperties: false,
        properties: {
          printerId: { type: 'integer', minimum: 1 },
          tray: { type: 'integer', minimum: 0, maximum: 255 },
        },
      },
    },
  },
};

const costsBody = {
  type: 'object',
  required: ['currency', 'filamentPerKg', 'energyPerKwh', 'printers'],
  additionalProperties: false,
  properties: {
    currency: { type: 'string', pattern: '^[A-Z]{3}$', errorMessage: 'Currency must be a 3-letter code such as EUR' },
    filamentPerKg: price('Filament price'),
    energyPerKwh: price('Energy price'),
    printers: {
      type: 'array',
      maxItems: 500,
      items: {
        type: 'object',
        required: ['id', 'powerW'],
        additionalProperties: false,
        properties: {
          id: { type: 'integer', minimum: 1 },
          powerW: { type: ['number', 'null'], minimum: COSTS.power.min, maximum: COSTS.power.max, errorMessage: 'Power must be between 0 and 10000 W' },
        },
      },
    },
  },
};

const fill = (body: Partial<SpoolRequest>): SpoolRequest => ({
  name: body.name ?? null,
  brand: body.brand ?? null,
  material: body.material!,
  color: body.color!,
  weightG: body.weightG!,
  remainingG: body.remainingG!,
  price: body.price ?? null,
  notes: body.notes ?? null,
  archived: body.archived ?? false,
});

/** Filament inventory (operators edit it) and cost settings (admins). */
export async function filamentRoutes(app: FastifyInstance) {
  app.get('/api/spools', async () => await listSpools());

  app.post<{ Body: SpoolRequest }>('/api/spools', { schema: { body: spoolBody } }, async (request) => {
    const spool = await createSpool(fill(request.body));
    await audit(request, { action: 'spool.create', detail: { spool: spool.id, material: spool.material, color: spool.color } });
    return spool;
  });

  app.put<{ Params: IdParams; Body: SpoolRequest }>('/api/spools/:id', { schema: { params: idParams, body: spoolBody } }, async (request, reply) => {
    const spool = await updateSpool(Number(request.params.id), fill(request.body));
    if (!spool) return reply.code(404).send({ error: 'Spool not found' });
    await audit(request, { action: 'spool.update', detail: { spool: spool.id, remainingG: spool.remainingG, archived: spool.archivedAt !== null } });
    return spool;
  });

  app.put<{ Params: IdParams; Body: SpoolLocation }>(
    '/api/spools/:id/location',
    { schema: { params: idParams, body: locationBody } },
    async (request, reply) => {
      const { printerId, tray } = request.body;
      let state: Record<string, any> | null = null;
      if (printerId !== null) {
        const printer = manager.get(printerId);
        if (!printer) return reply.code(404).send({ error: 'Printer not found' });
        // Offline printers report no trays: the assignment is taken as given.
        state = printer.connection.status === 'online' ? printer.connection.state : null;
      }
      const spool = await setSpoolLocation(Number(request.params.id), { printerId, tray }, state);
      if (!spool) return reply.code(404).send({ error: 'Spool not found' });
      await audit(request, { action: 'spool.location', detail: { spool: spool.id, printer: spool.printerId, tray: spool.tray } });
      return spool;
    },
  );

  app.delete<{ Params: IdParams }>('/api/spools/:id', { schema: { params: idParams } }, async (request, reply) => {
    const spool = await getSpool(Number(request.params.id));
    if (!spool || !(await deleteSpool(spool.id))) return reply.code(404).send({ error: 'Spool not found' });
    await audit(request, { action: 'spool.delete', detail: { spool: spool.id, material: spool.material, name: spool.name } });
    return { ok: true };
  });

  app.get('/api/filament/trays', async (): Promise<PrinterTrays[]> =>
    await Promise.all(
      manager.all().map(async (p) => ({
        printerId: p.connection.row.id,
        printerName: p.connection.row.name,
        online: p.connection.status === 'online',
        trays: await printerTrays(p.connection.row.id, p.connection.state),
      })),
    ),
  );

  // Add what the AMS holds to the inventory (online printers only: offline ones report no trays).
  app.post<{ Body: TrayImportRequest }>('/api/filament/import', { schema: { body: importBody } }, async (request) => {
    const created = await importTrays(request.body.trays, (id) => {
      const p = manager.get(id);
      return p && p.connection.status === 'online' ? p.connection.state : null;
    });
    await audit(request, { action: 'spool.import', detail: { spools: created.map((s) => ({ id: s.id, printer: s.printerId, tray: s.tray })) } });
    return created;
  });

  app.get('/api/costs', async () => await costsInfo());

  app.put<{ Body: CostsRequest }>('/api/costs', { config: admin, schema: { body: costsBody } }, async (request) => {
    const saved = await saveCosts(request.body);
    await audit(request, {
      action: 'costs.update',
      detail: { currency: saved.currency, filamentPerKg: saved.filamentPerKg, energyPerKwh: saved.energyPerKwh },
    });
    return saved;
  });
}
