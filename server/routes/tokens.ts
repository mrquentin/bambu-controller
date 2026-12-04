import type { FastifyInstance } from 'fastify';
import { ROLES, hasRole, type ApiTokenInfo, type CreatedApiToken, type Role } from '../../shared/api.ts';
import { API_TOKEN } from '../../shared/forms.ts';
import { countApiTokens, createApiToken, deleteApiToken, getApiToken, listApiTokens } from '../api-tokens.ts';
import { audit } from '../audit.ts';
import { idParams, type IdParams } from '../validation.ts';

interface NewTokenBody {
  name: string;
  role?: Role;
  /** Lifetime in days (API_TOKEN.expiryDays); null or absent: no expiry. */
  days?: number | null;
}

const newTokenBody = {
  type: 'object',
  required: ['name'],
  additionalProperties: false,
  properties: {
    name: {
      type: 'string',
      minLength: 1,
      maxLength: API_TOKEN.name.maxLength,
      errorMessage: `Name must be 1–${API_TOKEN.name.maxLength} characters`,
    },
    role: { type: 'string', enum: ROLES, errorMessage: `Role must be one of: ${ROLES.join(', ')}` },
    days: {
      type: ['integer', 'null'],
      enum: [...API_TOKEN.expiryDays, null],
      errorMessage: `Expiry must be one of: ${API_TOKEN.expiryDays.join(', ')} days, or null for none`,
    },
  },
};

/**
 * Personal API tokens. Managing them needs a browser session (`sessionOnly`):
 * a token can't create, list or revoke tokens.
 */
const ownAccount = { access: 'viewer' as const, sessionOnly: true };

export async function tokenRoutes(app: FastifyInstance) {
  app.get('/api/tokens', { config: ownAccount }, async (request): Promise<ApiTokenInfo[]> => await listApiTokens(request.user!.id));

  /** Every account's tokens. */
  app.get('/api/tokens/all', { config: { ...ownAccount, access: 'admin' } }, async (): Promise<ApiTokenInfo[]> => await listApiTokens(null));

  app.post<{ Body: NewTokenBody }>(
    '/api/tokens',
    { config: ownAccount, schema: { body: newTokenBody } },
    async (request, reply): Promise<CreatedApiToken | void> => {
      const user = request.user!;
      const name = request.body.name.trim();
      if (!name) return reply.code(400).send({ error: `Name must be 1–${API_TOKEN.name.maxLength} characters` });
      const role = request.body.role ?? 'viewer';
      if (!hasRole(user, role)) return reply.code(403).send({ error: "A token can't have a higher role than your account" });
      if (await countApiTokens(user.id) >= API_TOKEN.maxPerUser) {
        return reply.code(409).send({ error: `At most ${API_TOKEN.maxPerUser} tokens per account: revoke one first` });
      }
      const days = request.body.days ?? null;
      const created = await createApiToken(user.id, name, role, days === null ? null : Date.now() + days * 86_400_000);
      await audit(request, { action: 'token.create', detail: { id: created.info.id, name, role, days } });
      return created;
    },
  );

  /** The owner revokes their token; an admin can revoke anyone's. */
  app.delete<{ Params: IdParams }>('/api/tokens/:id', { config: ownAccount, schema: { params: idParams } }, async (request, reply) => {
    const user = request.user!;
    const found = await getApiToken(Number(request.params.id));
    // Someone else's token is "not found" to non-admins: ids reveal nothing.
    if (!found || (found.userId !== user.id && !hasRole(user, 'admin'))) return reply.code(404).send({ error: 'Token not found' });
    await deleteApiToken(found.info.id);
    await audit(request, {
      action: 'token.revoke',
      detail: { id: found.info.id, name: found.info.name, ...(found.userId !== user.id ? { target: found.info.username } : {}) },
    });
    return { ok: true };
  });
}
