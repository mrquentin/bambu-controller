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
  import IconButton from './IconButton.svelte';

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
  /** Unknown usage sums to 0: show "—" then, like the rows, rather than a misleading "0 g". */
  const grams = (g: number) => (g > 0 ? formatGrams(g) : '—');
  const approx = $derived(jobs.some((j) => j.observedMidway));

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
  const thisYear = new Date().getFullYear();
  const day = (at: number) =>
    formatDate(at, new Date(at).getFullYear() === thisYear ? { month: 'short', day: 'numeric' } : { dateStyle: 'medium' });

  /** Grams used; the slicer's plan (≈) while the job has not reported its use; "—" when unknown. */
  function filamentText(job: PrintJob) {
    if (job.usedG !== null) return formatGrams(job.usedG);
    if (job.filaments.length) return `≈ ${formatGrams(job.filaments.reduce((n, f) => n + f.plannedG, 0))}`;
    return '—';
  }

  /** "159 layers" for a complete job, "Layer 18 / 150" otherwise, for the phone line. */
  function layersText(job: PrintJob) {
    if (job.totalLayers && job.lastLayer === job.totalLayers) return t('history.layerCount', { count: job.totalLayers });
    if (job.totalLayers) return t('job.layer', { layer: job.lastLayer ?? 0, total: job.totalLayers });
    return job.lastPercent !== null ? t('unit.percent', { value: job.lastPercent }) : null;
  }
</script>

{#snippet actions(job: PrintJob)}
  {#if job.libraryTimelapse || (job.timelapse && job.printerId !== null)}
    <IconButton icon="play" label={t('history.playTimelapse')} variant="ghost" size="small" onclick={() => play(job)} />
  {/if}
  {#if !jobOpen(job.status) && can('operator')}
    <IconButton icon="trash" label={t('history.deleteEntry')} variant="ghost" size="small" onclick={() => remove(job)} />
  {/if}
{/snippet}

{#if error}
  <div class="alert error">{error}</div>
{:else if !stats}
  <div class="empty">{t('common.loading')}</div>
{:else}
  <div class="stack history">
    <section class="tiles">
      <div class="card tile">
        <span class="muted small">{t('history.prints')}</span>
        <strong class="num">{stats.total}</strong>
        {#if stats.byStatus.interrupted}
          <span class="muted small" title={t('history.outcomeUnknown')}>{t('history.interruptedCount', { count: stats.byStatus.interrupted })}</span>
        {/if}
      </div>
      <div class="card tile">
        <span class="muted small">{t('history.successRate')}</span>
        <strong class="num">{formatRate(stats.successRate)}</strong>
        <span class="muted small">{t('history.finishedFailed', { finished: stats.byStatus.finished, failed: stats.byStatus.failed })}</span>
      </div>
      <div class="card tile">
        <span class="muted small">{t('history.printTime')}</span>
        <strong class="num">{formatMs(stats.printTimeMs)}</strong>
      </div>
      <!-- Filament and cost are only known once jobs record them: no card rather than "0 g" / "—". -->
      {#if stats.usedG > 0}
        <div class="card tile">
          <span class="muted small">{t('history.filamentUsed')}</span>
          <strong class="num">{formatGrams(stats.usedG)}</strong>
        </div>
      {/if}
      {#if statCost !== null}
        <div class="card tile">
          <span class="muted small">{t('history.cost')}</span>
          <strong class="num">{formatMoney(statCost, currency)}</strong>
          {#if stats.energyKwh > 0}<span class="muted small">{t('history.costSplit', { filament: formatMoney(stats.filamentCost, currency), energy: formatKwh(stats.energyKwh) })}</span>{/if}
        </div>
      {/if}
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
                <td class="num">{p.total}</td>
                <td class="num">{formatRate(p.successRate)}</td>
                <td class="num">{formatMs(p.printTimeMs)}</td>
                <td class="num">{grams(p.usedG)}</td>
                <td class="num">{formatMoney(totalCost(p.filamentCost || null, p.energyCost || null), currency)}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      </section>
    {/if}

    <section class="card stack table-panel">
      <header style="margin:0">
        <h2>{t('history.jobs')}</h2>
        <IconButton icon="refresh" label={t('common.reload')} variant="ghost" size="small" onclick={load} />
      </header>
      {#if jobs.length === 0}
        <p class="muted small" style="margin:0">{t('history.none')}</p>
      {:else}
        <table class="jobs">
          <thead>
            <tr><th>{t('history.job')}</th><th>{t('history.status')}</th><th>{t('history.started')}</th><th>{t('history.duration')}</th><th>{t('history.layers')}</th><th>{t('history.filament')}</th><th>{t('history.cost')}</th><th><span class="visually-hidden">{t('history.actions')}</span></th></tr>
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
                <td class="small num">
                  {#if job.observedMidway}<abbr title={t('history.observedMidway')}>≤ {when(job.startedAt)}</abbr>{:else}{when(job.startedAt)}{/if}
                </td>
                <td class="small num">
                  {#if job.observedMidway}<abbr title={t('history.observedMidway')}>≥ {formatMs(job.durationMs)}</abbr>{:else}{formatMs(job.durationMs)}{/if}
                  {#if job.pausedMs >= 60_000}<div class="muted small">{t('history.paused', { duration: formatMs(job.pausedMs) })}</div>{/if}
                </td>
                <td class="small num">{jobProgress(job)}</td>
                <td class="small num" title={filamentTitle(job) || undefined}>
                  {#if job.filaments.length}
                    <span class="swatches">
                      {#each job.filaments as f (f.slot)}<span class="swatch" style="background:{f.color ?? 'transparent'}"></span>{/each}
                    </span>
                  {/if}
                  {filamentText(job)}
                </td>
                <td class="small num" title={job.energyKwh !== null ? formatKwh(job.energyKwh) : undefined}>
                  {formatMoney(totalCost(job.filamentCost, job.energyCost), currency)}
                </td>
                <td class="actions">{@render actions(job)}</td>
              </tr>
            {/each}
          </tbody>
        </table>

          <!-- Narrow panels: one block per job instead of the wide table. -->
        <ul class="job-cards">
          {#each jobs as job (job.id)}
            {@const st = jobStatusInfo(job.status)}
            {@const cost = totalCost(job.filamentCost, job.energyCost)}
            {@const used = filamentText(job)}
            <li>
              <div class="job-card-head">
                <span class="job-card-name">{job.task ?? t('common.untitled')}</span>
                <span class="badge tone-{st.tone}">{st.label}</span>
              </div>
              <div class="job-meta muted small num">
                {#each [
                  printerId === undefined ? job.printerName : null,
                  (job.observedMidway ? '≤ ' : '') + day(job.startedAt),
                  (job.observedMidway ? '≥ ' : '') + formatMs(job.durationMs),
                  layersText(job),
                  used !== '—' ? used : null,
                  cost !== null ? formatMoney(cost, currency) : null,
                ].filter(Boolean) as detail}
                  <span>{detail}</span>
                {/each}
              </div>
              {#if (job.libraryTimelapse || (job.timelapse && job.printerId !== null)) || (!jobOpen(job.status) && can('operator'))}
                <div class="job-card-actions">{@render actions(job)}</div>
              {/if}
            </li>
          {/each}
        </ul>
        {#if approx}
          <p class="muted small note">{t('history.approxNote')}</p>
        {/if}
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
    display: flex;
    flex-wrap: wrap;
    gap: 16px;
  }
  .tiles > .tile {
    flex: 1 1 180px;
    min-width: 0;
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
  abbr {
    text-decoration: underline dotted;
    text-underline-offset: 3px;
    cursor: help;
  }
  .note {
    margin: 0;
  }
  .job-cards {
    display: none;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .job-cards li {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    gap: 2px 8px;
    padding: 10px 0;
    border-bottom: 1px solid var(--border);
  }
  .job-meta {
    grid-column: 1;
    justify-content: flex-start;
  }
  .job-card-head {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 4px 8px;
    min-width: 0;
  }
  .job-card-name {
    font-weight: 500;
    overflow-wrap: anywhere;
  }
  .job-card-actions {
    grid-column: 2;
    grid-row: 1 / span 2;
    display: flex;
  }
  /* Phone: compact stat cards, three to a row. */
  @media (max-width: 700px) {
    .tiles {
      gap: 8px;
    }
    .tiles > .tile {
      flex-basis: 96px;
      padding: 10px 12px;
    }
    .tile strong {
      font-size: 1.15rem;
    }
    .tile .small {
      font-size: 0.75rem;
    }
  }
  @container table-panel (max-width: 720px) {
    .jobs {
      display: none;
    }
    .job-cards {
      display: block;
    }
  }
</style>
