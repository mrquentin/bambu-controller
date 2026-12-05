import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { finished, pipeline } from 'node:stream/promises';
import type { JobStatus, LibraryMoveManyResult, LibraryMoveProgress, LibraryTimelapse, LibraryUsage, RemoteFile } from '../shared/api.ts';
import { LIBRARY_LINK, LIBRARY_PRINTS, LIBRARY_TIMELAPSES, PRINTER_TIMELAPSES, joinPath, mediaOf, movableToLibrary } from '../shared/files.ts';
import { jobActive } from '../shared/printer.ts';
import type { Client } from 'basic-ftp';
import { ftpsError, safeRemotePath } from './bambu/ftps.ts';
import { candidatePaths, type JobFileStore } from './bambu/job-objects.ts';
import { ProjectCache } from './bambu/project.ts';
import { config } from './config.ts';
import { db } from './db.ts';
import { HttpError } from './http-error.ts';
import { log } from './log.ts';
import type { ManagedPrinter } from './manager.ts';
import { forgetTimelapses } from './timelapses.ts';

/**
 * The library: printer files kept on this server, in LIBRARY_DIR. Print files
 * go to `prints/`, timelapses to `timelapses/<printer name>/` (with the X1's
 * thumbnail next to the video, as `<video name>.jpg`). Each of the two can be
 * a volume of its own. Paths in the API look like the printer's: absolute,
 * "/" being LIBRARY_DIR, e.g. /prints/Benchy.gcode.3mf.
 *
 * A timelapse moved here stays linked to its print: print_jobs.timelapse then
 * holds `library:<path>` instead of the printer path.
 */

export const ROOTS = [LIBRARY_PRINTS, LIBRARY_TIMELAPSES];
/** Suffix of a file being copied in (hidden from listings, removed on failure). */
const PARTIAL = '.part';

/** Create the library folders (a volume mounted there may already provide them). */
export function initLibrary() {
  for (const root of ROOTS) {
    const dir = path.join(config.libraryDir, root);
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.accessSync(dir, fs.constants.W_OK);
    } catch (err) {
      log.warn({ err, dir }, 'library folder not writable: files cannot be moved there');
    }
  }
}

/** A library path (validated, under /prints or /timelapses) and where it is on disk. */
export function resolveLibraryPath(input: unknown): { path: string; file: string } {
  const safe = safeRemotePath(input);
  const root = ROOTS.find((r) => safe === r || safe.startsWith(`${r}/`));
  if (safe !== '/' && !root) throw new HttpError(404, 'Not in the library');
  return { path: safe, file: path.join(config.libraryDir, ...safe.split('/').filter(Boolean)) };
}

/**
 * The real location of an existing file, refusing symlinks that lead out of
 * its library folder (the folders themselves may be symlinks or mounts).
 */
async function realFile(libraryPath: string, file: string): Promise<string> {
  const root = ROOTS.find((r) => libraryPath === r || libraryPath.startsWith(`${r}/`));
  let real: string;
  try {
    real = await fsp.realpath(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new HttpError(404, `${libraryPath} not found`);
    throw err;
  }
  if (root) {
    const base = await fsp.realpath(path.join(config.libraryDir, root));
    if (real !== base && !real.startsWith(`${base}${path.sep}`)) throw new HttpError(404, `${libraryPath} not found`);
  }
  return real;
}

/** An existing regular file of the library: its location and size. */
export async function libraryFile(input: unknown): Promise<{ path: string; file: string; size: number }> {
  const { path: p, file } = resolveLibraryPath(input);
  const real = await realFile(p, file);
  const stat = await fsp.stat(real);
  if (!stat.isFile()) throw new HttpError(400, `${p} is a folder`);
  return { path: p, file: real, size: stat.size };
}

const hidden = (name: string) => name.startsWith('.') || name.endsWith(PARTIAL);

/** A folder's entries, like the printer's listings (folders first). */
export async function listLibrary(input: unknown): Promise<RemoteFile[]> {
  const { path: dir, file } = resolveLibraryPath(input);
  if (dir === '/') {
    return ROOTS.map((r) => ({ name: r.slice(1), isDirectory: true, size: 0, modifiedAt: null }));
  }
  const real = await realFile(dir, file);
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(real, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOTDIR') throw new HttpError(400, `${dir} is not a folder`);
    throw err;
  }
  const out: RemoteFile[] = [];
  for (const entry of entries) {
    if (hidden(entry.name)) continue;
    const stat = await fsp.stat(path.join(real, entry.name)).catch(() => null);
    if (!stat || !(stat.isFile() || stat.isDirectory())) continue;
    out.push({ name: entry.name, isDirectory: stat.isDirectory(), size: stat.isFile() ? stat.size : 0, modifiedAt: stat.mtime.toISOString() });
  }
  return out.sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name));
}

/** Projects in the library, read like the printer's (print preview, thumbnails). */
const store: JobFileStore = {
  async firstExisting(paths) {
    for (const p of paths) {
      try {
        const found = await libraryFile(p);
        return { path: found.path, size: found.size };
      } catch (err) {
        if ((err as HttpError).statusCode !== 404) throw err;
      }
    }
    return null;
  },
  async readRange(p, start, length) {
    const { file } = await libraryFile(p);
    const handle = await fsp.open(file, 'r');
    try {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, start);
      return buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  },
};

export const libraryProjects = new ProjectCache(store, { ttlMs: 60_000 });

/** A file or folder name that's safe on any file system. */
export function safeName(raw: string): string {
  const name = raw
    .normalize('NFC')
    .replace(/[/\\:*?"<>|\u0000-\u001f\u007f]/g, '_')
    .trim()
    .replace(/^\.+/, '')
    .slice(0, 120);
  return name || 'printer';
}

/** `name` in `dir`, or `name (2)`, `name (3)`… when it's taken. */
async function freeName(dir: string, name: string): Promise<string> {
  const dot = name.search(/(\.gcode)?\.[^.]+$/i);
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  for (let i = 1; ; i++) {
    const candidate = i === 1 ? name : `${stem} (${i})${ext}`;
    const taken = await fsp.access(path.join(dir, candidate)).then(
      () => true,
      () => false,
    );
    if (!taken) return candidate;
  }
}

/** A file's size on the printer, or null when there is none (FTP 550). */
async function remoteSize(client: Client, remote: string): Promise<number | null> {
  try {
    return await client.size(remote);
  } catch (err) {
    if ((err as { code?: number }).code === 550) return null;
    throw err;
  }
}

/** Download a printer file into `dir` as `name` (through a `.part` file, then renamed). */
async function download(client: Client, remote: string, dir: string, name: string, expectedSize: number) {
  const target = path.join(dir, name);
  const partial = `${target}${PARTIAL}`;
  try {
    const out = fs.createWriteStream(partial, { flags: 'wx' });
    await client.downloadTo(out, remote).finally(() => out.end());
    await finished(out);
    const { size } = await fsp.stat(partial);
    if (size !== expectedSize) throw new HttpError(502, `The copy of ${remote} is incomplete (${size} of ${expectedSize} bytes)`);
    await fsp.rename(partial, target);
  } catch (err) {
    await fsp.rm(partial, { force: true });
    throw err;
  }
}

/** Moves in progress, per printer (one at a time: they share the printer's connection queue). */
const progress = new Map<number, LibraryMoveProgress>();

export const moveProgress = (printerId: number): LibraryMoveProgress | null => progress.get(printerId) ?? null;

/**
 * Move printer files to the library: copy each, check its size, then delete
 * it from the printer. Print files go to /prints, timelapses to
 * /timelapses/<printer name> (with their thumbnail), still linked to their
 * job. All on one FTPS connection: a handshake per file would cost more than
 * the transfer of a small project. A file that fails is reported and left on
 * the printer; the others still move.
 */
export async function moveManyToLibrary(p: ManagedPrinter, inputs: unknown[]): Promise<LibraryMoveManyResult> {
  const result: LibraryMoveManyResult = { moved: [], failed: [] };
  const todo: string[] = [];
  for (const input of inputs) {
    let remote: string;
    try {
      remote = safeRemotePath(input);
    } catch {
      result.failed.push({ from: String(input), error: 'Invalid path', status: 400 });
      continue;
    }
    if (todo.includes(remote)) continue;
    if (!movableToLibrary(remote)) {
      result.failed.push({ from: remote, error: 'Only print files (.3mf, .gcode) and timelapse videos can be moved to the library', status: 400 });
    } else if (jobActive(p.connection.state.gcode_state) && candidatePaths(p.connection.state).includes(remote)) {
      // Candidates are guessed from the job's name: refuse any of them while a job runs.
      result.failed.push({ from: remote, error: `${remote} is being printed: move it once the print ends`, status: 409 });
    } else {
      todo.push(remote);
    }
  }
  if (!todo.length) return result;

  const id = p.connection.row.id;
  const state: LibraryMoveProgress = { total: todo.length, done: 0, current: null, bytes: 0, size: 0 };
  progress.set(id, state);
  let timelapses = false;
  try {
    await p.ftps.session(async (session) => {
      for (const remote of todo) {
        try {
          const to = await moveOne(p, await session.client(), remote, state);
          result.moved.push({ from: remote, to });
          if (to.startsWith(`${LIBRARY_TIMELAPSES}/`)) timelapses = true;
        } catch (err) {
          const error = (err instanceof HttpError ? err : ftpsError(err, { reading: true })) as HttpError;
          result.failed.push({ from: remote, error: error.message, status: error.statusCode ?? 502 });
        }
        state.done += 1;
      }
    });
  } finally {
    if (progress.get(id) === state) progress.delete(id);
    if (timelapses) forgetTimelapses(id);
  }
  return result;
}

/** Move one file on an open connection; returns its library path. */
async function moveOne(p: ManagedPrinter, client: Client, remote: string, state: LibraryMoveProgress): Promise<string> {
  const size = await remoteSize(client, remote);
  if (size === null) throw new HttpError(404, `${remote} not found on the printer`);
  Object.assign(state, { current: remote, bytes: 0, size });

  const name = remote.split('/').pop()!;
  const isTimelapse = remote.startsWith(`${PRINTER_TIMELAPSES}/`) && !/\.(3mf|gcode)$/i.test(remote);
  const folder = isTimelapse ? joinPath(LIBRARY_TIMELAPSES, safeName(p.connection.row.name)) : LIBRARY_PRINTS;
  const { file: dir } = resolveLibraryPath(folder);
  try {
    await fsp.mkdir(dir, { recursive: true });
  } catch (err) {
    throw new HttpError(500, `Cannot write to the library folder ${folder}: ${(err as Error).message}`);
  }
  const saved = await freeName(dir, name);
  client.trackProgress((info) => {
    if (info.type === 'download') state.bytes = info.bytes;
  });
  try {
    await download(client, remote, dir, saved, size);
  } finally {
    client.trackProgress();
  }
  const libraryPath = joinPath(folder, saved);

  if (isTimelapse) {
    // X1 series: /timelapse/thumbnail/<video name without extension>.jpg
    const thumb = `${PRINTER_TIMELAPSES}/thumbnail/${name.replace(/\.[^.]+$/, '')}.jpg`;
    try {
      const thumbSize = await remoteSize(client, thumb);
      if (thumbSize !== null) {
        await download(client, thumb, dir, `${saved}.jpg`, thumbSize);
        await client.remove(thumb);
      }
    } catch (err) {
      // The video matters, its thumbnail doesn't: keep going (and keep the printer's copy).
      log.warn({ err, thumb }, 'timelapse thumbnail not moved');
    }
    await db.run('UPDATE print_jobs SET timelapse = ? WHERE printer_id = ? AND timelapse = ?', `${LIBRARY_LINK}${libraryPath}`, p.connection.row.id, remote);
  }

  // A failure from here on leaves the file in both places, never in neither.
  await (client.closed ? Promise.reject(new Error('connection lost')) : client.remove(remote));
  p.projects.forget(remote);
  return libraryPath;
}

/** Move one printer file to the library (see moveManyToLibrary); throws its error. */
export async function moveToLibrary(p: ManagedPrinter, input: unknown): Promise<string> {
  const { moved, failed } = await moveManyToLibrary(p, [input]);
  if (moved.length) return moved[0].to;
  throw new HttpError(failed[0]?.status ?? 502, failed[0]?.error ?? 'Not moved');
}

/** Delete a library file (and a timelapse's thumbnail and job link). */
export async function removeFromLibrary(input: unknown) {
  const { path: p, file } = resolveLibraryPath(input);
  if (p === '/' || ROOTS.includes(p)) throw new HttpError(400, 'The library folders themselves cannot be deleted');
  const real = await realFile(p, file);
  if ((await fsp.stat(real)).isDirectory()) {
    // Folders only once empty: a whole tree is too easy to lose by mistake.
    const left = (await fsp.readdir(real)).filter((name) => !hidden(name));
    if (left.length) throw new HttpError(409, `${p} is not empty`);
    await fsp.rm(real, { recursive: true });
    return;
  }
  await fsp.rm(real);
  libraryProjects.forget(p);
  if (p.startsWith(`${LIBRARY_TIMELAPSES}/`)) {
    await fsp.rm(`${real}.jpg`, { force: true });
    await db.run('UPDATE print_jobs SET timelapse = NULL WHERE timelapse = ?', `${LIBRARY_LINK}${p}`);
  }
}

/** A new folder in a library folder; returns its path. */
export async function createFolder(parentInput: unknown, rawName: string): Promise<string> {
  const name = validName(rawName);
  const { path: parent, file } = resolveLibraryPath(parentInput);
  if (parent === '/') throw new HttpError(400, `Folders go under ${LIBRARY_PRINTS} or ${LIBRARY_TIMELAPSES}`);
  const real = await realFile(parent, file);
  try {
    await fsp.mkdir(path.join(real, name));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new HttpError(409, `${name} already exists`);
    throw err;
  }
  return joinPath(parent, name);
}

/** A file or folder name typed by a user: refused rather than changed when it isn't usable. */
function validName(raw: string): string {
  const name = String(raw ?? '').normalize('NFC').trim();
  if (!name || name.length > 200 || name.startsWith('.') || name.endsWith(PARTIAL) || /[/\\:*?"<>|\u0000-\u001f\u007f]/.test(name)) {
    throw new HttpError(400, 'Invalid name');
  }
  return name;
}

const extension = (name: string) => /(\.gcode)?\.[^.]+$/i.exec(name)?.[0].toLowerCase() ?? '';

/**
 * Rename a file or folder in place. Files keep their extension (a project
 * stays printable, a video playable); a timelapse brings its thumbnail and
 * its print's link along, and so does every timelapse of a renamed folder.
 */
export async function renameInLibrary(input: unknown, rawName: string): Promise<string> {
  const name = validName(rawName);
  const { path: from, file } = resolveLibraryPath(input);
  if (from === '/' || ROOTS.includes(from)) throw new HttpError(400, 'The library folders themselves cannot be renamed');
  const real = await realFile(from, file);
  const isDir = (await fsp.stat(real)).isDirectory();
  const oldName = from.split('/').pop()!;
  if (!isDir && extension(name) !== extension(oldName)) throw new HttpError(400, `Keep the ${extension(oldName) || 'same'} extension`);
  const to = joinPath(from.slice(0, from.length - oldName.length - 1) || '/', name);
  if (to === from) return to;
  const target = path.join(path.dirname(real), name);
  // Same name in another case is the same file on case-insensitive file systems.
  if (name.toLowerCase() !== oldName.toLowerCase() && (await fsp.access(target).then(() => true, () => false))) {
    throw new HttpError(409, `${name} already exists`);
  }
  await fsp.rename(real, target);
  libraryProjects.forget(from);

  if (from.startsWith(`${LIBRARY_TIMELAPSES}/`)) {
    if (!isDir) await fsp.rename(`${real}.jpg`, `${target}.jpg`).catch(() => {});
    const links = await db.all<{ id: number; timelapse: string }>('SELECT id, timelapse FROM print_jobs WHERE timelapse LIKE ?', `${LIBRARY_LINK}%`);
    for (const link of links) {
      const p = link.timelapse.slice(LIBRARY_LINK.length);
      const moved = p === from ? to : isDir && p.startsWith(`${from}/`) ? `${to}${p.slice(from.length)}` : null;
      if (moved) await db.run('UPDATE print_jobs SET timelapse = ? WHERE id = ?', `${LIBRARY_LINK}${moved}`, link.id);
    }
  }
  return to;
}

/** Files and bytes per library folder, and the space left where each one is. */
export async function libraryUsage(): Promise<LibraryUsage> {
  const folders: LibraryUsage['folders'] = [];
  for (const root of ROOTS) {
    const dir = path.join(config.libraryDir, root);
    let files = 0;
    let bytes = 0;
    const walk = async (d: string, depth: number) => {
      if (depth > 8) return;
      const entries = await fsp.readdir(d, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (hidden(entry.name)) continue;
        const full = path.join(d, entry.name);
        if (entry.isDirectory()) await walk(full, depth + 1);
        else if (entry.isFile()) {
          const stat = await fsp.stat(full).catch(() => null);
          // Timelapse thumbnails go with their video.
          if (stat && !(root === LIBRARY_TIMELAPSES && /\.jpg$/i.test(entry.name))) files += 1;
          bytes += stat?.size ?? 0;
        }
      }
    };
    await walk(dir, 0);
    const fsStats = await fsp.statfs(dir).catch(() => null);
    folders.push({
      path: root,
      files,
      bytes,
      freeBytes: fsStats ? fsStats.bavail * fsStats.bsize : null,
      totalBytes: fsStats ? fsStats.blocks * fsStats.bsize : null,
    });
  }
  return { folders };
}

/** Save an upload under a library folder (print files only); returns the name it got. */
export async function saveUpload(input: unknown, name: string, source: NodeJS.ReadableStream & { truncated?: boolean }): Promise<string> {
  const { path: dir, file } = resolveLibraryPath(input);
  if (dir !== LIBRARY_PRINTS && !dir.startsWith(`${LIBRARY_PRINTS}/`)) throw new HttpError(400, `Print files can only be added under ${LIBRARY_PRINTS}`);
  const real = await realFile(dir, file);
  const saved = await freeName(real, name);
  const target = path.join(real, saved);
  const partial = `${target}${PARTIAL}`;
  try {
    await pipeline(source, fs.createWriteStream(partial, { flags: 'wx' }));
    if (source.truncated) throw Object.assign(new Error('too large'), { code: 'FST_REQ_FILE_TOO_LARGE' });
    await fsp.rename(partial, target);
  } catch (err) {
    await fsp.rm(partial, { force: true });
    throw err;
  }
  return saved;
}

/**
 * Every timelapse in the library, with its print and printer: the job's
 * printer, or else the printer its folder is named after.
 */
export async function libraryTimelapses(printers: { id: number; name: string }[]): Promise<LibraryTimelapse[]> {
  const folders = (await listLibrary(LIBRARY_TIMELAPSES)).filter((f) => f.isDirectory);
  const jobs = await db.all<{ id: number; printer_id: number | null; task: string | null; status: JobStatus; started_at: number; timelapse: string }>(
    'SELECT id, printer_id, task, status, started_at, timelapse FROM print_jobs WHERE timelapse LIKE ?',
    `${LIBRARY_LINK}%`,
  );
  const byPath = new Map(jobs.map((j) => [j.timelapse.slice(LIBRARY_LINK.length), j]));
  const byFolder = new Map(printers.map((p) => [safeName(p.name).toLowerCase(), p.id]));
  const out: LibraryTimelapse[] = [];
  for (const folder of folders) {
    const dir = joinPath(LIBRARY_TIMELAPSES, folder.name);
    const files = await listLibrary(dir).catch(() => []);
    const names = new Set(files.map((f) => f.name));
    for (const v of files) {
      if (v.isDirectory || mediaOf(v.name)?.kind !== 'video') continue;
      const p = joinPath(dir, v.name);
      const job = byPath.get(p);
      out.push({
        name: v.name,
        path: p,
        size: v.size,
        modifiedAt: v.modifiedAt,
        thumbnail: names.has(`${v.name}.jpg`) ? `${p}.jpg` : null,
        job: job ? { id: job.id, task: job.task, status: job.status, startedAt: job.started_at } : null,
        printerId: job?.printer_id ?? byFolder.get(folder.name.toLowerCase()) ?? null,
        folder: folder.name,
      });
    }
  }
  return out.sort((a, b) => (b.job?.startedAt ?? 0) - (a.job?.startedAt ?? 0) || (b.modifiedAt ?? '').localeCompare(a.modifiedAt ?? ''));
}
