<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { api } from '../lib/api';
  import { printerPage } from '../../../shared/pages.ts';
  import { jobOpen, type CostsInfo, type HistoryStats, type JobPage, type PrintJob } from '../../../shared/api.ts';
  import { formatMs, formatRate, jobProgress, jobStatusInfo } from '../lib/history';
  import { formatGrams, formatKwh, formatMoney, totalCost } from '../lib/filament';
  import MediaViewer from './MediaViewer.svelte';
  import { toast, toastError } from '../lib/toast.svelte';
  import { formatDate, t } from '../lib/i18n.svelte';
  import { confirmAction } from '../lib/confirm.svelte';
  import { can } from '../lib/session.svelte';

  /**
   * Statistics and job list, for one printer or (without `printerId`) all of
   * them. Changing `refreshKey` (e.g. the printer's gcode state) reloads.
   */
  let { printerId, refreshKey }: { printerId?: number; refreshKey?: unknown } = $props();

  const PAGE = 25;
  const base = $derived(printerId === undefined ? '/api/history' : `/api/printers/${printerId}/history`);

  let stats = $state<HistoryStats | null>(null);
  let jobs = $state<PrintJob[]>([]);
  let total = $state(0);
  let error = $state<string | null>(null);
  let loadingMore = $state(false);
  let currency = $state('EUR');
  /** printerId null: a timelapse moved to the library. */
  let playing = $state<{ printerId: number | null; dir: string; name: string; index: number } | null>(null);

  const statCost = $derived(stats ? totalCost(stats.filamentCost || null, stats.energyCost || null) : null);

  function play(job: PrintJob) {
    const path = job.libraryTimelapse ?? (job.printerId !== null ? job.timelapse : null);
    if (!path) return;
    const at = path.lastIndexOf('/');
    playing = { printerId: job.libraryTimelapse ? null : job.printerId, dir: path.slice(0, at) || '/', name: path.slice(at + 1), index: 0 };
  }

  function filamentTitle(job: PrintJob) {
    return job.filaments
      .map((f) => `${f.material ?? '?'} ${formatGrams(f.usedG ?? f.plannedG)}${f.spoolName ? ` · ${f.spoolName}` : ''}`)
      .join('\n');
  }

  /** Reload stats and every job shown so far (keeps "load more" pages). */
  async function load() {
    try {
      const [s, list] = await Promise.all([
        api<HistoryStats>(`${base}/stats`),
        api<JobPage>(`${base}?limit=${Math.max(PAGE, Math.min(100, jobs.length))}`),
      ]);
      stats = s;
      jobs = list.jobs;
      total = list.total;
      error = null;
    } catch (err) {
      error = (err as Error).message;
    }
  }

  async function loadMore() {
    loadingMore = true;
    try {
      const list = await api<JobPage>(`${base}?limit=${PAGE}&offset=${jobs.length}`);
      const known = new Set(jobs.map((j) => j.id));
      jobs = [...jobs, ...list.jobs.filter((j) => !known.has(j.id))];
      total = list.total;
    } catch (err) {
      toastError(err);
    } finally {
      loadingMore = false;
    }
  }

  async function remove(job: PrintJob) {
    const ok = await confirmAction({
      title: t('history.confirmDeleteTitle'),
      message: t('history.confirmDelete', { name: job.task ?? t('common.untitled') }),
      confirmLabel: t('common.delete'),
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`/api/history/${job.id}`, { method: 'DELETE' });
      toast(t('history.deleted'), 'success');
      jobs = jobs.filter((j) => j.id !== job.id);
      load();
    } catch (err) {
      toastError(err);
    }
  }

  onMount(() => {
    api<CostsInfo>('/api/costs').then((c) => (currency = c.currency)).catch(() => {});
    const timer = setInterval(load, 30_000);
    return () => clearInterval(timer);
  });

  $effect(() => {
    void refreshKey;
    void base;
    untrack(load); // load() reads `jobs`, which must not become a dependency
  });

  const when = (at: number) => formatDate(at, { dateStyle: 'medium', timeStyle: 'short' });
</script>

{#if error}
  <div class="alert error">{error}</div>
{:else if !stats}
  <div class="empty">{t('common.loading')}</div>
{:else}
  <div class="stack history">
    <section class="tiles">
      <div class="card tile">
        <span class="muted small">{t('history.prints')}</span>
        <strong>{stats.total}</strong>
        {#if stats.byStatus.interrupted}
          <span class="muted small" title={t('history.outcomeUnknown')}>{t('history.interruptedCount', { count: stats.byStatus.interrupted })}</span>
        {/if}
      </div>
      <div class="card tile">
        <span class="muted small">{t('history.successRate')}</span>
        <strong>{formatRate(stats.successRate)}</strong>
        <span class="muted small">{t('history.finishedFailed', { finished: stats.byStatus.finished, failed: stats.byStatus.failed })}</span>
      </div>
      <div class="card tile">
        <span class="muted small">{t('history.printTime')}</span>
        <strong>{formatMs(stats.printTimeMs)}</strong>
      </div>
      <div class="card tile">
        <span class="muted small">{t('history.filamentUsed')}</span>
        <strong>{formatGrams(stats.usedG)}</strong>
      </div>
      <div class="card tile">
        <span class="muted small">{t('history.cost')}</span>
        <strong>{formatMoney(statCost, currency)}</strong>
        {#if stats.energyKwh > 0}<span class="muted small">{t('history.costSplit', { filament: formatMoney(stats.filamentCost, currency), energy: formatKwh(stats.energyKwh) })}</span>{/if}
      </div>
    </section>

    {#if printerId === undefined && stats.printers.length > 1}
      <section class="card stack">
        <header style="margin:0"><h2>{t('history.perPrinter')}</h2></header>
        <table class="per-printer">
          <thead>
            <tr><th>{t('history.printer')}</th><th>{t('history.prints')}</th><th>{t('history.success')}</th><th>{t('history.printTime')}</th><th>{t('history.filament')}</th><th>{t('history.cost')}</th></tr>
          </thead>
          <tbody>
            {#each stats.printers as p (p.printerId ?? `name:${p.printerName}`)}
              <tr>
                <td>
                  {#if p.printerId !== null}<a href={printerPage(p.printerId, 'history')}>{p.printerName}</a>
                  {:else}{p.printerName} <span class="muted small">{t('history.removedPrinter')}</span>{/if}
                </td>
                <td>{p.total}</td>
                <td>{formatRate(p.successRate)}</td>
                <td>{formatMs(p.printTimeMs)}</td>
                <td>{formatGrams(p.usedG)}</td>
                <td>{formatMoney(totalCost(p.filamentCost || null, p.energyCost || null), currency)}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </section>
    {/if}

    <section class="card stack">
      <header style="margin:0">
        <h2>{t('history.jobs')}</h2>
        <button class="small" onclick={load}>{t('common.reload')}</button>
      </header>
      {#if jobs.length === 0}
        <p class="muted small" style="margin:0">{t('history.none')}</p>
      {:else}
        <table class="jobs">
          <thead>
            <tr><th>{t('history.job')}</th><th>{t('history.status')}</th><th>{t('history.started')}</th><th>{t('history.duration')}</th><th>{t('history.layers')}</th><th>{t('history.filament')}</th><th>{t('history.cost')}</th><th></th></tr>
          </thead>
          <tbody>
            {#each jobs as job (job.id)}
              {@const st = jobStatusInfo(job.status)}
              <tr>
                <td class="task">
                  {job.task ?? t('common.untitled')}
                  {#if printerId === undefined}<div class="muted small">{job.printerName}</div>{/if}
                </td>
                <td><span class="badge tone-{st.tone}">{st.label}</span></td>
                <td class="small" data-label={t('history.started')} title={job.observedMidway ? t('history.observedMidway') : undefined}>
                  {job.observedMidway ? '≤ ' : ''}{when(job.startedAt)}
                </td>
                <td class="small" data-label={t('history.duration')}>
                  {job.observedMidway ? '≥ ' : ''}{formatMs(job.durationMs)}
                  {#if job.pausedMs >= 60_000}<div class="muted small">{t('history.paused', { duration: formatMs(job.pausedMs) })}</div>{/if}
                </td>
                <td class="small" data-label={t('history.layers')}>{jobProgress(job)}</td>
                <td class="small" data-label={t('history.filament')} title={filamentTitle(job) || undefined}>
                  {#if job.filaments.length}
                    <span class="swatches">
                      {#each job.filaments as f (f.slot)}<span class="swatch" style="background:{f.color ?? 'transparent'}"></span>{/each}
                    </span>
                  {/if}
                  {job.usedG !== null ? formatGrams(job.usedG) : job.filaments.length ? `≈ ${formatGrams(job.filaments.reduce((n, f) => n + f.plannedG, 0))}` : '—'}
                </td>
                <td class="small" data-label={t('history.cost')} title={job.energyKwh !== null ? formatKwh(job.energyKwh) : undefined}>
                  {formatMoney(totalCost(job.filamentCost, job.energyCost), currency)}
                </td>
                <td class="actions">
                  {#if job.libraryTimelapse || (job.timelapse && job.printerId !== null)}
                    <button class="small ghost" onclick={() => play(job)} aria-label={t('history.playTimelapse')} title={t('history.playTimelapse')}>▶</button>
                  {/if}
                  {#if !jobOpen(job.status) && can('operator')}
                    <button class="small ghost" onclick={() => remove(job)} aria-label={t('history.deleteEntry')} title={t('history.deleteEntry')}>✕</button>
                  {/if}
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
        {#if jobs.length < total}
          <button class="small" onclick={loadMore} disabled={loadingMore}>{t('history.loadMore', { count: total - jobs.length })}</button>
        {/if}
      {/if}
    </section>
  </div>
{/if}

{#if playing}
  <MediaViewer printerId={playing.printerId} dir={playing.dir} items={[playing.name]} bind:index={playing.index} onClose={() => (playing = null)} />
{/if}

<style>
  .swatches {
    display: inline-flex;
    gap: 2px;
    vertical-align: middle;
    margin-right: 4px;
  }
  .swatch {
    width: 10px;
    height: 10px;
    border-radius: 50%;
    border: 1px solid var(--border);
    display: inline-block;
  }
  .actions {
    white-space: nowrap;
  }
  .tiles {
    display: grid;
    grid-template-columns: repeat(5, minmax(0, 1fr));
    gap: 16px;
  }
  .tile {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .tile strong {
    font-size: 1.5rem;
    font-weight: 600;
  }
  .task {
    overflow-wrap: anywhere;
  }
  .jobs td {
    vertical-align: top;
  }
  .actions {
    text-align: right;
    width: 1%;
  }
  .history section > button {
    align-self: center;
  }
  @media (max-width: 1100px) {
    .tiles {
      grid-template-columns: repeat(3, minmax(0, 1fr));
    }
  }
  @media (max-width: 900px) {
    .tiles {
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 12px;
    }
  }
  /* Phone: each job becomes a small block instead of a wide table row. */
  @media (max-width: 700px) {
    .jobs thead {
      display: none;
    }
    .jobs tr {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      gap: 2px 8px;
      padding: 8px 0;
      border-bottom: 1px solid var(--border);
    }
    .jobs td {
      border-bottom: none;
      padding: 0 4px;
    }
    .jobs td.task {
      grid-column: 1;
      font-weight: 500;
    }
    .jobs td.actions {
      grid-column: 2;
      grid-row: 1;
      width: auto;
    }
    .jobs td:nth-child(2) {
      grid-column: 1 / -1;
    }
    .jobs td[data-label] {
      grid-column: 1 / -1;
      color: var(--muted);
    }
    .jobs td[data-label]::before {
      content: attr(data-label) ': ';
    }
    /* French typography: narrow no-break space before the colon. */
    .jobs td[data-label]:lang(fr)::before {
      content: attr(data-label) '\202F: ';
    }
    .jobs td[data-label] > div {
      display: inline;
      margin-left: 6px;
    }
    .tile strong {
      font-size: 1.25rem;
    }
  }
</style>
