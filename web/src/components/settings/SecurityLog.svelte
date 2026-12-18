<script lang="ts">
  import { onMount } from 'svelte';
  import type { AuditRecord, PrinterSummary } from '../../../../shared/api.ts';
  import { api } from '../../lib/api';
  import { formatDate, formatTimeAgo, t } from '../../lib/i18n.svelte';
  import { orToast } from '../../lib/toast.svelte';
  import EmptyState from '../EmptyState.svelte';
  import IconButton from '../IconButton.svelte';
  import { describeAudit, detailValue } from './audit';

  /** Events shown at first, and added by "Show more". */
  const PAGE = 50;

  let auditLog = $state<AuditRecord[] | null>(null);
  let printers = $state<Map<number, string>>(new Map());
  let filter = $state<'all' | 'problems'>('all');
  let limit = $state(PAGE);
  let loading = $state(false);

  async function load() {
    loading = true;
    const [log, list] = await Promise.all([
      orToast(api<AuditRecord[]>('/api/audit'), auditLog ?? []),
      api<PrinterSummary[]>('/api/printers').catch(() => null),
    ]);
    auditLog = log;
    if (list) printers = new Map(list.map((p) => [p.printer.id, p.printer.name]));
    loading = false;
  }
  onMount(load);

  const filtered = $derived((auditLog ?? []).filter((a) => filter === 'all' || a.outcome !== 'success'));
  const problems = $derived((auditLog ?? []).filter((a) => a.outcome !== 'success').length);
  const shown = $derived(
    filtered.slice(0, limit).map((a) => ({ ...a, ...describeAudit(a, { printerName: (id) => printers.get(id) }) })),
  );

  function setFilter(f: typeof filter) {
    filter = f;
    limit = PAGE;
  }
</script>

<section class="card stack">
  <header style="margin:0">
    <h2>{t('settings.securityLog')}</h2>
    <div class="row tools">
      <div class="segmented" role="group" aria-label={t('audit.filter')}>
        <button class="small" class:active={filter === 'all'} aria-pressed={filter === 'all'} onclick={() => setFilter('all')}>{t('settings.all')}</button>
        <button class="small" class:active={filter === 'problems'} aria-pressed={filter === 'problems'} onclick={() => setFilter('problems')}>
          {t('settings.failures')}
          {#if problems}<span class="count num">{problems}</span>{/if}
        </button>
      </div>
      <IconButton icon="refresh" label={t('common.reload')} size="small" disabled={loading} onclick={load} />
    </div>
  </header>

  {#if auditLog === null}
    <p class="muted small" style="margin:0">{t('common.loading')}</p>
  {:else if !shown.length}
    <EmptyState compact icon="info" title={filter === 'all' ? t('settings.nothingLogged') : t('audit.noProblems')} />
  {:else}
    <ol class="events">
      {#each shown as a (a.id)}
        <li class="event" class:problem={a.outcome !== 'success'}>
          <span class="marker" aria-hidden="true">{a.outcome === 'success' ? '' : '!'}</span>
          <div class="body">
            <p class="sentence">
              {a.text}
              {#if a.outcome !== 'success'}
                <span class="badge plain tone-danger">{t(`settings.outcome.${a.outcome}`)}</span>
              {/if}
            </p>
            <p class="meta muted small">
              <time datetime={new Date(a.at).toISOString()} title={formatDate(a.at)}>{formatTimeAgo(a.at)}</time>
              {#if a.ip}<span class="mono">· {a.ip}</span>{/if}
              {#if a.token}<span>· {t('audit.viaToken', { name: a.token })}</span>{/if}
            </p>
            {#if a.details.length}
              <details>
                <summary class="small">{t('audit.details')}</summary>
                <dl class="small">
                  {#each a.details as [key, value]}
                    <dt>{key}</dt>
                    <dd class="mono">{detailValue(value)}</dd>
                  {/each}
                  <dt>{t('audit.code')}</dt>
                  <dd class="mono">{a.action}</dd>
                </dl>
              </details>
            {/if}
          </div>
        </li>
      {/each}
    </ol>
    {#if filtered.length > shown.length}
      <div><button class="small" onclick={() => (limit += PAGE)}>{t('audit.showMore', { count: filtered.length - shown.length })}</button></div>
    {/if}
  {/if}
  <p class="muted small" style="margin:0">{t('settings.auditRetention')}</p>
</section>

<style>
  .tools {
    gap: 8px;
  }
  .segmented {
    display: inline-flex;
  }
  .segmented button {
    border-radius: 0;
  }
  .segmented button:first-child {
    border-radius: var(--radius-sm) 0 0 var(--radius-sm);
  }
  .segmented button:last-child {
    border-radius: 0 var(--radius-sm) var(--radius-sm) 0;
    margin-left: -1px;
  }
  .segmented button.active {
    position: relative;
    background: color-mix(in srgb, var(--accent) 12%, var(--card-2));
  }
  .count {
    min-width: 18px;
    padding: 0 5px;
    border-radius: 99px;
    background: color-mix(in srgb, var(--danger) 20%, transparent);
    color: var(--danger-text);
    font-size: 0.75rem;
    font-weight: 600;
    line-height: 18px;
    text-align: center;
  }

  .events {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .event {
    display: grid;
    grid-template-columns: 20px minmax(0, 1fr);
    gap: 10px;
    padding: 10px 0;
    border-bottom: 1px solid var(--border);
  }
  .event:first-child {
    padding-top: 0;
  }
  .marker {
    display: grid;
    place-items: center;
    width: 20px;
    height: 20px;
    margin-top: 1px;
    border-radius: 50%;
    font-size: 0.75rem;
    font-weight: 800;
  }
  .marker::before {
    content: '';
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--border);
  }
  .problem .marker {
    background: var(--danger);
    color: #fff;
  }
  .problem .marker::before {
    display: none;
  }
  .body {
    min-width: 0;
  }
  .sentence {
    margin: 0;
    overflow-wrap: anywhere;
  }
  .sentence .badge {
    margin-left: 4px;
    vertical-align: 1px;
  }
  .meta {
    display: flex;
    flex-wrap: wrap;
    gap: 0 4px;
    margin: 2px 0 0;
  }
  details {
    margin-top: 4px;
  }
  summary {
    display: inline-block;
    padding: 2px 0;
    color: var(--muted);
    cursor: pointer;
  }
  summary:hover {
    color: var(--text);
  }
  dl {
    display: grid;
    grid-template-columns: max-content minmax(0, 1fr);
    gap: 4px 12px;
    margin: 6px 0 2px;
    padding: 8px 10px;
    border-radius: var(--radius-sm);
    background: var(--card-2);
  }
  dt {
    color: var(--muted);
  }
  dd {
    margin: 0;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  @media (max-width: 700px) {
    dl {
      grid-template-columns: minmax(0, 1fr);
      gap: 0;
    }
    dd + dt {
      margin-top: 6px;
    }
  }
</style>
