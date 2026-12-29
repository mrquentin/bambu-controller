<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import type { PrinterDetail } from '../../../shared/api.ts';
  import { liveUpdates, printerCommands } from '../lib/api';
  import { PRINTER_TABS, printerPage, type PrinterTab } from '../../../shared/pages.ts';
  import { t, type MessageKey } from '../lib/i18n.svelte';
  import { slidingPill } from '../lib/motion';
  import ConnectionBadge from '../components/ConnectionBadge.svelte';
  import PageHeader from '../components/PageHeader.svelte';
  import IconButton from '../components/IconButton.svelte';
  import Icon from '../components/Icon.svelte';
  import Camera from '../components/Camera.svelte';
  import JobCard from '../components/JobCard.svelte';
  import Temperatures from '../components/Temperatures.svelte';
  import Fans from '../components/Fans.svelte';
  import Motion from '../components/Motion.svelte';
  import Ams from '../components/Ams.svelte';
  import Hms from '../components/Hms.svelte';
  import Files from '../components/Files.svelte';
  import Console from '../components/Console.svelte';
  import Info from '../components/Info.svelte';
  import History from '../components/History.svelte';
  import { can } from '../lib/session.svelte';

  let { id, tab }: { id: number; tab: PrinterTab } = $props();

  const TAB_LABELS: Record<PrinterTab, MessageKey> = {
    control: 'printer.tabControl',
    files: 'printer.tabFiles',
    history: 'printer.tabHistory',
    info: 'printer.tabInfo',
  };

  let data = $state<PrinterDetail | null>(null);
  let error = $state<string | null>(null);

  onMount(() =>
    liveUpdates<PrinterDetail>(
      `/api/printers/${id}`,
      (detail) => {
        data = detail;
        error = null;
      },
      (message) => (error = message),
    ),
  );

  const online = $derived(data?.connection.status === 'online');
  // Viewers see the controls, disabled: the server refuses their commands anyway.
  const controllable = $derived(online && can('operator'));
  const s = $derived(data?.state ?? {});

  // The full-width row (health alerts, filament) is empty without an AMS, a spool or alerts.
  const hasWide = $derived(
    (Array.isArray(s.hms) && s.hms.length > 0) || (Array.isArray(s.ams?.ams) && s.ams.ams.length > 0) || !!s.vt_tray,
  );

  const send = $derived(printerCommands(id));

  // A tab's content comes in from the side its tab is on. Not on the first
  // one: the page itself is already fading in.
  let lastTab = untrack(() => tab);
  let enterFrom = $state<-1 | 0 | 1>(0);
  $effect.pre(() => {
    if (tab === lastTab) return;
    enterFrom = PRINTER_TABS.indexOf(tab) > PRINTER_TABS.indexOf(lastTab) ? 1 : -1;
    lastTab = tab;
  });

  // Tab strip: on narrow screens it scrolls sideways. Fade the edge that has
  // more tabs behind it, and keep the current tab in view.
  let tabsEl = $state<HTMLElement>();
  let fadeStart = $state(false);
  let fadeEnd = $state(false);
  function updateFade() {
    if (!tabsEl) return;
    fadeStart = tabsEl.scrollLeft > 2;
    fadeEnd = tabsEl.scrollLeft + tabsEl.clientWidth < tabsEl.scrollWidth - 2;
  }
  $effect(() => {
    if (!tabsEl) return;
    void tab;
    tabsEl.querySelector<HTMLElement>('[aria-current="page"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    updateFade();
    const observer = new ResizeObserver(updateFade);
    observer.observe(tabsEl);
    return () => observer.disconnect();
  });
</script>

{#if error}
  <div class="container"><div class="alert error">{error}</div></div>
{:else if !data}
  <div class="empty">{t('printer.connecting')}</div>
{:else}
  <div class="container stack" class:switched={enterFrom !== 0} style:--enter-x="{enterFrom * 8}px">
    <PageHeader title={data.printer.name} crumbs={[{ label: t('nav.printers'), href: '#/' }]}>
      {#snippet badge()}<ConnectionBadge connection={data!.connection} />{/snippet}
      {#snippet description()}
        {data!.printer.model} · {data!.printer.ip} · <span class="mono serial">{data!.printer.serial}</span>
      {/snippet}
      {#snippet actions()}
        <button onclick={() => send({ action: 'refresh' }, t('printer.refreshRequested'))} disabled={!controllable}>
          <Icon name="refresh" size={16} />{t('printer.refresh')}
        </button>
        {#if can('admin')}<IconButton icon="pencil" label={t('common.edit')} href={printerPage(id, 'edit')} />{/if}
      {/snippet}
    </PageHeader>

    {#if data.connection.status !== 'online' && data.connection.error}
      <div class="alert error">{data.connection.error}</div>
    {:else if data.connection.status !== 'online'}
      <div class="alert warn">{t('printer.notConnected', { ip: data.printer.ip })}</div>
    {/if}

    {#if !can('operator')}
      <div class="alert info small">{t('printer.readOnly')}</div>
    {/if}

    <nav class="tabs" class:fade-start={fadeStart} class:fade-end={fadeEnd} aria-label={t('printer.sections')} use:slidingPill bind:this={tabsEl} onscroll={updateFade}>
      {#each PRINTER_TABS as tb}
        <a href={printerPage(id, tb)} class:current={tab === tb} aria-current={tab === tb ? 'page' : undefined}>
          {t(TAB_LABELS[tb])}
          {#if tb === 'control' && Array.isArray(s.hms) && s.hms.length > 0}<span class="dot" title={t('printer.healthAlerts')}></span>{/if}
        </a>
      {/each}
    </nav>

    {#if tab === 'control'}
      <!-- Row-based grid: cards that sit side by side share a row, so their
           bottoms line up without leaving a big gap under the shorter column. -->
      <div class="control" class:no-wide={!hasWide}>
        <div class="area-camera"><Camera printerId={id} kind={data.camera.kind} error={data.camera.error} /></div>
        <div class="area-side col">
          <Temperatures state={s} online={controllable} {send} chamberControl={data.capabilities.chamberControl} />
          <Fans state={s} online={controllable} {send} />
        </div>
        <div class="area-job"><JobCard state={s} online={controllable} {send} printerId={id} log={data.log} /></div>
        <div class="area-motion"><Motion state={s} online={controllable} {send} /></div>
        <div class="area-wide col"><Hms state={s} /><Ams state={s} online={controllable} {send} /></div>
      </div>
    {:else if tab === 'files'}
      <Files printerId={id} {online} />
    {:else if tab === 'history'}
      <History printerId={id} refreshKey={s.gcode_state} />
    {:else}
      <div class="layout info">
        <div class="col"><Info state={s} modules={data.modules} connection={data.connection} /></div>
        <div class="col"><Console log={data.log} online={controllable} {send} /></div>
      </div>
    {/if}
  </div>
{/if}

<style>
  .layout {
    display: grid;
    gap: 16px;
    /* Columns share the row height; the last card in each column stretches
       so both columns end on the same line. */
    align-items: stretch;
  }
  .serial {
    opacity: 0.85;
  }

  /* Control tab. Row-based grid: cards that sit side by side share a row, so
     their bottoms line up without a big gap under the shorter column.
     Desktop: camera | temperatures + fans, then job | motion, then filament. */
  .control {
    display: grid;
    grid-template-columns: minmax(0, 1.5fr) minmax(320px, 1fr);
    grid-template-areas:
      'camera side'
      'job motion'
      'wide wide';
    gap: 16px;
  }
  .control.no-wide {
    grid-template-areas:
      'camera side'
      'job motion';
  }
  .area-camera {
    grid-area: camera;
  }
  .area-side {
    grid-area: side;
  }
  .area-job {
    grid-area: job;
  }
  .area-motion {
    grid-area: motion;
  }
  .area-wide {
    grid-area: wide;
  }
  .control.no-wide .area-wide {
    display: none;
  }
  /* Single cards fill their grid cell so neighbours end at the same line. */
  .control > div:not(.col) {
    display: flex;
    flex-direction: column;
  }
  .control > div:not(.col) > :global(*) {
    flex: 1;
  }
  .layout.info {
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  }
  .col {
    display: flex;
    flex-direction: column;
    gap: 16px;
    min-width: 0;
  }
  .col > :global(:last-child) {
    flex: 1;
  }

  /* Very wide screens: a big camera over two columns with every control
     stacked on its right, then the job and the filament under the camera. */
  @media (min-width: 1800px) {
    .control {
      grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) minmax(380px, 0.8fr);
      grid-template-rows: auto 1fr auto;
      grid-template-areas:
        'camera camera side'
        'camera camera motion'
        'job wide wide';
    }
    .control.no-wide {
      grid-template-areas:
        'camera camera side'
        'camera camera motion'
        'job job motion';
    }
    .area-side > :global(:last-child) {
      flex: 0 0 auto;
    }
    /* Job and filament sit side by side: the job card keeps its own height. */
    .area-job {
      align-self: start;
    }
  }

  /* Tabs */
  .tabs {
    position: relative;
    display: flex;
    gap: 4px;
    border-bottom: 1px solid var(--border);
    overflow-x: auto;
    scrollbar-width: none;
    --fade: 28px;
  }
  .tabs::-webkit-scrollbar {
    display: none;
  }
  .tabs.fade-end {
    mask-image: linear-gradient(to right, #000 calc(100% - var(--fade)), transparent);
  }
  .tabs.fade-start {
    mask-image: linear-gradient(to right, transparent, #000 var(--fade));
  }
  .tabs.fade-start.fade-end {
    mask-image: linear-gradient(to right, transparent, #000 var(--fade), #000 calc(100% - var(--fade)), transparent);
  }
  .tabs a {
    position: relative;
    padding: 10px 16px;
    color: var(--muted);
    font-weight: 500;
    border-bottom: 2px solid transparent;
    margin-bottom: -1px;
    white-space: nowrap;
    flex: none;
  }
  .tabs a:hover {
    color: var(--text);
    text-decoration: none;
  }
  .tabs a.current {
    color: var(--text);
  }
  /* Underline of the current tab (see slidingPill). */
  .tabs::after {
    content: '';
    position: absolute;
    left: 0;
    bottom: 0;
    height: 2px;
    width: var(--pill-w, 0);
    transform: translateX(var(--pill-x, 0));
    background: var(--accent);
  }
  .tabs:global([data-pill='ready'])::after {
    transition:
      transform var(--dur-fast) var(--ease-out),
      width var(--dur-fast) var(--ease-out);
  }
  .switched > .tabs ~ :global(:not(.modal-backdrop)) {
    --enter-y: 0;
    animation: enter 200ms var(--ease-out);
  }
  @media (prefers-reduced-motion: reduce) {
    .tabs:global([data-pill='ready'])::after {
      transition: none;
    }
    .switched > .tabs ~ :global(:not(.modal-backdrop)) {
      animation: none;
    }
  }
  .dot {
    display: inline-block;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--warn);
    margin-left: 4px;
    vertical-align: middle;
  }

  /* Tablet: camera spans the full width, the remaining cards pair up. */
  @media (max-width: 1100px) {
    .control,
    .control.no-wide {
      grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
      grid-template-areas:
        'camera camera'
        'side side'
        'job motion'
        'wide wide';
    }
    .area-side {
      display: grid;
      grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    }
  }
  @media (max-width: 900px) {
    .layout.info {
      grid-template-columns: minmax(0, 1fr);
    }
  }
  /* Phone: a single column, ordered by what matters most while printing. */
  @media (max-width: 700px) {
    .control,
    .control.no-wide {
      grid-template-columns: minmax(0, 1fr);
      grid-template-areas:
        'camera'
        'job'
        'side'
        'motion'
        'wide';
      gap: 12px;
    }
    .area-side {
      display: flex;
      gap: 12px;
    }
    .tabs {
      gap: 0;
    }
    .tabs a {
      padding: 10px 12px;
    }
  }
</style>
