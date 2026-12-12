import { PROJECT_FILE, projectName } from '../../shared/files.ts';
import { jobPrinting, objectId, skippedIds } from '../../shared/printer.ts';
import { HttpError } from '../http-error.ts';
import { safeRemotePath } from './ftps.ts';
import { readZipDirectory, readZipEntry, ZipError, type RangeSource } from './zip.ts';

/**
 * Skip objects: the object list of the running job, read from its .3mf.
 *
 * `Metadata/slice_info.config` lists, per sliced plate, every object with the
 * `identify_id` the printer expects in `skip_objects`. `Metadata/plate_N.png`
 * is the plate thumbnail and `Metadata/pick_N.png` a same-size "pick map"
 * where each object is painted in a flat color encoding its identify_id
 * (decoded in the browser, see web/src/lib/skip-objects.ts).
 */

export interface JobObject {
  id: number;
  name: string;
}

export interface SlicedFilament {
  /** Slicer filament number (1-based). */
  slot: number;
  material: string | null;
  /** #RRGGBB, or null. */
  color: string | null;
  usedG: number;
  usedM: number | null;
}

export interface SlicedPlate {
  index: number;
  objects: JobObject[];
  /** Slicer estimate in seconds, total filament weight, and what it was sliced for. */
  predictionS: number | null;
  weightG: number | null;
  printerModelId: string | null;
  nozzleDiameter: number | null;
  filaments: SlicedFilament[];
}

/** Where to look for the job's files on the printer (FTPS in production, fakes in tests). */
export interface JobFileStore {
  firstExisting(paths: string[]): Promise<{ path: string; size: number } | null>;
  readRange(path: string, start: number, length: number): Promise<Buffer>;
}

export interface LoadedJob {
  key: string;
  path: string;
  plate: number;
  objects: JobObject[];
  plateImage: Buffer | null;
  pickImage: Buffer | null;
}

const MAX_OBJECTS = 2000;
/**
 * Cap on `Metadata/slice_info.config` (real ones are a few KB; a plate at the
 * MAX_OBJECTS limit is ~150 KB). Parsing is linear, so this bounds memory.
 */
export const MAX_SLICE_INFO = 512 * 1024;
const MAX_IMAGE = 4 * 1024 * 1024;
/** Refuse absurd files outright: the archive is read by range, never downloaded whole. */
const MAX_ARCHIVE = 2 * 1024 * 1024 * 1024;

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export function decodeXmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, ref: string) => {
    if (ref[0] === '#') {
      const code = ref[1] === 'x' || ref[1] === 'X' ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[ref] ?? whole;
  });
}

const isNameChar = (c: number) =>
  (c >= 48 && c <= 58) /* 0-9 : */ ||
  (c >= 65 && c <= 90) ||
  (c >= 97 && c <= 122) ||
  c === 95 /* _ */ ||
  c === 45 /* - */ ||
  c === 46; /* . */
const isSpace = (ch: string) => /\s/.test(ch);

/**
 * `name="value"` / `name='value'` pairs of a tag, in one linear scan (a regex
 * like /([\w:.-]+)\s*=/ backtracks quadratically on long runs of name characters).
 */
export function attributes(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  const n = tag.length;
  // Once a quote has no closing match, no later one of that kind has one either.
  const unclosed = { '"': false, "'": false };
  let i = 0;
  while (i < n) {
    if (!isNameChar(tag.charCodeAt(i))) {
      i++;
      continue;
    }
    const start = i;
    while (i < n && isNameChar(tag.charCodeAt(i))) i++;
    const name = tag.slice(start, i);
    let j = i;
    while (j < n && isSpace(tag[j])) j++;
    if (tag[j] !== '=') continue;
    j++;
    while (j < n && isSpace(tag[j])) j++;
    const q = tag[j];
    if (q !== '"' && q !== "'") {
      i = j;
      continue;
    }
    const end = unclosed[q] ? -1 : tag.indexOf(q, j + 1);
    if (end < 0) {
      unclosed[q] = true;
      i = j + 1;
      continue;
    }
    out[name] = decodeXmlEntities(tag.slice(j + 1, end));
    i = end + 1;
  }
  return out;
}

/**
 * XML comments removed in one linear scan. Each comment becomes a space, so
 * removing one never joins its neighbours into a new "<!--" (as in
 * "<!<!---->--"): what is left is exactly the text outside comments. Comments
 * don't nest — the first "-->" closes — and an unterminated "<!--" comments out
 * the rest of the document. A stray "-->" outside a comment is plain text.
 */
export function stripXmlComments(xml: string): string {
  let out = '';
  let pos = 0;
  for (;;) {
    const open = xml.indexOf('<!--', pos);
    if (open < 0) return out + xml.slice(pos);
    out += xml.slice(pos, open) + ' ';
    const close = xml.indexOf('-->', open + 4);
    if (close < 0) return out;
    pos = close + 3;
  }
}

/** Index just after `<name` at `from` when it is that tag (not `<nameX`), else -1. */
function tagStart(xml: string, name: string, from: number): number {
  for (;;) {
    const at = xml.indexOf(`<${name}`, from);
    if (at < 0) return -1;
    const after = at + name.length + 1;
    const c = xml.charCodeAt(after);
    // Same boundary as /<name\b/: the next character is not a word character.
    const word = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
    if (!word) return after;
    from = after;
  }
}

/** Attribute text of every `<name ...>` / `<name .../>` tag, scanned linearly. */
function* tags(xml: string, name: string): Generator<string> {
  let pos = 0;
  for (;;) {
    const start = tagStart(xml, name, pos);
    if (start < 0) return;
    const gt = xml.indexOf('>', start);
    if (gt < 0) return; // unterminated tag: no later tag can end either
    const attrs = xml.slice(start, gt);
    yield attrs.endsWith('/') ? attrs.slice(0, -1) : attrs;
    pos = gt + 1;
  }
}

/** Content of every `<plate ...>...</plate>` element, scanned linearly. */
function* plateBodies(xml: string): Generator<string> {
  let pos = 0;
  for (;;) {
    const start = tagStart(xml, 'plate', pos);
    if (start < 0) return;
    const gt = xml.indexOf('>', start);
    if (gt < 0) return;
    const close = xml.indexOf('</plate>', gt + 1);
    if (close < 0) return; // unclosed plate: no later plate can close either
    yield xml.slice(gt + 1, close);
    pos = close + '</plate>'.length;
  }
}

/** A finite number >= 0, or null. */
function positive(v: string | undefined): number | null {
  const n = Number(v);
  return v !== undefined && v.trim() !== '' && Number.isFinite(n) && n >= 0 ? n : null;
}

const text = (v: string | undefined, max: number) => (v?.trim() ? v.trim().slice(0, max) : null);

/** "#RRGGBB" or "#RRGGBBAA" → "#RRGGBB" (upper case). */
export function hexColor(v: unknown): string | null {
  const m = /^#?([0-9a-f]{6})(?:[0-9a-f]{2})?$/i.exec(typeof v === 'string' ? v.trim() : '');
  return m ? `#${m[1].toUpperCase()}` : null;
}

/** Parse `Metadata/slice_info.config` (Bambu Studio / OrcaSlicer). */
export function parseSliceInfo(xml: string): SlicedPlate[] {
  const plates: SlicedPlate[] = [];
  for (const inner of plateBodies(stripXmlComments(xml))) {
    const meta = new Map<string, string>();
    for (const tag of tags(inner, 'metadata')) {
      const a = attributes(tag);
      if (a.key && !meta.has(a.key)) meta.set(a.key, a.value ?? '');
    }
    const index = Number(meta.get('index'));
    const objects: JobObject[] = [];
    const seen = new Set<number>();
    for (const tag of tags(inner, 'object')) {
      const a = attributes(tag);
      const id = objectId(a.identify_id);
      if (id === null || seen.has(id) || objects.length >= MAX_OBJECTS) continue;
      seen.add(id);
      objects.push({ id, name: (a.name ?? '').trim().slice(0, 200) || `Object ${id}` });
    }
    const filaments: SlicedFilament[] = [];
    for (const tag of tags(inner, 'filament')) {
      const a = attributes(tag);
      const slot = Number(a.id);
      if (!Number.isInteger(slot) || slot < 1 || slot > 64 || filaments.some((x) => x.slot === slot)) continue;
      filaments.push({
        slot,
        material: text(a.type, 32),
        color: hexColor(a.color),
        usedG: positive(a.used_g) ?? 0,
        usedM: positive(a.used_m),
      });
    }
    filaments.sort((a, b) => a.slot - b.slot);
    const prediction = positive(meta.get('prediction'));
    // "0.4" (or "0.4,0.4" on two-nozzle printers: the first one).
    const nozzle = positive(meta.get('nozzle_diameters')?.split(/[,;\s]/)[0]);
    plates.push({
      index: Number.isInteger(index) && index > 0 ? index : plates.length + 1,
      objects,
      predictionS: prediction === null ? null : Math.round(prediction),
      weightG: positive(meta.get('weight')),
      printerModelId: text(meta.get('printer_model_id'), 32),
      nozzleDiameter: nozzle !== null && nozzle < 5 ? nozzle : null,
      filaments,
    });
  }
  return plates;
}

/** Plate number from `gcode_file` / `param`, e.g. "/data/Metadata/plate_2.gcode". */
export function plateFromGcodeFile(gcodeFile: unknown): number | null {
  const m = /plate_(\d{1,3})\.gcode$/i.exec(typeof gcodeFile === 'string' ? gcodeFile : '');
  return m ? Number(m[1]) : null;
}

/**
 * Candidate locations of the running job's .3mf on the printer's storage.
 * `gcode_file` holds the archive path for some prints ("/sdcard/cache/x.3mf",
 * "ftp:///x.3mf"); otherwise the file is named after `subtask_name` — Bambu
 * Studio / Handy put it in /cache as `<name>.gcode.3mf`, this app prints from
 * wherever the user browsed (usually / or /cache).
 */
export function candidatePaths(state: Record<string, any>): string[] {
  const out: string[] = [];
  const add = (p: string) => {
    let safe: string;
    try {
      safe = safeRemotePath(p);
    } catch {
      return; // a name that would escape the storage root is no candidate
    }
    if (PROJECT_FILE.test(safe) && !out.includes(safe)) out.push(safe);
  };
  const gcodeFile = typeof state.gcode_file === 'string' ? state.gcode_file.trim() : '';
  if (PROJECT_FILE.test(gcodeFile)) {
    const p = gcodeFile.replace(/^(?:ftp|file):\/\//i, '').replace(/^\/(?:mnt\/)?sdcard(?=\/)/i, '');
    add(p);
    // Some firmwares report a bare file name: it lives in /cache or at the root.
    if (!p.includes('/')) for (const dir of ['/cache', '']) add(`${dir}/${p}`);
  }
  const name = typeof state.subtask_name === 'string' ? state.subtask_name.trim() : '';
  if (name && !/[/\\]/.test(name) && name.length <= 200) {
    const base = projectName(name);
    for (const dir of ['/cache', '', '/model']) {
      for (const ext of ['.gcode.3mf', '.3mf']) add(`${dir}/${base}${ext}`);
    }
  }
  return out;
}


/** Identity of the current job, used as cache key (no FTPS round trip). */
function jobKey(state: Record<string, any>) {
  return JSON.stringify([state.subtask_name ?? '', state.gcode_file ?? '', state.task_id ?? '', state.subtask_id ?? '']);
}

/** Read the object list and plate images of the job described by `state`. */
export async function loadJob(store: JobFileStore, state: Record<string, any>): Promise<LoadedJob> {
  const candidates = candidatePaths(state);
  if (!candidates.length) throw new HttpError(404, 'The printer does not report which file it is printing');
  const found = await store.firstExisting(candidates);
  if (!found) {
    throw new HttpError(
      404,
      `Couldn't find the job's .3mf on the printer (tried ${candidates.join(', ')}). ` +
        'Skipping objects needs the sliced project file to still be on its storage.',
    );
  }
  if (found.size > MAX_ARCHIVE) throw new HttpError(413, 'The project file is too large');

  const src: RangeSource = { size: found.size, read: (start, length) => store.readRange(found.path, start, length) };
  try {
    const entries = await readZipDirectory(src);
    const sliceInfo = entries.get('Metadata/slice_info.config');
    if (!sliceInfo) throw new HttpError(422, `${found.path} is not a sliced project (no slice_info.config)`);
    const plates = parseSliceInfo((await readZipEntry(src, sliceInfo, MAX_SLICE_INFO)).toString('utf8'));
    if (!plates.length) throw new HttpError(422, `${found.path} contains no sliced plate`);

    // The printer reports the plate it prints; exported single-plate files keep the original number.
    const wanted = plateFromGcodeFile(state.gcode_file);
    const plate = plates.find((p) => p.index === wanted) ?? (plates.length === 1 || wanted === null ? plates[0] : null);
    if (!plate) throw new HttpError(422, `Plate ${wanted} not found in ${found.path}`);
    if (!plate.objects.length) throw new HttpError(422, 'This plate has no objects that can be skipped');

    const image = async (name: string) => {
      const entry = entries.get(name);
      if (!entry) return null;
      try {
        return await readZipEntry(src, entry, MAX_IMAGE);
      } catch (err) {
        if (err instanceof ZipError) return null;
        throw err;
      }
    };
    const plateImage = await image(`Metadata/plate_${plate.index}.png`);
    const pickImage = await image(`Metadata/pick_${plate.index}.png`);
    return { key: jobKey(state), path: found.path, plate: plate.index, objects: plate.objects, plateImage, pickImage };
  } catch (err) {
    if (err instanceof ZipError) throw new HttpError(422, `${found.path}: ${err.message}`);
    throw err;
  }
}

/**
 * Cache of a printer's parsed job (a few KB of XML-derived data plus two small
 * PNGs). Concurrent requests share one load; a different job replaces it.
 */
export class JobObjectsCache {
  private entry: { key: string; job?: LoadedJob; pending?: Promise<LoadedJob> } | null = null;
  private store: JobFileStore;

  constructor(store: JobFileStore) {
    this.store = store;
  }

  /** Cached objects of the current job, or null if not loaded (sync, for command validation). */
  peek(state: Record<string, any>): LoadedJob | null {
    return this.entry?.job && this.entry.key === jobKey(state) ? this.entry.job : null;
  }

  get(state: Record<string, any>, refresh = false): Promise<LoadedJob> {
    const key = jobKey(state);
    if (!jobPrinting(state.gcode_state)) {
      this.entry = null;
      return Promise.reject(new HttpError(409, 'No print is running'));
    }
    if (this.entry && this.entry.key === key && !refresh) {
      if (this.entry.job) return Promise.resolve(this.entry.job);
      if (this.entry.pending) return this.entry.pending;
    }
    const pending = loadJob(this.store, state);
    const slot = { key, pending };
    this.entry = slot;
    pending.then(
      (job) => {
        if (this.entry === slot) this.entry = { key, job };
      },
      () => {
        if (this.entry === slot) this.entry = null;
      },
    );
    return pending;
  }
}

/**
 * Ids to send in `skip_objects`: a print must be in progress and, when the
 * job's object list is known, the ids must come from it. Duplicates and
 * already-skipped ids are dropped.
 */
export function skippableIds(requested: number[], state: Record<string, any>, known: JobObject[] | null): number[] {
  if (!jobPrinting(state.gcode_state)) {
    throw new HttpError(400, 'Objects can only be skipped while a print is running or paused');
  }
  const ids = [...new Set(requested)];
  if (known) {
    const valid = new Set(known.map((o) => o.id));
    const unknown = ids.find((id) => !valid.has(id));
    if (unknown !== undefined) throw new HttpError(400, `Object ${unknown} is not part of the current print`);
  }
  const already = new Set(skippedIds(state));
  const fresh = ids.filter((id) => !already.has(id));
  if (!fresh.length) throw new HttpError(400, 'These objects are already skipped');
  return fresh;
}

/** Audit detail: ids with their names when the object list is known. */
export function describeSkipped(ids: number[], known: JobObject[] | null) {
  const names = new Map((known ?? []).map((o) => [o.id, o.name]));
  return ids.map((id) => ({ id, name: names.get(id) ?? null }));
}
