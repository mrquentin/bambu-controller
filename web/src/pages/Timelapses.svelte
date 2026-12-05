<script lang="ts">
  import { onMount } from 'svelte';
  import type { LibraryTimelapse, PrinterSummary, Timelapse } from '../../../shared/api.ts';
  import { printerPage } from '../../../shared/pages.ts';
  import { api } from '../lib/api';
  import { formatBytes } from '../lib/bambu';
  import { confirmAction } from '../lib/confirm.svelte';
  import { jobStatusInfo } from '../lib/history';
  import { formatDate, t } from '../lib/i18n.svelte';
  import { can } from '../lib/session.svelte';
  import { toast, toastError } from '../lib/toast.svelte';
  import Icon from '../components/Icon.svelte';
  import MediaViewer from '../components/MediaViewer.svelte';
  import { moveToLibrary as moveFilesToLibrary } from '../lib/library-move';

  /**
   * Every printer's timelapses, each with the print it was recorded for: those
   * still on the printer, and those moved to the library (kept on this server,
   * shown even while the printer is offline).
   */
  interface Section {
    printerId: number;
    name: string;
    online: boolean;
    videos: Timelapse[] | null;
    error: string | null;
  }

  /** A video in the gallery: on a printer (`printerId`), or in the library (`printerId` null). */
  interface Item {
    printerId: number | null;
    video: Timelapse;
  }

  let sections = $state<Section[] | null>(null);
  let saved = $state<LibraryTimelapse[]>([]);
  let libraryError = $state<string | null>(null);
  let error = $state<string | null>(null);
  let filter = $state<number | 'all' | 'library'>('all');
  let viewer = $state<{ printerId: number | null; dir: string; items: string[]; index: number } | null>(null);
  /** Printer videos being moved to the library. */
  let moving = $state(new Set<string>());
  /** Percent copied of each video being moved, while the printer reports it. */
  let movePercent = $state<Record<string, number>>({});

  const thumbnailUrl = (item: Item) =>
    item.printerId === null
      ? `/api/library/thumbnail?path=${encodeURIComponent(item.video.thumbnail!)}`
      : `/api/printers/${item.printerId}/timelapses/thumbnail?path=${encodeURIComponent(item.video.thumbnail!)}`;
  const downloadUrl = (item: Item) =>
    item.printerId === null
      ? `/api/library/download?path=${encodeURIComponent(item.video.path)}`
      : `/api/printers/${item.printerId}/files/download?path=${encodeURIComponent(item.video.path)}`;
  const itemKey = (item: Item) => `${item.printerId ?? 'library'}:${item.video.path}`;
  // Thumbnails that failed to load show the placeholder instead of a broken image.
  let failed = $state(new Set<string>());

  async function loadPrinter(section: Section, refresh = false) {
    if (!section.online) return;
    try {
      section.videos = await api<Timelapse[]>(`/api/printers/${section.printerId}/timelapses${refresh ? '?refresh=1' : ''}`);
      section.error = null;
    } catch (err) {
      section.error = (err as Error).message;
    }
  }

  async function loadLibrary() {
    try {
      saved = await api<LibraryTimelapse[]>('/api/library/timelapses');
      libraryError = null;
    } catch (err) {
      libraryError = (err as Error).message;
    }
  }

  async function load(refresh = false) {
    try {
      const printers = await api<PrinterSummary[]>('/api/printers');
      const previous = new Map((sections ?? []).map((s) => [s.printerId, s]));
      sections = printers.map((p) => ({
        printerId: p.printer.id,
        name: p.printer.name,
        online: p.connection.status === 'online',
        videos: previous.get(p.printer.id)?.videos ?? null,
        error: null,
      }));
      error = null;
      // One request per printer: a slow one doesn't hold the others back.
      await Promise.all([loadLibrary(), ...sections.map((s) => loadPrinter(s, refresh))]);
    } catch (err) {
      error = (err as Error).message;
    }
  }

  onMount(() => {
    load();
  });

  const byDate = (a: Item, b: Item) =>
    (b.video.job?.startedAt ?? 0) - (a.video.job?.startedAt ?? 0) || (b.video.modifiedAt ?? '').localeCompare(a.video.modifiedAt ?? '');

  /** A printer's videos: on the printer, then those of its in the library, newest first. */
  function itemsOf(section: Section): Item[] {
    const local = saved.filter((v) => v.printerId === section.printerId).map((video) => ({ printerId: null, video }));
    const remote = (section.videos ?? []).map((video) => ({ printerId: section.printerId, video }));
    return [...remote, ...local].sort(byDate);
  }

  /** Library videos of no known printer (deleted, renamed, or added by hand). */
  const unmatched = $derived(saved.filter((v) => v.printerId === null || !sections?.some((s) => s.printerId === v.printerId)));
  const visible = $derived((sections ?? []).filter((s) => filter === 'all' || s.printerId === filter));
  const count = $derived((sections ?? []).reduce((n, s) => n + (s.videos?.length ?? 0), 0) + saved.length);

  function open(section: Section | null, item: Item) {
    if (item.printerId === null) {
      const at = item.video.path.lastIndexOf('/');
      viewer = { printerId: null, dir: item.video.path.slice(0, at), items: [item.video.name], index: 0 };
      return;
    }
    const items = (section?.videos ?? []).map((v) => v.name);
    viewer = { printerId: item.printerId, dir: '/timelapse', items, index: items.indexOf(item.video.name) };
  }

  async function remove(section: Section | null, item: Item) {
    const ok = await confirmAction({
      title: t('timelapses.confirmDeleteTitle'),
      message: t(item.printerId === null ? 'files.confirmDeleteLibrary' : 'files.confirmDelete', { name: item.video.name }),
      confirmLabel: t('common.delete'),
      danger: true,
    });
    if (!ok) return;
    try {
      const path = encodeURIComponent(item.video.path);
      if (item.printerId === null) {
        await api(`/api/library?path=${path}`, { method: 'DELETE' });
        saved = saved.filter((v) => v.path !== item.video.path);
      } else {
        await api(`/api/printers/${item.printerId}/files?path=${path}`, { method: 'DELETE' });
        if (section) section.videos = (section.videos ?? []).filter((v) => v.path !== item.video.path);
      }
      toast(t('files.deleted'), 'success');
    } catch (err) {
      toastError(err);
    }
  }

  async function moveToLibrary(section: Section, item: Item) {
    const key = itemKey(item);
    moving = new Set(moving).add(key);
    try {
      const result = await moveFilesToLibrary(section.printerId, [item.video.path], (p) => {
        if (p.current === item.video.path && p.size) movePercent = { ...movePercent, [key]: Math.floor((p.bytes / p.size) * 100) };
      });
      if (result.failed.length) throw new Error(result.failed[0].error);
      toast(t('files.moved', { path: result.moved[0].to }), 'success');
      section.videos = (section.videos ?? []).filter((v) => v.path !== item.video.path);
      await loadLibrary();
    } catch (err) {
      toastError(err);
    } finally {
      moving.delete(key);
      moving = new Set(moving);
      delete movePercent[key];
    }
  }
</script>

{#snippet card(section: Section | null, item: Item)}
  {@const v = item.video}
  {@const st = v.job ? jobStatusInfo(v.job.status) : null}
  {@const inLibrary = item.printerId === null}
  <article class="video">
    <button class="thumb" onclick={() => open(section, item)} aria-label={t('files.play')}>
      {#if v.thumbnail && !failed.has(thumbnailUrl(item))}
        <img src={thumbnailUrl(item)} alt="" loading="lazy" onerror={() => (failed = new Set(failed).add(thumbnailUrl(item)))} />
      {:else}
        <span class="placeholder"><Icon name="film" size={36} /></span>
      {/if}
      <span class="play">▶</span>
      <span class="where badge plain" class:saved={inLibrary}>{inLibrary ? t('timelapses.inLibrary') : t('timelapses.onPrinter')}</span>
    </button>
    <div class="meta stack">
      {#if v.job}
        <b class="ellipsis" title={v.job.task ?? ''}>{v.job.task ?? t('common.untitled')}</b>
        <span class="row small">
          <span class="badge tone-{st!.tone}">{st!.label}</span>
          <span class="muted">{formatDate(v.job.startedAt, { dateStyle: 'medium', timeStyle: 'short' })}</span>
        </span>
      {:else}
        <b class="ellipsis" title={v.name}>{v.name}</b>
        <span class="muted small">{t('timelapses.unlinked')}</span>
      {/if}
      <span class="row small muted">
        <span>{formatBytes(v.size)}</span>
        <span class="spacer"></span>
        {#if !inLibrary && section && can('operator')}
          {@const busy = moving.has(itemKey(item))}
          <button class="small" onclick={() => moveToLibrary(section, item)} disabled={busy || !section.online} title={t('files.moveToLibraryHint')}>
            {busy ? (movePercent[itemKey(item)] !== undefined ? t('files.movingPercent', { percent: movePercent[itemKey(item)] }) : t('files.moving')) : t('files.moveToLibrary')}
          </button>
        {/if}
        <a class="btn small" href={downloadUrl(item)} title={t('common.download')} aria-label={t('common.download')}>⬇</a>
        {#if can('operator')}
          <button class="small ghost" onclick={() => remove(section, item)} title={t('common.delete')} aria-label={t('common.delete')}>✕</button>
        {/if}
      </span>
    </div>
  </article>
{/snippet}

<div class="container stack">
  <div class="row">
    <h1>{t('timelapses.title')}</h1>
    <span class="spacer"></span>
    {#if (sections?.length ?? 0) > 1 || unmatched.length}
      <select bind:value={filter} aria-label={t('timelapses.filter')}>
        <option value="all">{t('timelapses.allPrinters')}</option>
        {#each sections ?? [] as s (s.printerId)}<option value={s.printerId}>{s.name}</option>{/each}
        {#if unmatched.length}<option value="library">{t('files.library')}</option>{/if}
      </select>
    {/if}
    <button onclick={() => load(true)}>{t('common.reload')}</button>
  </div>
  <p class="muted small" style="margin:0">{t('timelapses.intro')}</p>

  {#if error}<div class="alert error">{error}</div>{/if}
  {#if libraryError}<div class="alert error small">{libraryError}</div>{/if}

  {#if sections === null && !error}
    <div class="empty">{t('common.loading')}</div>
  {:else if sections && sections.length === 0 && !unmatched.length}
    <div class="card empty">{t('filament.noPrinters')}</div>
  {:else}
    {#each filter === 'library' ? [] : visible as s (s.printerId)}
      {@const items = itemsOf(s)}
      <section class="card stack">
        <header style="margin:0">
          <h2><a href={printerPage(s.printerId)}>{s.name}</a></h2>
          {#if s.videos || items.length}<span class="muted small">{t('timelapses.count', { count: items.length })}</span>{/if}
        </header>
        {#if !s.online}
          <p class="muted small" style="margin:0">{t('timelapses.offline')}</p>
        {:else if s.error}
          <div class="alert error small">{s.error}</div>
        {:else if s.videos === null}
          <p class="muted small" style="margin:0">{t('files.connecting')}</p>
        {:else if items.length === 0}
          <p class="muted small" style="margin:0">{t('timelapses.none')}</p>
        {/if}
        {#if items.length}
          <div class="gallery">
            {#each items as item (itemKey(item))}
              {@render card(s, item)}
            {/each}
          </div>
        {/if}
      </section>
    {/each}
    {#if unmatched.length && (filter === 'all' || filter === 'library')}
      <section class="card stack">
        <header style="margin:0">
          <h2>{t('files.library')}</h2>
          <span class="muted small">{t('timelapses.count', { count: unmatched.length })}</span>
        </header>
        <p class="muted small" style="margin:0">{t('timelapses.libraryOther')}</p>
        <div class="gallery">
          {#each unmatched as video (video.path)}
            {@render card(null, { printerId: null, video })}
          {/each}
        </div>
      </section>
    {/if}
    {#if sections && count === 0 && sections.every((s) => s.videos !== null || !s.online)}
      <p class="muted small">{t('timelapses.howTo')}</p>
    {/if}
  {/if}
</div>

{#if viewer}
  <MediaViewer printerId={viewer.printerId} dir={viewer.dir} items={viewer.items} bind:index={viewer.index} onClose={() => (viewer = null)} />
{/if}

<style>
  .gallery {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(220px, 100%), 1fr));
    gap: 14px;
  }
  .video {
    display: flex;
    flex-direction: column;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    overflow: hidden;
    background: var(--bg-2);
    min-width: 0;
  }
  .thumb {
    position: relative;
    aspect-ratio: 16 / 9;
    padding: 0;
    border: none;
    border-radius: 0;
    background: #000;
    display: grid;
    place-items: center;
    overflow: hidden;
  }
  .thumb img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .placeholder {
    color: #6b7480;
  }
  .play {
    position: absolute;
    inset: auto auto 8px 8px;
    width: 30px;
    height: 30px;
    border-radius: 50%;
    display: grid;
    place-items: center;
    background: rgb(0 0 0 / 60%);
    color: #fff;
    font-size: 0.8rem;
  }
  .thumb:hover .play {
    background: var(--accent);
    color: var(--on-accent);
  }
  .where {
    position: absolute;
    inset: 8px 8px auto auto;
    background: rgb(0 0 0 / 60%);
    color: #fff;
  }
  .where.saved {
    background: var(--accent);
    color: var(--on-accent);
  }
  .meta {
    padding: 10px;
    gap: 6px;
  }
  .ellipsis {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
