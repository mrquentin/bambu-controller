<script lang="ts">
  import type { JobPage, PrintJob, PrinterDetail } from '../../../shared/api.ts';
  import { LIGHT_NODES, type LightNode } from '../../../shared/commands.ts';
  import { jobActive, jobPrinting, printErrorCode } from '../../../shared/printer.ts';
  import { api, type SendFn } from '../lib/api';
  import { jobStatusInfo } from '../lib/history';
  import { printerPage } from '../../../shared/pages.ts';
  import { SPEED_LEVELS, formatDuration, formatEta, gcodeStateInfo, stageLabel } from '../lib/bambu';
  import { skipReplyError } from '../lib/skip-objects';
  import { toast } from '../lib/toast.svelte';
  import { formatDate, formatTimeAgo, t, type MessageKey } from '../lib/i18n.svelte';
  import { confirmAction } from '../lib/confirm.svelte';
  import Icon from './Icon.svelte';
  import SkipObjects from './SkipObjects.svelte';
  import Trans from './Trans.svelte';

  let {
    state: s,
    online,
    send,
    printerId,
    log = [],
  }: { state: Record<string, any>; online: boolean; send: SendFn; printerId: number; log?: PrinterDetail['log'] } =
    $props();

  const st = $derived(gcodeStateInfo(s.gcode_state));
  const active = $derived(jobActive(s.gcode_state));
  const paused = $derived(s.gcode_state === 'PAUSE');
  const stage = $derived(stageLabel(s));
  const eta = $derived(formatEta(s.mc_remaining_time));
  const lights = $derived<{ node: LightNode; mode: string }[]>(
    Array.isArray(s.lights_report) ? s.lights_report.filter((l: { node: string }) => (LIGHT_NODES as readonly string[]).includes(l.node)) : [],
  );

  // With no job to show, the last one from the history fills the card.
  const showsJob = $derived(active || s.gcode_state === 'FINISH' || s.gcode_state === 'FAILED');
  // Primitive: the effect below only re-runs when the state really changes, not on every report.
  const gcodeState = $derived<string | undefined>(s.gcode_state);
  let lastJob = $state<PrintJob | null>(null);
  $effect(() => {
    if (showsJob) return;
    void gcodeState;
    let cancelled = false;
    api<JobPage>(`/api/printers/${printerId}/history?limit=1`)
      .then((page) => !cancelled && (lastJob = page.jobs[0] ?? null))
      .catch(() => {});
    return () => (cancelled = true);
  });
  const lastStatus = $derived(lastJob ? jobStatusInfo(lastJob.status) : null);

  async function stop() {
    const ok = await confirmAction({
      title: t('job.confirmStopTitle'),
      message: t('job.confirmStop', { name: s.subtask_name || s.gcode_file || t('job.title') }),
      confirmLabel: t('job.stopPrint'),
      danger: true,
    });
    if (ok) await send({ action: 'stop' }, t('job.stopRequested'));
  }

  // Skip objects: only while printing. Printer rejections arrive in the command log.
  const canSkip = $derived(jobPrinting(s.gcode_state));
  let skipOpen = $state(false);
  let skipSentAt = 0;
  let skipReported = 0;

  async function skip(ids: number[]) {
    // Server timestamps: only replies logged after this point count.
    skipSentAt = log.reduce((max, e) => Math.max(max, e.at), 0) || 1;
    return send({ action: 'skipObjects', ids }, t('job.skipping', { count: ids.length }));
  }

  $effect(() => {
    for (const entry of log) {
      if (!skipSentAt || entry.at <= skipSentAt || entry.at <= skipReported) continue;
      const error = skipReplyError(entry);
      if (error === null) continue;
      skipReported = entry.at;
      toast(t('job.skipRefused', { error }), 'error');
    }
  });

  const LIGHTS: Record<LightNode, MessageKey> = {
    chamber_light: 'job.chamberLight',
    chamber_light2: 'job.chamberLight2',
    work_light: 'job.workLight',
  };
</script>

<section class="card stack job">
  <header style="margin:0">
    <h2>{t('job.title')}</h2>
    <span class="badge plain tone-{st.tone}">{st.label}</span>
  </header>

  {#if showsJob}
    <div class="stack" style="gap:6px">
      <div class="row">
        <b class="task">{s.subtask_name || s.gcode_file || t('job.title')}</b>
        <span class="spacer"></span>
        <b class="num" style="font-size:1.3rem">{t('unit.percent', { value: s.mc_percent ?? 0 })}</b>
      </div>
      <div class="progress"><div style="width:{s.mc_percent ?? 0}%"></div></div>
      <div class="row small muted num">
        <span>{t('job.layer', { layer: s.layer_num ?? '—', total: s.total_layer_num ?? '—' })}</span>
        <span class="spacer"></span>
        <span>{t('job.left', { time: formatDuration(s.mc_remaining_time) })}{eta ? ` · ${t('job.eta', { time: eta })}` : ''}</span>
      </div>
      {#if stage && active}<div class="small">{t('job.stage')} <b>{stage}</b></div>{/if}
      {#if s.print_error}<div class="alert error small">{t('job.printError', { code: printErrorCode(s.print_error) })}</div>{/if}
    </div>
  {:else}
    {#if lastJob && lastStatus}
      <div class="last">
        <span class="muted small">{t('job.lastPrint')}</span>
        <div class="row">
          <b class="task">{lastJob.task || lastJob.gcodeFile || t('common.untitled')}</b>
          <span class="badge plain tone-{lastStatus.tone}">{lastStatus.label}</span>
        </div>
        <span class="muted small" title={formatDate(lastJob.endedAt ?? lastJob.startedAt)}>
          {formatTimeAgo(lastJob.endedAt ?? lastJob.startedAt)}
        </span>
      </div>
    {/if}
    <p class="muted small" style="margin:0">
      <Trans key="job.noActive">
        {#snippet files()}<a href={printerPage(printerId, 'files')}>{t('printer.tabFiles')}</a>{/snippet}
        {#snippet library()}<a href="#/library">{t('nav.library')}</a>{/snippet}
      </Trans>
    </p>
  {/if}

  <div class="controls">
    <div class="row actions">
      {#if paused}
        <button class="primary" onclick={() => send({ action: 'resume' }, t('job.resumeRequested'))} disabled={!online}>
          <Icon name="play" size={16} />{t('job.resume')}
        </button>
      {:else}
        <button onclick={() => send({ action: 'pause' }, t('job.pauseRequested'))} disabled={!online || !active}>
          <Icon name="pause" size={16} />{t('job.pause')}
        </button>
      {/if}
      <button class="danger" onclick={stop} disabled={!online || !active}><Icon name="stop" size={16} />{t('job.stop')}</button>
      {#if canSkip}
        <button onclick={() => (skipOpen = true)} disabled={!online} title={t('job.skipObjectsTitle')}>{t('job.skipObjects')}</button>
      {/if}
    </div>
    <div class="lights">
      {#each lights as l (l.node)}
        <button
          class="small"
          class:active={l.mode === 'on'}
          aria-pressed={l.mode === 'on'}
          onclick={() => send({ action: 'light', node: l.node, on: l.mode !== 'on' })}
          disabled={!online}
          title={t('job.toggleLight', { light: t(LIGHTS[l.node]) })}
        >
          <Icon name="lightbulb" size={16} /><span class="label">{t(LIGHTS[l.node])}</span>
        </button>
      {:else}
        <button class="small" onclick={() => send({ action: 'light', node: 'chamber_light', on: true })} disabled={!online}>
          <Icon name="lightbulb" size={16} />{t('common.on')}
        </button>
        <button class="small" onclick={() => send({ action: 'light', node: 'chamber_light', on: false })} disabled={!online}>{t('common.off')}</button>
      {/each}
    </div>
  </div>

  <div class="stack" style="gap:6px;margin-top:auto">
    <span class="muted small">{t('job.speed')}</span>
    <div class="speeds">
      {#each SPEED_LEVELS as lvl}
        <button
          class="small"
          class:active={s.spd_lvl === lvl.level}
          onclick={() => send({ action: 'speed', level: lvl.level })}
          disabled={!online}
        >
          {t(lvl.key)} <span class="muted">{t('unit.percent', { value: lvl.pct })}</span>
        </button>
      {/each}
    </div>
  </div>
</section>

{#if skipOpen}
  <SkipObjects {printerId} state={s} {online} onSkip={skip} onClose={() => (skipOpen = false)} />
{/if}

<style>
  .task {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
    flex: 1;
  }
  .speeds {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: 6px;
  }
  .job {
    container-type: inline-size;
  }
  .controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px 16px;
  }
  .lights {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .last {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 10px 12px;
    border-radius: var(--radius-sm);
    background: var(--card-2);
  }
  @container (max-width: 460px) {
    .speeds {
      grid-template-columns: repeat(2, 1fr);
    }
    /* Narrow card: the light toggles share one row in equal columns. */
    .lights {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(0, 1fr));
      width: 100%;
    }
    .lights button {
      min-width: 0;
      height: 100%;
      white-space: normal;
      line-height: 1.2;
      text-align: left;
    }
  }
</style>
