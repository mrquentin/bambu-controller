import fs from 'node:fs';
import path from 'node:path';
import fastifyCookie from '@fastify/cookie';
import fastifyMultipart from '@fastify/multipart';
import fastifyRateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import Fastify from 'fastify';
import { apiTokenBlockedFor, recordApiTokenFailure, userFromApiToken } from './api-tokens.ts';
import { audit } from './audit.ts';
import { SESSION_COOKIE, requireAuth, userFromToken } from './auth.ts';
import { config } from './config.ts';
import { HttpError } from './http-error.ts';
import { log } from './log.ts';
import { authenticateByProxy, proxyRefusesBearer } from './proxy-auth.ts';
import { accountRoutes, authRoutes } from './routes/auth.ts';
import { backupRoutes } from './routes/backup.ts';
import { channelRoutes } from './routes/channels.ts';
import { controlRoutes } from './routes/control.ts';
import { filamentRoutes } from './routes/filament.ts';
import { MAX_UPLOAD_BYTES, fileRoutes } from './routes/files.ts';
import { historyRoutes } from './routes/history.ts';
import { integrationRoutes } from './routes/integrations.ts';
import { jobRoutes } from './routes/job.ts';
import { libraryRoutes } from './routes/library.ts';
import { mediaRoutes } from './routes/media.ts';
import { printerRoutes } from './routes/printers.ts';
import { pushRoutes } from './routes/push.ts';
import { signInAccountRoutes, signInRoutes } from './routes/sign-in.ts';
import { tokenRoutes } from './routes/tokens.ts';
import { initLibrary } from './library.ts';
import { keyExchangeOptions } from './tls-groups.ts';
import { ajvOptions, formatValidationError } from './validation.ts';

/** The versioned API (docs/API.md): `/api/v1/<path>` serves the same routes as `/api/<path>`. */
export const API_V1 = '/api/v1';

/** Prometheus' conventional path, served by `/api/metrics`. */
const METRICS_PATH = '/metrics';

/** `/api/v1/printers?x` → `/api/printers?x`, `/metrics` → `/api/metrics`; anything else unchanged. */
export function rewriteVersionedUrl(url: string): string {
  if (url === METRICS_PATH || url.startsWith(`${METRICS_PATH}?`)) return `/api${url}`;
  if (!url.startsWith(API_V1)) return url;
  const rest = url.slice(API_V1.length);
  return rest === '' || rest[0] === '/' || rest[0] === '?' ? `/api${rest}` : url;
}

/**
 * An API request: decided on the route that matched, not on the raw URL. The
 * router decodes the path (`/%61pi/auth/login` runs the `/api/auth/login`
 * handler), so a test of the raw URL could be skipped by encoding it, and with
 * it the rate limits, authentication and the CSRF check. Requests that match
 * no route fall back to the URL (they only get a 404).
 */
export function isApiRequest(request: { url: string; routeOptions: { url?: string } }): boolean {
  const route = request.routeOptions.url;
  return route !== undefined ? route.startsWith('/api/') : request.url.startsWith('/api/');
}

/** A trusted reverse proxy named a user who may not come in. */
const PROXY_REFUSED = "Your account isn't allowed in: ask an administrator";

/** Trust the nearest `hops` proxies' X-Forwarded-For entries (hop 0 is the TCP peer). */
const trustHops = (hops: number) => (_address: string, hop: number) => hop < hops;

/** `Authorization: Bearer <token>` → the token; undefined without that header, '' when malformed. */
function bearerToken(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const [scheme, token, extra] = header.trim().split(/\s+/);
  if (scheme?.toLowerCase() !== 'bearer') return undefined;
  return token && !extra ? token : '';
}

/** Build the Fastify app (routes, security hooks, static UI) without listening. */
export async function buildApp() {
  initLibrary();
  const https =
    config.tlsCertFile && config.tlsKeyFile
      ? { cert: fs.readFileSync(config.tlsCertFile), key: fs.readFileSync(config.tlsKeyFile), minVersion: 'TLSv1.2' as const, ...keyExchangeOptions() }
      : null;

  const app = Fastify({
    ...(https ? { https } : {}),
    loggerInstance: log,
    // A hop count trusts that many proxies in front of the app (Fastify's own
    // number support, as a function for its types).
    trustProxy: typeof config.trustProxy === 'number' ? trustHops(config.trustProxy) : config.trustProxy,
    bodyLimit: 1024 * 1024,
    keepAliveTimeout: 10_000,
    requestTimeout: 0, // streams (camera, SSE, video) are long-lived by design
    ajv: ajvOptions,
    schemaErrorFormatter: formatValidationError,
    // Routes are declared once, under /api; the versioned prefix maps onto them
    // before routing, so every hook (auth, CSRF, rate limit) sees /api/... paths.
    rewriteUrl: (req) => rewriteVersionedUrl(req.url ?? '/'),
  });

  /**
   * Content Security Policy. Everything is same-origin; Svelte sets inline
   * `style` attributes, hence 'unsafe-inline' for styles only (no inline scripts).
   */
  const CSP = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "connect-src 'self'",
    "font-src 'self'",
    "manifest-src 'self'",
    "worker-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    ...(config.cookieSecure ? ['upgrade-insecure-requests'] : []),
  ].join('; ');

  const SECURITY_HEADERS: Record<string, string> = {
    'Content-Security-Policy': CSP,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()',
    ...(config.cookieSecure ? { 'Strict-Transport-Security': 'max-age=31536000; includeSubDomains' } : {}),
  };

  await app.register(fastifyCookie);
  await app.register(fastifyMultipart, {
    limits: { files: 1, fields: 5, fieldSize: 1024, parts: 6, fileSize: MAX_UPLOAD_BYTES },
  });
  await app.register(fastifyRateLimit, {
    max: config.rateLimitPerMinute,
    timeWindow: '1 minute',
    // Static assets are cheap and cached; only throttle the API.
    allowList: (request) => !isApiRequest(request),
    onExceeded: (request) => app.log.warn({ ip: request.ip, url: request.url }, 'rate limit exceeded'),
  });

  app.decorateRequest('user', null);
  app.decorateRequest('apiToken', null);
  app.decorateRequest('proxyAuth', false);
  app.addHook('onRequest', async (request, reply) => {
    // Set on the raw response so hijacked streaming responses (SSE, camera,
    // video) carry the same headers.
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) reply.raw.setHeader(name, value);
    if (!isApiRequest(request)) return;
    reply.raw.setHeader('Cache-Control', 'no-store');

    // An Authorization header means a script or integration: the token alone
    // decides, a session cookie sent along is ignored.
    const bearer = bearerToken(request.headers.authorization);
    if (bearer === undefined) {
      // A trusted reverse proxy's header (AUTH_PROXY_HEADER) wins over the session
      // cookie, and so does its refusal: no fallback to a cookie sent along.
      const proxied = await authenticateByProxy(request);
      if (proxied === 'refused') return reply.code(403).send({ error: PROXY_REFUSED });
      if (proxied === 'none') request.user = await userFromToken(request.cookies[SESSION_COOKIE]);
      return;
    }
    if (await proxyRefusesBearer(request)) return reply.code(403).send({ error: PROXY_REFUSED });
    const blocked = apiTokenBlockedFor(request.ip);
    if (blocked > 0) {
      reply.header('Retry-After', String(Math.ceil(blocked / 1000)));
      return reply.code(429).send({ error: `Too many invalid API tokens. Try again in ${Math.ceil(blocked / 60_000)} min.` });
    }
    const found = bearer ? await userFromApiToken(bearer, request.ip) : null;
    if (!found) {
      if (recordApiTokenFailure(request.ip)) {
        await audit(request, { action: 'auth.token', outcome: 'blocked', username: null, detail: { lockout: true } });
      }
      reply.header('WWW-Authenticate', 'Bearer error="invalid_token"');
      return reply.code(401).send({ error: 'Invalid or expired API token' });
    }
    request.user = found.user;
    request.apiToken = found.token;
  });

  // State-changing API calls must be JSON or multipart and carry a custom header:
  // browsers can't send those cross-site without a CORS preflight (which is never
  // granted), and session cookies are SameSite=Strict — together this closes CSRF.
  // Requests authenticated by an API token skip the header: a browser never
  // attaches the Authorization header by itself, so they can't be forged.
  app.addHook('preValidation', async (request, reply) => {
    if (!isApiRequest(request) || ['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return;
    const type = request.headers['content-type'] ?? '';
    const hasBody = Number(request.headers['content-length'] ?? 0) > 0 || request.headers['transfer-encoding'];
    if (hasBody && !type.startsWith('application/json') && !type.startsWith('multipart/form-data')) {
      return reply.code(415).send({ error: 'Unsupported content type' });
    }
    if (!request.headers['x-requested-with'] && !request.apiToken) {
      return reply.code(403).send({ error: 'Missing X-Requested-With header' });
    }
  });

  // Don't leak internals: unexpected failures get a generic message, details go to the log.
  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    const status = error.statusCode && error.statusCode >= 400 ? error.statusCode : 500;
    if (status >= 500 && !(error instanceof HttpError)) {
      request.log.error({ err: error }, 'request failed');
      return reply.code(status).send({ error: 'Internal server error' });
    }
    if (status >= 500) request.log.warn({ err: error }, 'request failed');
    return reply.code(status).send({ error: error.message });
  });

  // Unauthenticated liveness probe (used by the Docker HEALTHCHECK).
  app.get('/api/health', { config: { rateLimit: false } }, async () => ({ ok: true, version: config.version }));

  await app.register(authRoutes);
  await app.register(signInRoutes);
  await app.register(async (signedIn) => {
    // Before validation, so anonymous callers get 401 rather than a schema error.
    signedIn.addHook('preValidation', requireAuth);
    await signedIn.register(accountRoutes);
    await signedIn.register(signInAccountRoutes);
    await signedIn.register(tokenRoutes);
    await signedIn.register(printerRoutes);
    await signedIn.register(controlRoutes);
    await signedIn.register(fileRoutes);
    await signedIn.register(libraryRoutes);
    await signedIn.register(mediaRoutes);
    await signedIn.register(historyRoutes);
    await signedIn.register(filamentRoutes);
    await signedIn.register(pushRoutes);
    await signedIn.register(jobRoutes);
    await signedIn.register(backupRoutes);
    await signedIn.register(channelRoutes);
    await signedIn.register(integrationRoutes);
  });

  if (fs.existsSync(config.webDist)) {
    await app.register(fastifyStatic, {
      root: config.webDist,
      dotfiles: 'deny',
      // Browsers must always revalidate the service worker so updates apply.
      setHeaders: (reply, filePath) => {
        if (path.basename(filePath) === 'sw.js') reply.header('Cache-Control', 'no-cache');
      },
    });
    app.setNotFoundHandler((request, reply) => {
      if (request.url.startsWith('/api/') || /\.[a-z0-9]+(\?|$)/i.test(request.url)) {
        return reply.code(404).send({ error: 'Not found' });
      }
      return reply.sendFile('index.html');
    });
  } else {
    app.log.warn(`Frontend build not found at ${path.relative(process.cwd(), config.webDist)} — run "npm run build"`);
  }

  return app;
}
