import type { FastifyRequest } from 'fastify';
import type { AuditRecord } from '../shared/api.ts';
import { config } from './config.ts';
import { db } from './db.ts';
import { log } from './log.ts';

/**
 * Security audit trail: who did what, from where. Stored in the database
 * (viewable in Settings) and mirrored to the structured log for external monitoring.
 */
export interface AuditEntry {
  action: string;
  outcome?: 'success' | 'failure' | 'blocked';
  detail?: Record<string, unknown>;
  /** Override the actor (e.g. a failed login has no session user). */
  username?: string | null;
}

/**
 * Records an entry. Never rejects: a failed write is logged (with the entry)
 * instead of failing the action being audited.
 */
export async function audit(request: FastifyRequest | null, entry: AuditEntry): Promise<void> {
  const user = request?.user ?? null;
  // Requests made with an API token say which one.
  const token = request?.apiToken;
  const detail = token ? { ...entry.detail, token: `${token.name} (#${token.id})` } : entry.detail;
  const row = {
    at: Date.now(),
    user_id: user?.id ?? null,
    username: entry.username !== undefined ? entry.username : (user?.username ?? null),
    ip: request?.ip ?? null,
    action: entry.action,
    outcome: entry.outcome ?? 'success',
    detail: detail ? JSON.stringify(detail) : null,
  };
  try {
    await db.run(
      'INSERT INTO audit_log (at, user_id, username, ip, action, outcome, detail) VALUES (?, ?, ?, ?, ?, ?, ?)',
      row.at, row.user_id, row.username, row.ip, row.action, row.outcome, row.detail,
    );
  } catch (err) {
    log.error({ err: (err as Error).message, audit: { ...row, detail } }, 'audit: could not store the entry');
  }
  const level = row.outcome === 'success' ? 'info' : 'warn';
  log[level]({ audit: { ...row, detail } }, `audit: ${row.action} (${row.outcome})`);
}

export async function recentAudit(limit = 300): Promise<AuditRecord[]> {
  const rows = await db.all<AuditRecord & { detail: string | null }>(
    'SELECT id, at, username, ip, action, outcome, detail FROM audit_log ORDER BY id DESC LIMIT ?',
    limit,
  );
  return rows.map((r) => ({ ...r, detail: r.detail ? JSON.parse(r.detail) : null }));
}

export async function pruneAudit() {
  await db.run('DELETE FROM audit_log WHERE at < ?', Date.now() - config.auditRetentionMs);
}
