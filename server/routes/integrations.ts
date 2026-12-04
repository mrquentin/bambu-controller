import type { FastifyInstance } from 'fastify';
import type { IntegrationsStatus } from '../../shared/api.ts';
import { METRICS_CONTENT_TYPE, metricsText } from '../metrics.ts';
import { mqttStatus } from '../mqtt-bridge.ts';

/** Prometheus metrics (any signed-in user or API token) and the integrations' status (admins). */
export async function integrationRoutes(app: FastifyInstance) {
  // Scrapers poll; a scrape every few seconds stays far below the rate limit.
  app.get('/api/metrics', { config: { access: 'viewer' } }, async (_request, reply) =>
    reply.header('Content-Type', METRICS_CONTENT_TYPE).send(await metricsText()),
  );

  app.get('/api/integrations', { config: { access: 'admin' } }, async (): Promise<IntegrationsStatus> => ({
    mqtt: mqttStatus(),
    metrics: { path: '/metrics' },
  }));
}
