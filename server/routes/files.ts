import fs from 'node:fs';
import { PassThrough } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import type { LibraryMoveManyResult, LibraryMoveProgress, LibraryMoveResult, ProjectPreview, RemoteFile, Timelapse } from '../../shared/api.ts';
import { PROJECT_FILE, UPLOADABLE, joinPath } from '../../shared/files.ts';
import { MAX_PATH_LENGTH, PLATE, type PrintRequest } from '../../shared/forms.ts';
import * as cmd from '../bambu/commands.ts';
import { safeRemotePath } from '../bambu/ftps.ts';
import { modelFromCode, printUrlFor } from '../bambu/models.ts';
import { audit } from '../audit.ts';
import { getSetting } from '../settings.ts';
import { HttpError } from '../http-error.ts';
import { libraryFile, libraryProjects, moveManyToLibrary, moveProgress, moveToLibrary } from '../library.ts';
import { jobUsage } from '../manager.ts';
import { printerTrays } from '../spools.ts';
import { forgetTimelapses, printerTimelapses, THUMBNAIL_PATH, timelapseThumbnail } from '../timelapses.ts';
import { TIMELAPSE_DIR } from '../job-usage.ts';
import { db } from '../db.ts';
import { idParams, remotePathQuery, type RemotePathQuery } from '../validation.ts';
import { withPrinter, type PrinterRoute } from './shared.ts';

interface PathRoute extends PrinterRoute {
  Querystring: RemotePathQuery;
}

const pathSchema = { schema: { params: idParams, querystring: remotePathQuery } };

/** Files are on the printer, or in the library (library.ts) for previews of what to print. */
type Source = 'printer' | 'library';
const sourceProperty = { type: 'string', enum: ['printer', 'library'], errorMessage: 'Invalid source' };
const projectQuery = { type: 'object', properties: { ...remotePathQuery.properties, source: sourceProperty } };
interface ProjectRoute extends PrinterRoute {
  Querystring: RemotePathQuery & { source?: Source };
}

const thumbnailQuery = {
  type: 'object',
  required: ['path', 'plate'],
  properties: {
    ...remotePathQuery.properties,
    source: sourceProperty,
    plate: { type: 'string', pattern: '^[0-9]{1,3}$', errorMessage: 'Invalid plate' },
  },
};

const refreshQuery = { type: 'object', properties: { refresh: { type: 'string', enum: ['0', '1'] } } };

/** The printer reports its nozzle as "0.4" or 0.4. */
function nozzleOf(state: Record<string, any>): number | null {
  const n = Number(state.nozzle_diameter);
  return Number.isFinite(n) && n > 0 && n < 5 ? n : null;
}

/** Listings under /timelapse are cached by the gallery: changes there must show at once. */
const touchesTimelapses = (printerId: number, path: string) => {
  if (path === TIMELAPSE_DIR || path.startsWith(`${TIMELAPSE_DIR}/`)) forgetTimelapses(printerId);
};

const printBody = {
  type: 'object',
  required: ['path'],
  additionalProperties: false,
  properties: {
    path: { type: 'string', maxLength: MAX_PATH_LENGTH, errorMessage: 'Invalid path' },
    source: sourceProperty,
    plate: { type: 'integer', minimum: PLATE.min, maximum: PLATE.max, errorMessage: 'Invalid plate' },
    bedLeveling: { type: 'boolean' },
    timelapse: { type: 'boolean' },
    useAms: { type: 'boolean' },
    flowCali: { type: 'boolean' },
    vibrationCali: { type: 'boolean' },
    layerInspect: { type: 'boolean' },
    amsMapping: { type: 'array', maxItems: 64, items: { type: 'integer' } },
  },
};

interface PrintRoute extends PrinterRoute {
  Body: PrintRequest;
}

/** One file (`path`, answered with its library path) or several (`paths`, answered file by file). */
const moveBody = {
  type: 'object',
  additionalProperties: false,
  oneOf: [{ required: ['path'] }, { required: ['paths'] }],
  errorMessage: { oneOf: 'Give either path or paths' },
  properties: {
    path: { type: 'string', maxLength: MAX_PATH_LENGTH, errorMessage: 'Invalid path' },
    paths: {
      type: 'array',
      minItems: 1,
      maxItems: 500,
      items: { type: 'string', maxLength: MAX_PATH_LENGTH },
      errorMessage: 'paths must list 1 to 500 paths',
    },
  },
};

export const MAX_UPLOAD_BYTES = 1024 * 1024 * 1024;
export const tooLarge = () => new HttpError(413, `File too large (max ${MAX_UPLOAD_BYTES / 1024 ** 3} GB)`);

/** Strip path separators and control characters; keep names reasonable. */
export function safeFileName(raw: string): string | null {
  const name = raw
    .normalize('NFC')
    .replace(/[/\\]/g, '_')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim();
  if (!name || name.startsWith('.') || name.length > 200) return null;
  return name;
}

/** Content-Disposition with an ASCII fallback and an RFC 5987 UTF-8 name. */
export function attachmentHeader(name: string) {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/** Printer storage over FTPS: browse, transfer, delete, and start a print from a file. */
export async function fileRoutes(app: FastifyInstance) {
  app.get(
    '/api/printers/:id/files',
    pathSchema,
    withPrinter<PathRoute>(async (p, request): Promise<RemoteFile[]> => p.ftps.list(safeRemotePath(request.query.path))),
  );

  app.get(
    '/api/printers/:id/files/download',
    pathSchema,
    withPrinter<PathRoute>(async (p, request, reply) => {
      const path = safeRemotePath(request.query.path);
      const name = path.split('/').pop() || 'download';
      const stream = new PassThrough();
      p.ftps.download(path, stream).catch((err) => stream.destroy(err));
      await audit(request, { action: 'file.download', detail: { printer: p.connection.row.id, path } });
      return reply
        .header('Content-Type', 'application/octet-stream')
        .header('Content-Disposition', attachmentHeader(name))
        .send(stream);
    }),
  );

  app.post(
    '/api/printers/:id/files/upload',
    pathSchema,
    withPrinter<PathRoute>(async (p, request) => {
      const dir = safeRemotePath(request.query.path);
      const file = await request.file();
      if (!file) throw new HttpError(400, 'No file provided');
      const name = safeFileName(String(file.filename));
      if (!name || !UPLOADABLE.test(name)) {
        file.file.resume();
        throw new HttpError(400, 'Only .3mf and .gcode files can be uploaded');
      }
      const target = joinPath(dir, name);
      const detail = { printer: p.connection.row.id, path: target };
      try {
        await p.ftps.upload(target, file.file);
        if (file.file.truncated) throw tooLarge();
      } catch (err) {
        await p.ftps.remove(target).catch(() => {});
        await audit(request, { action: 'file.upload', outcome: 'failure', detail });
        if ((err as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE') throw tooLarge();
        throw err;
      }
      await audit(request, { action: 'file.upload', detail });
      p.projects.forget(target);
      touchesTimelapses(p.connection.row.id, target);
      return { ok: true, name };
    }),
  );

  app.delete(
    '/api/printers/:id/files',
    pathSchema,
    withPrinter<PathRoute>(async (p, request) => {
      const path = safeRemotePath(request.query.path);
      await p.ftps.remove(path);
      await audit(request, { action: 'file.delete', detail: { printer: p.connection.row.id, path } });
      p.projects.forget(path);
      touchesTimelapses(p.connection.row.id, path);
      return { ok: true };
    }),
  );

  app.post(
    '/api/printers/:id/files/move',
    { schema: { params: idParams, body: moveBody } },
    withPrinter<PrinterRoute & { Body: { path?: string; paths?: string[] } }>(
      async (p, request): Promise<LibraryMoveResult | LibraryMoveManyResult> => {
        const printer = p.connection.row.id;
        if (request.body.paths) {
          const result = await moveManyToLibrary(p, request.body.paths);
          await audit(request, {
            action: 'file.move_to_library',
            outcome: result.moved.length ? 'success' : 'failure',
            detail: { printer, moved: result.moved, failed: result.failed.map(({ from, error }) => ({ from, error })) },
          });
          return result;
        }
        const from = safeRemotePath(request.body.path);
        try {
          const path = await moveToLibrary(p, from);
          await audit(request, { action: 'file.move_to_library', detail: { printer, path: from, to: path } });
          return { path };
        } catch (err) {
          await audit(request, { action: 'file.move_to_library', outcome: 'failure', detail: { printer, path: from } });
          throw err;
        }
      },
    ),
  );

  // How far a move to the library has got (the UI polls it while its request runs).
  app.get(
    '/api/printers/:id/files/move/progress',
    { schema: { params: idParams } },
    withPrinter(async (p): Promise<LibraryMoveProgress> => moveProgress(p.connection.row.id) ?? { total: 0, done: 0, current: null, bytes: 0, size: 0 }),
  );

  // Print preview: plates, estimates, filaments, and what the printer has loaded.
  app.get(
    '/api/printers/:id/files/project',
    { schema: { params: idParams, querystring: projectQuery } },
    withPrinter<ProjectRoute>(async (p, request): Promise<ProjectPreview> => {
      const projects = request.query.source === 'library' ? libraryProjects : p.projects;
      const project = await projects.get(request.query.path ?? '', { refresh: true });
      const id = p.connection.row.id;
      const row = await db.get<{ power_w: number | null }>('SELECT power_w FROM printers WHERE id = ?', id);
      return {
        path: project.path,
        plates: project.plates.map((plate) => ({
          index: plate.index,
          predictionS: plate.predictionS,
          weightG: plate.weightG,
          printerModel: plate.printerModelId ? modelFromCode(plate.printerModelId) : null,
          nozzleDiameter: plate.nozzleDiameter,
          objects: plate.objects.length,
          filaments: plate.filaments,
          thumbnail: project.thumbnails.has(plate.index),
        })),
        printer: { model: p.connection.row.model, nozzleDiameter: nozzleOf(p.connection.state), powerW: row?.power_w ?? null },
        trays: await printerTrays(id, p.connection.state),
        costs: await getSetting('costs'),
      };
    }),
  );

  app.get(
    '/api/printers/:id/files/project/thumbnail',
    { schema: { params: idParams, querystring: thumbnailQuery } },
    withPrinter<PrinterRoute & { Querystring: ProjectRoute['Querystring'] & { plate: string } }>(async (p, request, reply) => {
      const projects = request.query.source === 'library' ? libraryProjects : p.projects;
      const project = await projects.get(request.query.path ?? '');
      const image = await project.thumbnail(Number(request.query.plate));
      if (!image) throw new HttpError(404, 'This plate has no thumbnail');
      return reply.header('Content-Type', 'image/png').header('Cache-Control', 'private, max-age=300').send(image);
    }),
  );

  app.get(
    '/api/printers/:id/timelapses',
    { schema: { params: idParams, querystring: refreshQuery } },
    withPrinter<PrinterRoute & { Querystring: { refresh?: string } }>(async (p, request): Promise<Timelapse[]> => {
      if (p.connection.status !== 'online') throw new HttpError(409, 'The printer is offline');
      return printerTimelapses(p, { refresh: request.query.refresh === '1' });
    }),
  );

  app.get(
    '/api/printers/:id/timelapses/thumbnail',
    pathSchema,
    withPrinter<PathRoute>(async (p, request, reply) => {
      const path = safeRemotePath(request.query.path);
      if (!THUMBNAIL_PATH.test(path)) throw new HttpError(400, 'Not a timelapse thumbnail');
      const image = await timelapseThumbnail(p, path);
      return reply.header('Content-Type', 'image/jpeg').header('Cache-Control', 'private, max-age=86400').send(image);
    }),
  );

  app.post(
    '/api/printers/:id/print',
    { schema: { params: idParams, body: printBody } },
    withPrinter<PrintRoute>(async (p, request) => {
      const body = request.body;
      let path = safeRemotePath(body.path);
      if (!PROJECT_FILE.test(path)) throw new HttpError(400, 'Only .3mf files can be printed');
      if (body.source === 'library') {
        // The printer only prints from its own storage: send the file there first (its root, as the slicer does).
        const local = await libraryFile(path);
        const target = joinPath('/', local.path.split('/').pop()!);
        await p.ftps.upload(target, fs.createReadStream(local.file));
        await audit(request, { action: 'file.upload', detail: { printer: p.connection.row.id, path: target, from: local.path } });
        p.projects.forget(target);
        path = target;
      }
      const plate = body.plate ?? 1;
      jobUsage.expectStart(p.connection.row.id, { path, plate, amsMapping: body.amsMapping ?? null, useAms: Boolean(body.useAms) });
      await p.connection.send(
        cmd.printProjectFile({
          url: printUrlFor(p.connection.row.model, path),
          fileName: path.split('/').pop()!,
          plate,
          bedLeveling: body.bedLeveling !== false,
          timelapse: Boolean(body.timelapse),
          useAms: Boolean(body.useAms),
          flowCali: body.flowCali !== false,
          vibrationCali: Boolean(body.vibrationCali),
          layerInspect: body.layerInspect !== false,
          amsMapping: body.amsMapping,
        }),
      );
      await audit(request, { action: 'printer.print_start', detail: { printer: p.connection.row.id, path, plate } });
      return { ok: true };
    }),
  );
}
