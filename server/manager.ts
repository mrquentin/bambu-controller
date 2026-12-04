import { EventEmitter } from 'node:events';
import { CameraHub } from './bambu/camera.ts';
import { PrinterFtps } from './bambu/ftps.ts';
import { JobObjectsCache } from './bambu/job-objects.ts';
import { ProjectCache } from './bambu/project.ts';
import { cameraKindFor } from './bambu/models.ts';
import { PrinterConnection } from './bambu/printer.ts';
import { db, type PrinterRow } from './db.ts';
import { history } from './history.ts';
import { JobUsage } from './job-usage.ts';
import { log } from './log.ts';
import { TrayWatcher } from './spools.ts';
import { notifyPrinterEvent } from './notify.ts';
import { decrypt, encrypt, isEncrypted } from './secrets.ts';

/**
 * A configured printer and its live clients. They all read the printer's
 * settings from `connection.row`, so an edit only has to replace that row.
 */
export interface ManagedPrinter {
  connection: PrinterConnection;
  camera: CameraHub;
  ftps: PrinterFtps;
  /** Objects of the running print (skip objects). */
  jobObjects: JobObjectsCache;
  /** Projects opened for the print preview. */
  projects: ProjectCache;
}

export type PrinterInput = Omit<PrinterRow, 'id' | 'created_at'>;

/** Rows are stored with the access code encrypted; in memory it is decrypted. */
function decrypted(row: PrinterRow): PrinterRow {
  return { ...row, access_code: decrypt(row.access_code) };
}

/** What the manager announces, for integrations that follow the printer list (MQTT bridge). */
export interface PrinterManagerEvents {
  /** A printer was connected (startup, created, or reloaded after a restore). */
  added: [ManagedPrinter];
  /** A printer's settings were edited; `previous` is its row before the edit. */
  updated: [ManagedPrinter, PrinterRow];
  /** A printer was deleted by a user. */
  removed: [PrinterRow];
  /** Every printer was reconnected from a replaced database (backup restore). */
  reloaded: [];
}

/** Keeps a live connection, camera hub and FTPS client for every configured printer. */
class PrinterManager extends EventEmitter<PrinterManagerEvents> {
  private printers = new Map<number, ManagedPrinter>();

  async init() {
    // One-time migration: encrypt access codes stored in plain text by earlier versions.
    const plain = await db.all<{ id: number; access_code: string }>('SELECT id, access_code FROM printers');
    for (const r of plain.filter((r) => !isEncrypted(r.access_code))) {
      await db.run('UPDATE printers SET access_code = ? WHERE id = ?', encrypt(r.access_code), r.id);
    }
    await history.closeOrphans();
    const rows = await db.all<PrinterRow>('SELECT * FROM printers ORDER BY name');
    for (const row of rows) await this.add(decrypted(row));
  }

  private async add(row: PrinterRow) {
    const connection = new PrinterConnection(row);
    const camera = new CameraHub(() => ({ ...connection.row, kind: cameraKindFor(connection.row.model, connection.row.camera) }));
    const ftps = new PrinterFtps(() => connection.row);
    this.printers.set(row.id, { connection, camera, ftps, jobObjects: new JobObjectsCache(ftps), projects: new ProjectCache(ftps) });
    // Its open job is loaded before the first report can arrive.
    await history.watch(connection);
    connection.on('event', (event) => void notifyPrinterEvent(connection.row, event));
    connection.on('update', () => {
      jobUsage.observe(connection.row.id, connection.state);
      trayWatcher.observe(connection.row.id, connection.state);
    });
    // (Stopped connections send no more reports: this listener goes with them.)
    connection.start();
    this.emit('added', this.printers.get(row.id)!);
  }

  get(id: number) {
    return this.printers.get(id);
  }

  all() {
    return [...this.printers.values()].sort((a, b) => a.connection.row.name.localeCompare(b.connection.row.name));
  }

  async create(input: PrinterInput): Promise<PrinterRow> {
    const stored = await db.get<PrinterRow>(
      'INSERT INTO printers (name, model, serial, ip, access_code, camera, tls_verify, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *',
      input.name,
      input.model,
      input.serial,
      input.ip,
      encrypt(input.access_code),
      input.camera,
      input.tls_verify,
      Date.now(),
    );
    const row = decrypted(stored!);
    await this.add(row);
    return row;
  }

  async update(managed: ManagedPrinter, input: PrinterInput) {
    const id = managed.connection.row.id;
    const previous = managed.connection.row;
    const stored = await db.get<PrinterRow>(
      'UPDATE printers SET name = ?, model = ?, serial = ?, ip = ?, access_code = ?, camera = ?, tls_verify = ? WHERE id = ? RETURNING *',
      input.name,
      input.model,
      input.serial,
      input.ip,
      encrypt(input.access_code),
      input.camera,
      input.tls_verify,
      id,
    );
    if (!stored) return;
    managed.connection.update(decrypted(stored));
    managed.camera.restart();
    this.emit('updated', managed, previous);
  }

  async remove(managed: ManagedPrinter) {
    const id = managed.connection.row.id;
    this.printers.delete(id);
    // The open job is closed (as interrupted) before the row goes and detaches it.
    await this.close(managed, { removed: true });
    await db.run('DELETE FROM printers WHERE id = ?', id);
    this.emit('removed', managed.connection.row);
  }

  /** Disconnects every printer; resolves once their open jobs' progress is written. */
  async shutdown() {
    const all = [...this.printers.values()];
    this.printers.clear();
    await Promise.all(all.map((managed) => this.close(managed)));
    jobUsage.stop();
  }

  /**
   * Reconnect every printer from the database after it was replaced
   * underneath (backup restore). Call `shutdown` before replacing it, so open
   * jobs flush their progress to the old rows, not to the restored ones.
   */
  async reload() {
    await this.shutdown();
    await this.init();
    this.emit('reloaded');
  }

  private async close({ connection, camera }: ManagedPrinter, options: { removed?: boolean } = {}) {
    trayWatcher.forget(connection.row.id);
    // Stops listening at once (before stop() reports the disconnection); the writes follow.
    const flushed = history.unwatch(connection.row.id, options);
    connection.stop();
    connection.removeAllListeners('event');
    camera.close();
    await flushed;
  }
}

export const manager = new PrinterManager();

/** Filament used, costs and timelapses of the jobs the history records. */
export const jobUsage = new JobUsage((id) => {
  const managed = manager.get(id);
  return managed && { row: managed.connection.row, state: managed.connection.state, files: managed.ftps };
});
jobUsage.follow(history);

/** Links filament loaded in the AMS to its spool in the inventory. */
export const trayWatcher = new TrayWatcher((err) => log.warn({ err: err.message }, 'filament: could not link a loaded spool'));
