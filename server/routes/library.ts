import fs from 'node:fs';
import type { FastifyInstance } from 'fastify';
import type { LibraryTimelapse, LibraryUsage, RemoteFile } from '../../shared/api.ts';
import { MAX_PATH_LENGTH } from '../../shared/forms.ts';
import { UPLOADABLE, joinPath, mediaOf } from '../../shared/files.ts';
import { audit } from '../audit.ts';
import { HttpError } from '../http-error.ts';
import { createFolder, libraryFile, libraryTimelapses, libraryUsage, listLibrary, removeFromLibrary, renameInLibrary, saveUpload } from '../library.ts';
import { manager } from '../manager.ts';
import { remotePathQuery, type RemotePathQuery } from '../validation.ts';
import { attachmentHeader, safeFileName, tooLarge } from './files.ts';
import { openRange, parseRange, resolveRange, transcoder } from './media.ts';
import { trackStream } from '../streams.ts';

const pathSchema = { schema: { querystring: remotePathQuery } };
type PathRoute = { Querystring: RemotePathQuery };

const nameBody = {
  type: 'object',
  required: ['path', 'name'],
  additionalProperties: false,
  properties: {
    path: { type: 'string', maxLength: MAX_PATH_LENGTH, errorMessage: 'Invalid path' },
    name: { type: 'string', minLength: 1, maxLength: 200, errorMessage: 'Invalid name' },
  },
};
type NameRoute = { Body: { path: string; name: string } };

/** Thumbnails kept next to library timelapses (`<video>.jpg`). */
const THUMBNAIL = /\.jpg$/i;

/**
 * The library (library.ts): files kept on this server. Browse, play,
 * download, add and delete; moving files in from a printer and printing from
 * the library are printer routes (files.ts).
 */
export async function libraryRoutes(app: FastifyInstance) {
  app.get<PathRoute>('/api/library', pathSchema, async (request): Promise<RemoteFile[]> => listLibrary(request.query.path));

  app.get('/api/library/timelapses', async (): Promise<LibraryTimelapse[]> =>
    libraryTimelapses(manager.all().map((p) => ({ id: p.connection.row.id, name: p.connection.row.name }))),
  );

  app.get('/api/library/usage', async (): Promise<LibraryUsage> => libraryUsage());

  app.post<NameRoute>('/api/library/folders', { schema: { body: nameBody } }, async (request) => {
    const path = await createFolder(request.body.path, request.body.name);
    await audit(request, { action: 'library.folder_create', detail: { path } });
    return { path };
  });

  app.post<NameRoute>('/api/library/rename', { schema: { body: nameBody } }, async (request) => {
    const path = await renameInLibrary(request.body.path, request.body.name);
    await audit(request, { action: 'library.rename', detail: { from: request.body.path, to: path } });
    return { path };
  });

  app.get<PathRoute>('/api/library/download', pathSchema, async (request, reply) => {
    const { path, file } = await libraryFile(request.query.path);
    await audit(request, { action: 'library.download', detail: { path } });
    return reply
      .header('Content-Type', 'application/octet-stream')
      .header('Content-Disposition', attachmentHeader(path.split('/').pop() || 'download'))
      .send(fs.createReadStream(file));
  });

  app.get<PathRoute>('/api/library/stream', pathSchema, async (request, reply) => {
    const { path, file, size } = await libraryFile(request.query.path);
    const media = mediaOf(path);
    if (!media) throw new HttpError(415, 'Not a playable media file');

    reply.hijack();
    const res = reply.raw;
    res.on('close', trackStream(request, () => res.destroy()));
    if (media.transcoded) {
      // Same as the printer's: AVI / MKV become fragmented MP4, without seeking.
      const ff = transcoder(file);
      ff.on('error', (err) => {
        request.log.error({ err }, 'ffmpeg failed');
        if (res.headersSent) res.destroy();
        else res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'ffmpeg not available' }));
      });
      ff.stdin.end();
      res.on('close', () => ff.kill('SIGKILL'));
      res.writeHead(200, { 'Content-Type': media.type, 'Cache-Control': 'no-store' });
      ff.stdout.pipe(res);
      return;
    }
    const range = parseRange(request.headers.range);
    const { start, end } = resolveRange(range ?? {}, size);
    if (!openRange(res, media.type, range !== null, size, start, end)) return;
    if (size === 0) return void res.end();
    const stream = fs.createReadStream(file, { start, end });
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  });

  app.get<PathRoute>('/api/library/thumbnail', pathSchema, async (request, reply) => {
    const { file, path } = await libraryFile(request.query.path);
    if (!THUMBNAIL.test(path)) throw new HttpError(400, 'Not a thumbnail');
    return reply.header('Content-Type', 'image/jpeg').header('Cache-Control', 'private, max-age=86400').send(fs.createReadStream(file));
  });

  app.post<PathRoute>('/api/library/upload', pathSchema, async (request) => {
    const file = await request.file();
    if (!file) throw new HttpError(400, 'No file provided');
    const name = safeFileName(String(file.filename));
    if (!name || !UPLOADABLE.test(name)) {
      file.file.resume();
      throw new HttpError(400, 'Only .3mf and .gcode files can be added');
    }
    let saved: string;
    try {
      saved = await saveUpload(request.query.path, name, file.file);
    } catch (err) {
      file.file.resume();
      await audit(request, { action: 'library.upload', outcome: 'failure', detail: { path: joinPath(request.query.path ?? '/', name) } });
      if ((err as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE') throw tooLarge();
      throw err;
    }
    const path = joinPath(request.query.path ?? '/', saved);
    await audit(request, { action: 'library.upload', detail: { path } });
    return { ok: true, name: saved };
  });

  app.delete<PathRoute>('/api/library', pathSchema, async (request) => {
    await removeFromLibrary(request.query.path);
    await audit(request, { action: 'library.delete', detail: { path: request.query.path } });
    return { ok: true };
  });
}
