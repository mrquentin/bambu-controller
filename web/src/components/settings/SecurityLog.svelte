<script lang="ts">
  import { onMount } from 'svelte';
  import type { AuditRecord } from '../../../../shared/api.ts';
  import { api } from '../../lib/api';
  import { formatDate, t } from '../../lib/i18n.svelte';
  import { orToast } from '../../lib/toast.svelte';

  let auditLog = $state<AuditRecord[]>([]);
  let filter = $state<'all' | 'problems'>('all');

  const load = async () => (auditLog = await orToast(api<AuditRecord[]>('/api/audit'), []));
  onMount(load);

  const shown = $derived(filter === 'all' ? auditLog : auditLog.filter((a) => a.outcome !== 'success'));
  const detailText = (d: AuditRecord['detail']) =>
    d ? Object.entries(d).map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' · ') : '';
</script>

<section class="card stack">
  <header style="margin:0">
    <h2>{t('settings.securityLog')}</h2>
    <div class="row">
      <button class="small" class:active={filter === 'all'} onclick={() => (filter = 'all')}>{t('settings.all')}</button>
      <button class="small" class:active={filter === 'problems'} onclick={() => (filter = 'problems')}>{t('settings.failures')}</button>
      <button class="small" onclick={load}>{t('common.reload')}</button>
    </div>
  </header>
  <div class="log">
    <table>
      <tbody>
        {#each shown as a (a.id)}
          <tr>
            <td class="nowrap muted small">{formatDate(a.at)}</td>
            <td>
              <code class="small">{a.action}</code>
              {#if a.outcome !== 'success'}<span class="badge plain tone-{a.outcome === 'blocked' ? 'danger' : 'warn'}">{t(`settings.outcome.${a.outcome}`)}</span>{/if}
              <div class="muted small">{a.username ?? '—'} · {a.ip ?? '—'}{a.detail ? ` · ${detailText(a.detail)}` : ''}</div>
            </td>
          </tr>
        {:else}
          <tr><td class="muted small">{t('settings.nothingLogged')}</td></tr>
        {/each}
      </tbody>
    </table>
  </div>
  <p class="muted small" style="margin:0">{t('settings.auditRetention', { env: 'AUDIT_RETENTION_DAYS' })}</p>
</section>

<style>
  .log {
    max-height: 60vh;
    overflow: auto;
  }
  .nowrap {
    white-space: nowrap;
    vertical-align: top;
  }
  .log :global(div) {
    word-break: break-word;
  }
  @media (max-width: 700px) {
    .nowrap {
      white-space: normal;
    }
  }
</style>
