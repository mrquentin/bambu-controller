import type { FastifyInstance } from 'fastify';
import { CHANNEL_TYPES, PUSH_EVENTS, type NotificationChannelRequest } from '../../shared/api.ts';
import { CHANNEL } from '../../shared/forms.ts';
import { audit } from '../audit.ts';
import { createChannel, deleteChannel, listChannels, sendChannelTest, updateChannel } from '../channels.ts';
import { idParams, type IdParams } from '../validation.ts';

const admin = { access: 'admin' as const };

/** Settings are checked per type by `parseChannel`; the schema only bounds the shape. */
const channelBody = {
  type: 'object',
  required: ['name', 'type', 'enabled', 'settings', 'events'],
  additionalProperties: false,
  properties: {
    name: { type: 'string', maxLength: CHANNEL.name.maxLength, errorMessage: `Name must be at most ${CHANNEL.name.maxLength} characters` },
    type: { type: 'string', enum: CHANNEL_TYPES, errorMessage: `Type must be one of: ${CHANNEL_TYPES.join(', ')}` },
    enabled: { type: 'boolean' },
    settings: {
      type: 'object',
      maxProperties: 8,
      additionalProperties: { type: 'string', maxLength: 2048 },
      errorMessage: 'Invalid settings',
    },
    events: {
      type: 'object',
      additionalProperties: false,
      errorMessage: 'Invalid events',
      properties: Object.fromEntries(PUSH_EVENTS.map((event) => [event, { type: 'boolean' }])),
    },
  },
};

/** Notification channels (admins): ntfy, Gotify, Discord, Telegram, webhook. */
export async function channelRoutes(app: FastifyInstance) {
  app.get('/api/notification-channels', { config: admin }, async () => await listChannels());

  app.post<{ Body: NotificationChannelRequest }>(
    '/api/notification-channels',
    { config: admin, schema: { body: channelBody } },
    async (request) => {
      const created = await createChannel(request.body);
      await audit(request, { action: 'channel.create', detail: { channel: created.id, name: created.name, type: created.type } });
      return created;
    },
  );

  app.put<{ Params: IdParams; Body: NotificationChannelRequest }>(
    '/api/notification-channels/:id',
    { config: admin, schema: { params: idParams, body: channelBody } },
    async (request, reply) => {
      const saved = await updateChannel(Number(request.params.id), request.body);
      if (!saved) return reply.code(404).send({ error: 'Channel not found' });
      await audit(request, { action: 'channel.update', detail: { channel: saved.id, name: saved.name, type: saved.type, enabled: saved.enabled } });
      return saved;
    },
  );

  app.delete<{ Params: IdParams }>('/api/notification-channels/:id', { config: admin, schema: { params: idParams } }, async (request, reply) => {
    const removed = await deleteChannel(Number(request.params.id));
    if (!removed) return reply.code(404).send({ error: 'Channel not found' });
    await audit(request, { action: 'channel.delete', detail: { channel: removed.id, name: removed.name, type: removed.type } });
    return { ok: true };
  });

  app.post<{ Params: IdParams }>(
    '/api/notification-channels/:id/test',
    { schema: { params: idParams }, config: { ...admin, rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const result = await sendChannelTest(Number(request.params.id));
      if (result === null) return reply.code(404).send({ error: 'Channel not found' });
      if (!result.ok) return reply.code(502).send({ error: result.error });
      return { ok: true };
    },
  );
}
