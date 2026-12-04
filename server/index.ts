import { pruneApiTokenFailures, pruneApiTokens } from './api-tokens.ts';
import { pruneAudit } from './audit.ts';
import { pruneAccountLinks, pruneLoginFailures, pruneSessions } from './auth.ts';
import { buildApp } from './app.ts';
import { config } from './config.ts';
import { manager } from './manager.ts';
import { startMqttBridge, stopMqttBridge } from './mqtt-bridge.ts';
import { pruneOidcStates } from './oidc.ts';
import { pruneLoginChallenges } from './two-factor.ts';
import { pruneWebauthnChallenges } from './webauthn.ts';

const app = await buildApp();

manager.init();
startMqttBridge(manager);
const housekeeping = () => {
  pruneSessions();
  pruneAccountLinks();
  pruneLoginChallenges();
  pruneWebauthnChallenges();
  pruneOidcStates();
  pruneAudit();
  pruneLoginFailures();
  pruneApiTokens();
  pruneApiTokenFailures();
};
housekeeping();
setInterval(housekeeping, 15 * 60 * 1000).unref();

if (!config.cookieSecure) {
  app.log.warn('Serving over plain HTTP. Use HTTPS (TLS_CERT_FILE/TLS_KEY_FILE or a reverse proxy) outside a trusted LAN.');
}

const shutdown = async () => {
  // First, so the bridge marks itself offline while it can still publish.
  await stopMqttBridge().catch(() => {});
  manager.shutdown();
  await app.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

if (config.proxyAuth) {
  app.log.info(
    `Reverse-proxy sign-in on: ${config.proxyAuth.header} header trusted from ${config.proxyAuth.trusted.join(', ')}` +
      (config.proxyAuth.autoCreate ? ` (new accounts: ${config.proxyAuth.defaultRole})` : ''),
  );
}

if (config.oidc) {
  app.log.info(
    `OIDC sign-in on: ${config.oidc.issuer} (redirect URI ${config.oidc.redirectUri}, second factor: ${config.oidc.twoFactor})` +
      (config.oidc.autoCreate ? ` (new accounts: ${config.oidc.defaultRole})` : ''),
  );
}

if (config.mqtt) {
  app.log.info(
    `MQTT bridge on: ${config.mqtt.url}, topics ${config.mqtt.topicPrefix}/…` +
      (config.mqtt.discoveryPrefix ? `, Home Assistant discovery under ${config.mqtt.discoveryPrefix}/` : ''),
  );
}

app.log.info(`Bambu Controller ${config.version}`);
await app.listen({ port: config.port, host: config.host });
