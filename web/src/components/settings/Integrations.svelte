<script lang="ts">
  import { onMount } from 'svelte';
  import type { IntegrationsStatus } from '../../../../shared/api.ts';
  import { api } from '../../lib/api';
  import { t } from '../../lib/i18n.svelte';
  import { orToast } from '../../lib/toast.svelte';
  import SetupHelp from './SetupHelp.svelte';

  /** Admins: MQTT / Home Assistant bridge and Prometheus metrics, both set up from the environment (read-only). */
  let status = $state<IntegrationsStatus | null>(null);

  onMount(async () => {
    status = await orToast(api<IntegrationsStatus>('/api/integrations'), null);
  });

  const MQTT_VARIABLES = [
    ['MQTT_URL', 'integrations.varUrl'],
    ['MQTT_USERNAME', 'integrations.varUser'],
    ['MQTT_PASSWORD', 'integrations.varPassword'],
    ['MQTT_TOPIC_PREFIX', 'integrations.varPrefix'],
    ['MQTT_HA_DISCOVERY', 'integrations.varDiscovery'],
    ['MQTT_DISCOVERY_PREFIX', 'integrations.varDiscoveryPrefix'],
    ['MQTT_CA_FILE', 'integrations.varCa'],
  ] as const;

  const scrapeExample = $derived(
    status
      ? [
          'scrape_configs:',
          '  - job_name: bambu',
          `    scheme: ${location.protocol.replace(':', '')}`,
          `    metrics_path: ${status.metrics.path}`,
          '    authorization:',
          '      credentials_file: /etc/prometheus/bambu-token',
          '    static_configs:',
          `      - targets: ['${location.host}']`,
        ].join('\n')
      : '',
  );
</script>

<section class="card stack">
  <header style="margin:0">
    <h2>{t('integrations.mqttTitle')}</h2>
    {#if status}
      {@const m = status.mqtt}
      <span class="badge plain tone-{!m.enabled ? 'muted' : m.connected ? 'ok' : 'warn'}">
        {!m.enabled ? t('integrations.off') : m.connected ? t('integrations.connected') : t('integrations.disconnected')}
      </span>
    {/if}
  </header>
  {#if status?.mqtt.enabled}
    {@const m = status.mqtt}
    <dl class="facts small">
      <dt>{t('integrations.broker')}</dt>
      <dd class="mono">{m.url}</dd>
      <dt>{t('integrations.topics')}</dt>
      <dd class="mono">{m.topicPrefix}/&lt;serial&gt;/state</dd>
      <dt>{t('integrations.discovery')}</dt>
      <dd class="mono">{m.discoveryPrefix ? `${m.discoveryPrefix}/` : t('integrations.off')}</dd>
    </dl>
    {#if m.error}<div class="alert warn small">{t('integrations.mqttError', { error: m.error })}</div>{/if}
    <p class="muted small" style="margin:0">{t('integrations.mqttHint', { prefix: m.topicPrefix ?? '' })}</p>
  {:else if status}
    <p class="muted small" style="margin:0">{t('integrations.mqttOff')}</p>
    <SetupHelp guide="home-assistant-mqtt">
      <p>{t('integrations.setupIntro')}</p>
      <table>
        <tbody>
          {#each MQTT_VARIABLES as [name, key]}
            <tr><td><code>{name}</code></td><td class="muted">{t(key)}</td></tr>
          {/each}
        </tbody>
      </table>
    </SetupHelp>
  {/if}
</section>

<section class="card stack">
  <header style="margin:0"><h2>{t('integrations.metricsTitle')}</h2></header>
  {#if status}
    <p class="muted small" style="margin:0">{t('integrations.metricsHint', { path: status.metrics.path })}</p>
    <p class="small" style="margin:0"><a href="#/settings/tokens">{t('integrations.metricsToken')}</a></p>
    <div class="stack" style="gap:4px">
      <span class="muted small">{t('integrations.metricsExample')}</span>
      <pre class="mono small">{scrapeExample}</pre>
    </div>
  {/if}
</section>

<style>
  .facts {
    display: grid;
    grid-template-columns: max-content minmax(0, 1fr);
    gap: 6px 16px;
    margin: 0;
  }
  .facts dt {
    color: var(--muted);
  }
  .facts dd {
    margin: 0;
    overflow-wrap: anywhere;
  }
  pre {
    margin: 0;
    padding: 10px 12px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    overflow-x: auto;
  }
</style>
