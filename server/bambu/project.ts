import { PROJECT_FILE } from '../../shared/files.ts';
import { HttpError } from '../http-error.ts';
import { safeRemotePath } from './ftps.ts';
import { parseSliceInfo, type JobFileStore, type SlicedPlate } from './job-objects.ts';
import { readZipDirectory, readZipEntry, ZipError, type RangeSource, type ZipEntry } from './zip.ts';

/**
 * Sliced projects (.3mf) on a printer's storage, read in place by byte range
 * (never downloaded whole): plates with the slicer's estimates and filaments
 * (`Metadata/slice_info.config`), and plate thumbnails (`Metadata/plate_N.png`).
 * Used by the print preview and by job usage (job-usage.ts).
 */

const MAX_SLICE_INFO = 2 * 1024 * 1024;
const MAX_IMAGE = 4 * 1024 * 1024;
const MAX_ARCHIVE = 2 * 1024 * 1024 * 1024;

export interface Project {
  path: string;
  size: number;
  plates: SlicedPlate[];
  /** Plates that have a thumbnail. */
  thumbnails: Set<number>;
  /** Reads a plate's thumbnail (null when there is none). */
  thumbnail(plate: number): Promise<Buffer | null>;
}

/** Open the project at `path` (it must exist); throws HttpError 404 / 413 / 422. */
export async function readProject(store: JobFileStore, path: string): Promise<Project> {
  const safe = safeRemotePath(path);
  if (!PROJECT_FILE.test(safe)) throw new HttpError(400, 'Only .3mf files are projects');
  const found = await store.firstExisting([safe]);
  if (!found) throw new HttpError(404, `${safe} not found on the printer`);
  return openProject(store, found.path, found.size);
}

export async function openProject(store: JobFileStore, path: string, size: number): Promise<Project> {
  if (size > MAX_ARCHIVE) throw new HttpError(413, 'The project file is too large');
  const src: RangeSource = { size, read: (start, length) => store.readRange(path, start, length) };
  let entries: Map<string, ZipEntry>;
  let plates: SlicedPlate[];
  try {
    entries = await readZipDirectory(src);
    const sliceInfo = entries.get('Metadata/slice_info.config');
    if (!sliceInfo) throw new HttpError(422, `${path} is not a sliced project (no slice_info.config): slice it and send it again`);
    plates = parseSliceInfo((await readZipEntry(src, sliceInfo, MAX_SLICE_INFO)).toString('utf8'));
  } catch (err) {
    if (err instanceof ZipError) throw new HttpError(422, `${path}: ${err.message}`);
    throw err;
  }
  if (!plates.length) throw new HttpError(422, `${path} contains no sliced plate`);
  const thumbnails = new Set(plates.filter((p) => entries.has(`Metadata/plate_${p.index}.png`)).map((p) => p.index));
  const images = new Map<number, Promise<Buffer | null>>();
  return {
    path,
    size,
    plates,
    thumbnails,
    thumbnail(plate) {
      const entry = entries.get(`Metadata/plate_${plate}.png`);
      if (!entry) return Promise.resolve(null);
      let image = images.get(plate);
      if (!image) {
        image = readZipEntry(src, entry, MAX_IMAGE).catch((err) => {
          images.delete(plate);
          if (err instanceof ZipError) return null;
          throw err;
        });
        images.set(plate, image);
      }
      return image;
    },
  };
}

/**
 * The last few projects opened on one printer, so the preview's thumbnail
 * requests don't read the archive's directory again. Keyed by path; an entry
 * is dropped after `ttlMs` (the file may have been replaced).
 */
export class ProjectCache {
  private entries = new Map<string, { at: number; project: Promise<Project> }>();
  private store: JobFileStore;
  private ttlMs: number;
  private max: number;

  constructor(store: JobFileStore, { ttlMs = 10 * 60_000, max = 4 } = {}) {
    this.store = store;
    this.ttlMs = ttlMs;
    this.max = max;
  }

  get(path: string, { refresh = false } = {}): Promise<Project> {
    const key = safeRemotePath(path);
    const now = Date.now();
    const hit = this.entries.get(key);
    if (hit && !refresh && now - hit.at < this.ttlMs) {
      // Most recently used last.
      this.entries.delete(key);
      this.entries.set(key, hit);
      return hit.project;
    }
    const project = readProject(this.store, key);
    this.entries.delete(key);
    this.entries.set(key, { at: now, project });
    project.catch(() => {
      if (this.entries.get(key)?.project === project) this.entries.delete(key);
    });
    while (this.entries.size > this.max) this.entries.delete(this.entries.keys().next().value!);
    return project;
  }

  forget(path: string) {
    try {
      this.entries.delete(safeRemotePath(path));
    } catch {}
  }
}
