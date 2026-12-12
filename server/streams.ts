import type { FastifyRequest } from 'fastify';
import { hasRole, type SessionUser } from '../shared/api.ts';
import { userFromApiToken } from './api-tokens.ts';
import { getUser, requiredRole, SESSION_COOKIE, userFromToken } from './auth.ts';

/**
 * Long-lived responses (live state over SSE, the camera, media playback) are
 * authenticated once, when they open, and then run until the client leaves.
 * Each one is registered here with the credential that opened it, and that
 * credential is checked again every STREAM_RECHECK_MS: a stream ends when its
 * session or API token was revoked or expired, its account was deleted, or its
 * role no longer allows the route.
 */

/** How often open streams check their credential again. */
export const STREAM_RECHECK_MS = 15_000;

interface OpenStream {
  /** The user the stream's credential gives now; null when it gives none. */
  currentUser: () => Promise<SessionUser | null>;
  request: FastifyRequest;
  close: () => void;
}

const open = new Set<OpenStream>();

/** `Authorization: Bearer <token>` → the token (app.ts checked its form already). */
const bearerOf = (request: FastifyRequest) => String(request.headers.authorization ?? '').trim().split(/\s+/)[1] ?? '';

function credentialOf(request: FastifyRequest): () => Promise<SessionUser | null> {
  if (request.apiToken) {
    const token = bearerOf(request);
    return async () => (await userFromApiToken(token, request.ip))?.user ?? null;
  }
  if (request.proxyAuth) {
    // The proxy named the user when the stream opened; its account must still exist, with its access.
    const id = request.user!.id;
    return async () => {
      const row = await getUser(id);
      return row && row.access_revoked_at === null ? { id: row.id, username: row.username, role: row.role, email: row.email } : null;
    };
  }
  const token = request.cookies[SESSION_COOKIE];
  return () => userFromToken(token);
}

/**
 * Register a hijacked response of a signed-in route; `close` ends it. Returns
 * the function that unregisters it, to call when it ends on its own.
 */
export function trackStream(request: FastifyRequest, close: () => void): () => void {
  const stream: OpenStream = { currentUser: credentialOf(request), request, close };
  open.add(stream);
  return () => open.delete(stream);
}

/** The route's own access rules (requireAuth), against the credential as it is now. */
async function stillAllowed(stream: OpenStream): Promise<boolean> {
  const user = await stream.currentUser();
  if (!user) return false;
  const { method, routeOptions } = stream.request;
  if (user.twoFactorSetupRequired && !routeOptions.config.twoFactorSetup) return false;
  return hasRole(user, requiredRole(method, routeOptions.config.access));
}

/** Check every open stream's credential and end those it no longer allows. */
export async function recheckStreams() {
  for (const stream of [...open]) {
    let allowed: boolean;
    try {
      allowed = await stillAllowed(stream);
    } catch (err) {
      // A database hiccup: keep the stream and check again next time.
      stream.request.log.warn({ err }, 'stream credential check failed');
      continue;
    }
    if (allowed || !open.has(stream)) continue;
    open.delete(stream);
    stream.request.log.info({ url: stream.request.url }, 'stream closed: its credential no longer allows it');
    stream.close();
  }
}

/** Number of registered streams (tests). */
export const openStreamCount = () => open.size;

setInterval(() => void recheckStreams(), STREAM_RECHECK_MS).unref();
