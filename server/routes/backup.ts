import type { FastifyInstance } from 'fastify';
import type { BackupRestoreResult } from '../../shared/api.ts';
import { BACKUP } from '../../shared/forms.ts';
import { audit } from '../audit.ts';
import { SESSION_COOKIE } from '../auth.ts';
import { BackupError, backupFileName, createBackup, openBackup, passphraseProblem, restoreBackup } from '../backup.ts';
import { HttpError } from '../http-error.ts';

/** Key derivation is deliberately slow and memory-hungry: few calls per minute. */
const backupLimit = { rateLimit: { max: 5, timeWindow: '1 minute' } };
/**
 * A backup holds every account (with their decrypted second factors) and a
 * restore replaces them: like user administration, it needs a browser session,
 * never an API token (docs/API.md).
 */
const admin = { access: 'admin' as const, sessionOnly: true };

const PASSPHRASE_RULE = `The passphrase must be ${BACKUP.passphrase.minLength}–${BACKUP.passphrase.maxLength} characters`;

const exportBody = {
  type: 'object',
  required: ['passphrase'],
  additionalProperties: false,
  properties: {
    passphrase: { type: 'string', maxLength: BACKUP.passphrase.maxLength, errorMessage: PASSPHRASE_RULE },
    compress: { type: 'boolean' },
  },
};

/** Settings backups (admins): export to an encrypted file, restore from one. */
export async function backupRoutes(app: FastifyInstance) {
  app.post<{ Body: { passphrase: string; compress?: boolean } }>(
    '/api/backup/export',
    { config: { ...admin, ...backupLimit }, schema: { body: exportBody } },
    async (request, reply) => {
      const problem = passphraseProblem(request.body.passphrase);
      if (problem) return reply.code(400).send({ error: problem });
      const backup = await createBackup(request.body.passphrase, { compress: request.body.compress });
      await audit(request, { action: 'backup.export', detail: { ...backup.counts } });
      return reply
        .header('Content-Type', 'application/json; charset=utf-8')
        .header('Content-Disposition', `attachment; filename="${backupFileName(backup.createdAt)}"`)
        .send(backup.body);
    },
  );

  /**
   * Multipart: a `passphrase` field and the backup `file`. Replaces the data
   * and ends every session, this one included.
   */
  app.post('/api/backup/import', { config: { ...admin, ...backupLimit } }, async (request, reply): Promise<BackupRestoreResult> => {
    if (!request.isMultipart()) throw new HttpError(400, 'Send the backup file as multipart/form-data');
    let passphrase: string | null = null;
    let file: Buffer | null = null;
    try {
      for await (const part of request.parts({ limits: { fileSize: BACKUP.maxFileBytes } })) {
        if (part.type === 'file') {
          if (part.fieldname !== 'file' || file) {
            part.file.resume();
            throw new HttpError(400, 'Unexpected file field');
          }
          file = await part.toBuffer();
        } else if (part.fieldname === 'passphrase' && typeof part.value === 'string') {
          passphrase = part.value;
        }
      }
    } catch (err) {
      if ((err as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE') {
        throw new HttpError(413, `Backup file too large (max ${BACKUP.maxFileBytes / 1024 ** 2} MB)`);
      }
      throw err;
    }
    if (!file || file.length === 0) throw new HttpError(400, 'No backup file provided');
    if (!passphrase) throw new HttpError(400, 'Enter the backup passphrase');

    let opened;
    try {
      opened = await openBackup(file, passphrase);
    } catch (err) {
      if (err instanceof BackupError) await audit(request, { action: 'backup.import', outcome: 'failure', detail: { reason: err.reason } });
      throw err;
    }
    const safetyBackup = await restoreBackup(opened);
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    await audit(request, {
      action: 'backup.import',
      detail: { ...opened.counts, createdAt: opened.createdAt, schemaVersion: opened.schemaVersion, safetyBackup },
    });
    return { ok: true, counts: opened.counts, createdAt: opened.createdAt };
  });
}
