<script lang="ts">
  import type { PrinterSummary, PrinterTrays } from '../../../shared/api.ts';
  import { jobActive } from '../../../shared/printer.ts';
  import { printerPage } from '../../../shared/pages.ts';
  import { api } from '../lib/api';
  import { dock } from '../lib/dock.svelte';
  import { t, type MessageKey } from '../lib/i18n.svelte';
  import { backdrop } from '../lib/motion';
  import { printerRoute, route } from '../lib/router.svelte';
  import Icon, { type IconName } from './Icon.svelte';

  /** Views of the app; `match` tells whether the current path belongs to one. */
  const VIEWS: { href: string; icon: IconName; label: MessageKey; match: (path: string) => boolean }[] = [
    { href: '#/', icon: 'printer', label: 'nav.printers', match: (p) => p === '/' || p === '/add' || printerRoute(p) !== null || p.startsWith('/printer/') },
    { href: '#/history', icon: 'history', label: 'nav.history', match: (p) => p === '/history' },
    { href: '#/filament', icon: 'spool', label: 'nav.filament', match: (p) => p === '/filament' },
    { href: '#/timelapses', icon: 'film', label: 'nav.timelapses', match: (p) => p === '/timelapses' },
    { href: '#/library', icon: 'library', label: 'nav.library', match: (p) => p === '/library' },
  ];

  const open = $derived(dock.expanded || dock.drawer);
  const current = $derived(printerRoute(route.path)?.id ?? null);

  let printers = $state<PrinterSummary[]>([]);

  async function load() {
    try {
      printers = await api<PrinterSummary[]>('/api/printers');
    } catch {
      // The printer list page reports errors; the dock just keeps what it has.
    }
  }

  // The printer list only shows with labels: poll while it does.
  $effect(() => {
    if (!open) return;
    load();
    const timer = setInterval(load, 10_000);
    return () => clearInterval(timer);
  });

  /** Trays holding filament that isn't in the inventory: a badge on Filament. */
  let unknownTrays = $state(0);
  async function loadTrays() {
    try {
      const all = await api<PrinterTrays[]>('/api/filament/trays');
      unknownTrays = all.reduce((n, p) => n + p.trays.filter((tr) => tr.material !== null && tr.spool === null).length, 0);
    } catch {}
  }
  $effect(() => {
    void route.path; // back from the Filament page: refresh at once
    loadTrays();
    const timer = setInterval(loadTrays, 30_000);
    return () => clearInterval(timer);
  });

  // Phones: navigating closes the drawer.
  $effect(() => {
    void route.path;
    dock.drawer = false;
  });

  function tone(p: PrinterSummary) {
    if (p.connection.status === 'error') return 'danger';
    if (p.connection.status !== 'online') return 'muted';
    if (p.hmsCount > 0) return 'warn';
    return jobActive(p.gcodeState) ? 'accent' : 'ok';
  }
</script>

<svelte:window onkeydown={(e) => e.key === 'Escape' && dock.drawer && (dock.drawer = false)} />

{#if dock.drawer}
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
  <div class="backdrop" transition:backdrop onclick={() => (dock.drawer = false)}></div>
{/if}

<aside id="dock" class="dock" class:expanded={dock.expanded} class:drawer={dock.drawer} aria-label={t('dock.label')}>
  <nav class="views">
    {#each VIEWS as v (v.href)}
      {@const active = v.match(route.path)}
      {@const badge = v.icon === 'spool' ? unknownTrays : 0}
      <a
        class="item"
        href={v.href}
        class:current={active}
        aria-current={active ? 'page' : undefined}
        title={open ? (badge ? t('dock.unknownTrays', { count: badge }) : undefined) : t(v.label)}
      >
        <span class="icon-wrap">
          <Icon name={v.icon} />
          {#if badge && !open}<span class="badge-dot" aria-hidden="true"></span>{/if}
        </span>
        <span class="label">{t(v.label)}</span>
        {#if badge}<span class="count" aria-label={t('dock.unknownTrays', { count: badge })}>{badge}</span>{/if}
      </a>
      {#if v.icon === 'printer' && open && printers.length > 0}
        <div class="printers">
          {#each printers as p (p.printer.id)}
            {@const printing = p.connection.status === 'online' && jobActive(p.gcodeState)}
            <a
              class="printer"
              href={printerPage(p.printer.id)}
              class:current={current === p.printer.id}
              aria-current={current === p.printer.id ? 'page' : undefined}
            >
              <span class="dot tone-{tone(p)}" aria-hidden="true"></span>
              <span class="name">{p.printer.name}</span>
              {#if printing}<span class="muted small">{t('unit.percent', { value: p.percent ?? 0 })}</span>{/if}
            </a>
          {/each}
        </div>
      {/if}
    {/each}
  </nav>
  <span class="spacer"></span>
  <a class="item" href="#/settings" class:current={route.path.startsWith('/settings')} title={open ? undefined : t('nav.settings')}>
    <Icon name="settings" />
    <span class="label">{t('nav.settings')}</span>
  </a>
</aside>

<style>
  .dock {
    --dock-width: 232px;
    --rail-width: 60px;
    position: sticky;
    top: calc(var(--offline-banner-height, 0px) + var(--topbar-height));
    height: calc(100dvh - var(--offline-banner-height, 0px) - var(--topbar-height));
    width: var(--rail-width);
    flex: none;
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 10px 8px;
    border-right: 1px solid var(--border);
    background: var(--bg-2);
    overflow-y: auto;
    overflow-x: hidden;
    scrollbar-width: thin;
    transition: width var(--dur-quick) var(--ease-out);
  }
  .dock.expanded {
    width: var(--dock-width);
  }
  .views {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .item {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 9px 12px;
    border-radius: var(--radius-sm);
    color: var(--muted);
    font-weight: 500;
    white-space: nowrap;
  }
  .item:hover {
    background: var(--hover);
    color: var(--text);
    text-decoration: none;
  }
  .item.current {
    background: var(--card-2);
    color: var(--text);
    box-shadow: inset 3px 0 0 var(--accent);
  }
  .icon-wrap {
    position: relative;
    display: inline-flex;
  }
  .badge-dot {
    position: absolute;
    top: -2px;
    right: -3px;
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--warn);
    box-shadow: 0 0 0 2px var(--bg-2);
  }
  .count {
    margin-left: auto;
    min-width: 20px;
    padding: 0 6px;
    border-radius: 999px;
    background: var(--warn);
    color: var(--on-warn);
    font-size: 0.75rem;
    font-weight: 700;
    text-align: center;
  }
  .dock:not(.expanded):not(.drawer) .count,
  .dock:not(.expanded):not(.drawer) .label,
  .dock:not(.expanded):not(.drawer) .printers {
    display: none;
  }
  .printers {
    display: flex;
    flex-direction: column;
    gap: 1px;
    margin: 2px 0 6px 22px;
    padding-left: 10px;
    border-left: 1px solid var(--border);
  }
  .printer {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 5px 8px;
    border-radius: var(--radius-sm);
    color: var(--muted);
    font-size: 0.88rem;
    min-width: 0;
  }
  .printer:hover {
    background: var(--hover);
    color: var(--text);
    text-decoration: none;
  }
  .printer.current {
    color: var(--text);
    background: var(--card-2);
  }
  .name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    flex: none;
    background: var(--muted);
  }
  .dot.tone-ok {
    background: var(--ok);
  }
  .dot.tone-accent {
    background: var(--info);
  }
  .dot.tone-warn {
    background: var(--warn);
  }
  .dot.tone-danger {
    background: var(--danger);
  }
  .backdrop {
    display: none;
  }

  /* Phones: a drawer over the page, from the left. */
  @media (max-width: 700px) {
    .dock,
    .dock.expanded {
      position: fixed;
      left: 0;
      z-index: 30;
      width: min(280px, 85vw);
      transform: translateX(-100%);
      visibility: hidden;
      transition: transform var(--dur-fast) var(--ease-out), visibility var(--dur-fast);
      box-shadow: 8px 0 24px var(--shadow);
    }
    .dock.drawer {
      transform: none;
      visibility: visible;
    }
    .backdrop {
      display: block;
      position: fixed;
      inset: 0;
      z-index: 29;
      background: rgb(0 0 0 / 35%);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .dock,
    .dock.expanded {
      transition: none;
    }
  }
</style>
