import { Writable } from 'node:stream';
import type { JobStatus, RemoteFile, Timelapse } from '../shared/api.ts';
import { mediaOf } from '../shared/files.ts';
import { db } from './db.ts';
import { TIMELAPSE_DIR } from './job-usage.ts';
import type { ManagedPrinter } from './manager.ts';

/**
 * Timelapse videos on a printer's storage, with the history entry each was
 * recorded for (job-usage.ts links them). Listings are kept briefly: the
 * gallery lists every printer, and the printers accept few FTPS sessions.
 */

const CACHE_MS = 30_000;
const cache = new Map<number, { at: number; listing: Promise<{ videos: RemoteFile[]; thumbnails: Set<string> }> }>();

async function list(p: ManagedPrinter) {
  const files = await p.ftps.list(TIMELAPSE_DIR);
  const videos = files.filter((f) => !f.isDirectory && mediaOf(f.name)?.kind === 'video');
  // X1-series printers keep a JPEG per video in /timelapse/thumbnail.
  const thumbnails = files.some((f) => f.isDirectory && f.name === 'thumbnail')
    ? new Set((await p.ftps.list(`${TIMELAPSE_DIR}/thumbnail`).catch(() => [])).map((f) => f.name))
    : new Set<string>();
  return { videos, thumbnails };
}

export async function printerTimelapses(p: ManagedPrinter, { refresh = false } = {}): Promise<Timelapse[]> {
  const id = p.connection.row.id;
  const now = Date.now();
  let entry = cache.get(id);
  if (!entry || refresh || now - entry.at > CACHE_MS) {
    entry = { at: now, listing: list(p) };
    cache.set(id, entry);
    const mine = entry;
    entry.listing.catch(() => cache.get(id) === mine && cache.delete(id));
  }
  const { videos, thumbnails } = await entry.listing;
  const jobs = await db.all<{ id: number; task: string | null; status: JobStatus; started_at: number; timelapse: string }>(
    'SELECT id, task, status, started_at, timelapse FROM print_jobs WHERE printer_id = ? AND timelapse IS NOT NULL',
    id,
  );
  const byPath = new Map(jobs.map((j) => [j.timelapse, j]));
  return videos
    .map((v) => {
      const path = `${TIMELAPSE_DIR}/${v.name}`;
      const thumb = `${v.name.replace(/\.[^.]+$/, '')}.jpg`;
      const job = byPath.get(path);
      return {
        name: v.name,
        path,
        size: v.size,
        modifiedAt: v.modifiedAt,
        thumbnail: thumbnails.has(thumb) ? `${TIMELAPSE_DIR}/thumbnail/${thumb}` : null,
        job: job ? { id: job.id, task: job.task, status: job.status, startedAt: job.started_at } : null,
      };
    })
    .sort((a, b) => (b.job?.startedAt ?? 0) - (a.job?.startedAt ?? 0) || b.name.localeCompare(a.name));
}

/**
 * Thumbnails are small and never change, so they're kept in memory. They go
 * through the FTPS queue: the media stream endpoint allows one stream per
 * printer (a new one cancels the last), which a gallery of images defeats.
 */
const THUMBNAIL_CACHE_BYTES = 16 * 1024 * 1024;
const THUMBNAIL_MAX_BYTES = 2 * 1024 * 1024;
const thumbnailCache = new Map<string, Buffer>();
const thumbnailLoads = new Map<string, Promise<Buffer>>();
let thumbnailBytes = 0;

export const THUMBNAIL_PATH = /^\/timelapse\/thumbnail\/[^/]+\.jpg$/i;

export function timelapseThumbnail(p: ManagedPrinter, path: string): Promise<Buffer> {
  const key = `${p.connection.row.id}:${path}`;
  const cached = thumbnailCache.get(key);
  if (cached) {
    // Most recently used last, so eviction drops the oldest.
    thumbnailCache.delete(key);
    thumbnailCache.set(key, cached);
    return Promise.resolve(cached);
  }
  let load = thumbnailLoads.get(key);
  if (!load) {
    load = (async () => {
      const chunks: Buffer[] = [];
      let size = 0;
      const sink = new Writable({
        write(chunk: Buffer, _enc, callback) {
          size += chunk.length;
          if (size > THUMBNAIL_MAX_BYTES) return callback(new Error('Thumbnail too large'));
          chunks.push(chunk);
          callback();
        },
      });
      await p.ftps.download(path, sink);
      const image = Buffer.concat(chunks, size);
      thumbnailCache.set(key, image);
      thumbnailBytes += image.length;
      for (const [k, v] of thumbnailCache) {
        if (thumbnailBytes <= THUMBNAIL_CACHE_BYTES) break;
        thumbnailCache.delete(k);
        thumbnailBytes -= v.length;
      }
      return image;
    })().finally(() => thumbnailLoads.delete(key));
    thumbnailLoads.set(key, load);
  }
  return load;
}

/** A file under /timelapse was deleted or added through the file browser. */
export function forgetTimelapses(printerId: number) {
  cache.delete(printerId);
}
