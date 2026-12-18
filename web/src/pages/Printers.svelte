<script lang="ts">
  import { onMount } from 'svelte';
  import type { JobPage, PrintJob, PrinterSummary, PrinterTrays, Spool } from '../../../shared/api.ts';
  import { jobActive } from '../../../shared/printer.ts';
  import { jobOpen } from '../../../shared/api.ts';
  import { api } from '../lib/api';
  import { printerPage } from '../../../shared/pages.ts';
  import { formatDuration, formatEta, gcodeStateInfo } from '../lib/bambu';
  import { formatMs, jobStatusInfo } from '../lib/history';
  import { formatGrams } from '../lib/filament';
  import { formatTimeAgo, t } from '../lib/i18n.svelte';
  import ConnectionBadge from '../components/ConnectionBadge.svelte';
  import EmptyState from '../components/EmptyState.svelte';
  import Icon from '../components/Icon.svelte';
  import PageHeader from '../components/PageHeader.svelte';
  import Trans from '../components/Trans.svelte';
  import { can } from '../lib/session.svelte';

  let printers = $state<PrinterSummary[] | null>(null);
  let error = $state<string | null>(null);
  /** Extras for the tiles; each fails quietly (the tile just shows less). */
  let trays = $state<PrinterTrays[]>([]);
  let recent = $state<PrintJob[]>([]);
  let spools = $state<Spool[]>([]);

  async function load() {
    try {
      printers = await api<PrinterSummary[]>('/api/printers');
      error = null;
    } catch (err) {
      error = (err as Error).message;
    }
  }

  async function loadExtras() {
    const [tr, jobs, sp] = await Promise.allSettled([
      api<PrinterTrays[]>('/api/filament/trays'),
      api<JobPage>('/api/history?limit=20'),
      api<Spool[]>('/api/spools'),
    ]);
    if (tr.status === 'fulfilled') trays = tr.value;
    if (jobs.status === 'fulfilled') recent = jobs.value.jobs;
    if (sp.status === 'fulfilled') spools = sp.value;
  }

  // Camera thumbnails: refreshed while printing (every 30 s, 60 s for RTSPS
  // cameras, which start ffmpeg), once otherwise; not while the tab is hidden.
  let tick = $state(0);
  let hidden = $state(document.hidden);

  onMount(() => {
    load();
    loadExtras();
    const timer = setInterval(load, 3000);
    const extras = setInterval(loadExtras, 30_000);
    const shots = setInterval(() => !document.hidden && tick++, 30_000);
    const onVisibility = () => (hidden = document.hidden);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearInterval(timer);
      clearInterval(extras);
      clearInterval(shots);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  });

  /** Snapshot nonce per printer: changes only when that printer's thumbnail should refresh. */
  const nonces = new Map<number, number>();
  function snapshotUrl(p: PrinterSummary) {
    const id = p.printer.id;
    const printing = jobActive(p.gcodeState);
    const every = p.camera === 'rtsps' ? 2 : 1;
    if (!nonces.has(id) || (printing && tick % every === 0)) nonces.set(id, tick);
    return `/api/printers/${id}/camera/snapshot?t=${nonces.get(id)}`;
  }
  let broken = $state<Record<number, boolean>>({});

  const traysOf = (id: number) => trays.find((p) => p.printerId === id)?.trays.filter((tr) => tr.material !== null) ?? [];
  const lastJob = (id: number) => recent.find((j) => j.printerId === id && !jobOpen(j.status));
  const finished = $derived(recent.filter((j) => !jobOpen(j.status)).slice(0, 5));
  const low = $derived(spools.filter((s) => s.archivedAt === null && s.weightG > 0 && s.remainingG / s.weightG < 0.15));
  const spoolName = (s: Pick<Spool, 'name' | 'brand' | 'material'>) => [s.brand, s.name].filter(Boolean).join(' ') || s.material;
  const deg = (v: number | null) => (v === null ? '—' : `${v}°`);
</script>

<div class="container stack">
  <PageHeader title={t('nav.printers')}>
    {#snippet actions()}
      {#if can('admin')}
        <a class="btn primary" href="#/add"><Icon name="plus" size={16} /> {t('printers.add')}</a>
      {/if}
    {/snippet}
  </PageHeader>

  {#if error}<div class="alert error">{error}</div>{/if}

  {#if printers === null}
    <div class="empty">{t('common.loading')}</div>
  {:else if printers.length === 0}
    <div class="card">
      <EmptyState icon="printer" title={t('printers.none')}>
        {#snippet action()}
          <div class="stack" style="gap:12px;align-items:center">
            <p class="muted small hint">
              <Trans key="printers.emptyHint">
                {#snippet lanMode()}<b>{t('term.lanOnlyMode')}</b>{/snippet}
                {#snippet devMode()}<b>{t('term.developerMode')}</b>{/snippet}
              </Trans>
            </p>
            {#if can('admin')}
              <a class="btn primary" href="#/add"><Icon name="plus" size={16} /> {t('printers.addFirst')}</a>
            {:else}
              <p class="small muted hint">{t('printers.askAdmin')}</p>
            {/if}
          </div>
        {/snippet}
      </EmptyState>
    </div>
  {:else}
    <div class="dash" class:single={printers.length === 1}>
    <div class="dash-grid">
    <div class="tiles">
      {#each printers as p (p.printer.id)}
        {@const st = gcodeStateInfo(p.gcodeState)}
        {@const online = p.connection.status === 'online'}
        {@const printing = online && jobActive(p.gcodeState)}
        {@const loaded = traysOf(p.printer.id)}
        {@const last = lastJob(p.printer.id)}
        {@const eta = printing ? formatEta(p.remainingMinutes) : null}
        <a class="card tile" href={printerPage(p.printer.id)}>
          <div class="tile-inner">
          <div class="shot">
            <div class="placeholder muted">
              <Icon name={p.camera === 'none' || !online ? 'printer' : 'camera'} size={28} />
            </div>
            {#if online && p.camera !== 'none' && !hidden && !broken[p.printer.id]}
              <img
                src={snapshotUrl(p)}
                alt=""
                loading="lazy"
                onerror={() => (broken = { ...broken, [p.printer.id]: true })}
              />
            {/if}
            {#if printing}
              <div class="shot-progress" aria-hidden="true"><div style="width:{p.percent ?? 0}%"></div></div>
            {/if}
          </div>

          <div class="body">
            <div class="head">
              <div class="titles">
                <h2>{p.printer.name}</h2>
                <span class="muted small">{p.printer.model} · {p.printer.ip}</span>
              </div>
              <ConnectionBadge connection={p.connection} />
            </div>

            {#if online}
              <div class="row badges">
                <span class="badge plain tone-{st.tone}">{st.label}</span>
                {#if p.hmsCount > 0}<span class="badge plain tone-warn">{t('printers.alerts', { count: p.hmsCount })}</span>{/if}
              </div>

              {#if printing}
                <div class="job">
                  <div class="row job-line">
                    <span class="task">{p.task ?? t('job.title')}</span>
                    <span class="spacer"></span>
                    <b class="num">{t('unit.percent', { value: p.percent ?? 0 })}</b>
                  </div>
                  <div class="progress"><div style="width:{p.percent ?? 0}%"></div></div>
                  <div class="row small muted job-line">
                    <span class="num">{t('job.layer', { layer: p.layer ?? '—', total: p.totalLayers ?? '—' })}</span>
                    <span class="spacer"></span>
                    <span class="num">
                      {t('job.left', { time: formatDuration(p.remainingMinutes) })}{#if eta}&nbsp;· {t('job.eta', { time: eta })}{/if}
                    </span>
                  </div>
                </div>
              {:else}
                <p class="muted small last">
                  {#if last}
                    {t('printers.lastPrint', { name: last.task ?? t('common.untitled'), when: formatTimeAgo(last.endedAt ?? last.startedAt) })}
                  {:else}
                    {t('printers.noPrintsYet')}
                  {/if}
                </p>
              {/if}

              <div class="temps small muted">
                <span>{t('temp.nozzle')} <b class="num">{deg(p.nozzle)}</b>{p.nozzleTarget ? ` / ${p.nozzleTarget}°` : ''}</span>
                <span>{t('temp.bed')} <b class="num">{deg(p.bed)}</b>{p.bedTarget ? ` / ${p.bedTarget}°` : ''}</span>
                {#if p.chamber !== null}<span>{t('temp.chamber')} <b class="num">{deg(p.chamber)}</b></span>{/if}
              </div>

              {#if loaded.length}
                <ul class="ams" aria-label={t('printers.filamentLoaded')}>
                  {#each loaded as tray (tray.tray)}
                    <li
                      class="ams-slot"
                      title="{tray.label} · {tray.name ?? tray.material}{tray.remainPercent !== null ? ` · ${t('unit.percent', { value: tray.remainPercent })}` : ''}"
                    >
                      <span class="swatch" style="background:{tray.color ?? 'transparent'}"></span>
                      <span class="ams-label">{tray.label}</span>
                    </li>
                  {/each}
                </ul>
              {/if}
            {:else if p.connection.error}
              <div class="alert error small">{p.connection.error}</div>
            {/if}
          </div>
          </div>
        </a>
      {/each}
    </div>

    {#if finished.length || low.length}
      <div class="extras">
        {#if finished.length}
          <section class="card stack recent">
            <header style="margin:0">
              <h2>{t('printers.recent')}</h2>
              <a class="small see-all" href="#/history">{t('printers.allHistory')} <Icon name="arrow-right" size={14} /></a>
            </header>
            <ul class="recent-list">
              {#each finished as job (job.id)}
                {@const js = jobStatusInfo(job.status)}
                <li>
                  <span class="badge tone-{js.tone}">{js.label}</span>
                  <span class="recent-name">
                    {job.task ?? t('common.untitled')}
                    {#if printers.length > 1}<span class="muted small"> · {job.printerName}</span>{/if}
                  </span>
                  <span class="muted small num">{formatMs(job.durationMs)} · {formatTimeAgo(job.endedAt ?? job.startedAt)}</span>
                </li>
              {/each}
            </ul>
          </section>
        {/if}
        {#if low.length}
          <section class="card stack low">
            <header style="margin:0">
              <h2 class="low-title"><Icon name="spool" size={18} /> {t('printers.lowTitle')}</h2>
              <a class="small see-all" href="#/filament">{t('printers.manageFilament')} <Icon name="arrow-right" size={14} /></a>
            </header>
            <ul class="recent-list">
              {#each low.slice(0, 5) as s (s.id)}
                <li>
                  <span class="swatch" style="background:{s.color}"></span>
                  <span class="recent-name">{spoolName(s)} <span class="muted small">· {s.material}</span></span>
                  <span class="small tone-warn num">{t('filament.ofWeight', { left: formatGrams(s.remainingG), total: formatGrams(s.weightG) })}</span>
                </li>
              {/each}
            </ul>
          </section>
        {/if}
      </div>
    {/if}
    </div>
    </div>
  {/if}
</div>

<style>
  .hint {
    margin: 0;
    max-width: 52ch;
  }
  .dash {
    container-type: inline-size;
  }
  .dash-grid {
    display: grid;
    gap: 16px;
    align-items: start;
  }
  .tiles {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(380px, 100%), 1fr));
    gap: 16px;
  }
  .single .tiles {
    grid-template-columns: minmax(0, 1fr);
  }
  /* One printer on a wide screen: a large tile, recent prints and low filament beside it. */
  @container (min-width: 1100px) {
    .single .dash-grid {
      grid-template-columns: minmax(0, 1fr) minmax(340px, 32%);
    }
    .single .extras {
      grid-template-columns: minmax(0, 1fr);
    }
  }
  .tile {
    container-type: inline-size;
    padding: 0;
    overflow: hidden;
    color: inherit;
    transition: border-color 0.12s;
  }
  .tile-inner {
    display: flex;
    flex-direction: column;
    height: 100%;
  }
  .tile:hover {
    border-color: var(--hover-border);
    text-decoration: none;
  }
  .shot {
    position: relative;
    aspect-ratio: 16 / 9;
    background: var(--card-2);
    border-bottom: 1px solid var(--border);
    overflow: hidden;
  }
  .shot img,
  .placeholder {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
  }
  .shot img {
    object-fit: cover;
  }
  .placeholder {
    display: grid;
    place-items: center;
    opacity: 0.6;
  }
  .shot-progress {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    height: 4px;
    background: rgb(0 0 0 / 35%);
  }
  .shot-progress > div {
    height: 100%;
    background: var(--accent);
    transition: width 0.4s;
  }
  .body {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 14px 16px 16px;
    min-width: 0;
  }
  /* A wide tile: the snapshot beside the details. */
  @container (min-width: 720px) {
    .tile-inner {
      flex-direction: row;
    }
    .shot {
      flex: 0 0 52%;
      align-self: stretch;
      min-height: 260px;
      border-bottom: none;
      border-right: 1px solid var(--border);
    }
    .body {
      flex: 1;
      padding: 18px 20px;
    }
  }
  .head {
    display: flex;
    align-items: flex-start;
    gap: 10px;
  }
  .titles {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
    flex: 1;
  }
  .titles h2 {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .badges {
    gap: 6px;
  }
  .job {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .job-line {
    flex-wrap: nowrap;
    gap: 8px;
  }
  .task {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
    font-weight: 500;
  }
  .last {
    margin: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .temps {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 14px;
  }
  .temps b {
    color: var(--text);
    font-weight: 600;
  }
  .ams {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .ams-slot {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 2px;
  }
  .ams-label {
    font-size: 0.7rem;
    color: var(--muted);
  }
  .swatch {
    display: inline-block;
    flex: none;
    width: 18px;
    height: 18px;
    border-radius: 50%;
    /* A ring that shows on white and black filament, in both themes. */
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--text) 30%, transparent);
  }
  .extras {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(420px, 100%), 1fr));
    gap: 16px;
    align-items: start;
  }
  .see-all {
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }
  .low-title {
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }
  .low-title :global(svg) {
    color: var(--warn);
  }
  /* Rows share columns, so names line up whatever the badge width. */
  .recent-list {
    display: grid;
    grid-template-columns: max-content minmax(0, 1fr) max-content;
    column-gap: 10px;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .recent-list li {
    display: grid;
    grid-template-columns: subgrid;
    grid-column: 1 / -1;
    align-items: center;
    padding: 8px 0;
    border-top: 1px solid var(--border);
    min-width: 0;
  }
  .recent-list li > :last-child {
    justify-self: end;
    text-align: right;
  }
  .recent-list li:first-child {
    border-top: none;
    padding-top: 0;
  }
  .recent-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .recent-list .badge {
    flex: none;
  }
  @media (max-width: 480px) {
    .recent-list li {
      row-gap: 2px;
    }
    .recent-list li > :last-child {
      grid-column: 2 / -1;
      justify-self: start;
      text-align: left;
    }
  }
</style>
