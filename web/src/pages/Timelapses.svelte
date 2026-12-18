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
  import EmptyState from '../components/EmptyState.svelte';
  import Icon from '../components/Icon.svelte';
  import IconButton from '../components/IconButton.svelte';
  import MediaViewer from '../components/MediaViewer.svelte';
  import PageHeader from '../components/PageHeader.svelte';
  import Segmented from '../components/Segmented.svelte';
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

  /** Printers name their timelapses after the time they started recording: video_2026-11-24_07-33-02.mp4. */
  const NAME_DATE = /(\d{4})-(\d{2})-(\d{2})[_ T-](\d{2})[-_:](\d{2})[-_:](\d{2})/;

  /** When a video was recorded: its print's start, the date in its name, or its file date (0: unknown). */
  function recordedAt(video: Timelapse): number {
    if (video.job) return video.job.startedAt;
    const m = NAME_DATE.exec(video.name);
    if (m) return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
    // Printers may only give the FTP listing's text ("Jan 01 12:00"): not a date to trust.
    return video.modifiedAt && /^\d{4}-\d{2}-\d{2}T/.test(video.modifiedAt) ? Date.parse(video.modifiedAt) || 0 : 0;
  }
  const friendlyDate = (at: number) => `${formatDate(at, { dateStyle: 'medium' })} · ${formatDate(at, { timeStyle: 'short' })}`;

  const byDate = (a: Item, b: Item) => recordedAt(b.video) - recordedAt(a.video) || b.video.name.localeCompare(a.video.name);

  /** Only the videos linked to a print, or all of them. */
  let show = $state<'all' | 'linked'>('all');
  const keep = (item: Item) => show === 'all' || item.video.job !== null;

  /** A printer's videos: on the printer and those of its in the library, newest first. */
  function itemsOf(section: Section): Item[] {
    const local = saved.filter((v) => v.printerId === section.printerId).map((video) => ({ printerId: null, video }));
    const remote = (section.videos ?? []).map((video) => ({ printerId: section.printerId, video }));
    return [...remote, ...local].filter(keep).sort(byDate);
  }

  /** Cards are shown a page at a time (per section): a gallery of hundreds of videos is long. */
  const PAGE = 24;
  let limits = $state<Record<string, number>>({});
  const limitOf = (key: string) => limits[key] ?? PAGE;

  /** Videos by month (newest first), with the month's heading. */
  function byMonth(items: Item[]): { key: string; label: string; items: Item[] }[] {
    const groups: { key: string; label: string; items: Item[] }[] = [];
    for (const item of items) {
      const at = recordedAt(item.video);
      const key = at ? `${new Date(at).getFullYear()}-${new Date(at).getMonth()}` : 'unknown';
      let group = groups.at(-1);
      if (group?.key !== key) {
        group = { key, label: at ? formatDate(at, { month: 'long', year: 'numeric' }) : t('timelapses.undated'), items: [] };
        groups.push(group);
      }
      group.items.push(item);
    }
    return groups;
  }

  /** Library videos of no known printer (deleted, renamed, or added by hand). */
  const unmatched = $derived(saved.filter((v) => v.printerId === null || !sections?.some((s) => s.printerId === v.printerId)));
  const unmatchedItems = $derived(unmatched.map((video): Item => ({ printerId: null, video })).filter(keep).sort(byDate));
  const visible = $derived((sections ?? []).filter((s) => filter === 'all' || s.printerId === filter));
  const count = $derived((sections ?? []).reduce((n, s) => n + (s.videos?.length ?? 0), 0) + saved.length);
  const all = $derived([...(sections ?? []).flatMap((s) => s.videos ?? []), ...saved]);
  /** Every printer answered (or is offline): an empty gallery is really empty. */
  const settled = $derived(sections !== null && sections.every((s) => s.videos !== null || !s.online || s.error));
  /** Offer the "linked" filter only when it would change something. */
  const linkable = $derived(all.some((v) => v.job) && all.some((v) => !v.job));
  /** Where a video is (printer or library) is only worth a badge when both kinds are shown. */
  const mixed = $derived(saved.length > 0 && (sections ?? []).some((s) => s.videos?.length));

  /** The viewer steps through the videos of the same folder, in the gallery's order. */
  function open(section: Section | null, item: Item) {
    const newest = (a: Timelapse, b: Timelapse) => byDate({ printerId: null, video: a }, { printerId: null, video: b });
    if (item.printerId === null) {
      const dir = item.video.path.slice(0, item.video.path.lastIndexOf('/'));
      const items = saved.filter((v) => v.path === `${dir}/${v.name}`).sort(newest).map((v) => v.name);
      viewer = { printerId: null, dir, items, index: Math.max(0, items.indexOf(item.video.name)) };
      return;
    }
    const items = [...(section?.videos ?? [])].sort(newest).map((v) => v.name);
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
  {@const at = recordedAt(v)}
  {@const title = v.job ? (v.job.task ?? t('common.untitled')) : at ? friendlyDate(at) : v.name}
  <article class="video">
    <button class="thumb" onclick={() => open(section, item)} aria-label="{t('files.play')}: {title}" title={v.name}>
      {#if v.thumbnail && !failed.has(thumbnailUrl(item))}
        <img src={thumbnailUrl(item)} alt="" loading="lazy" decoding="async" onerror={() => (failed = new Set(failed).add(thumbnailUrl(item)))} />
      {:else}
        <span class="placeholder"><Icon name="film" size={36} /></span>
      {/if}
      <span class="play"><Icon name="play" size={14} /></span>
      {#if mixed}
        <span class="where badge plain" class:saved={inLibrary}>{inLibrary ? t('timelapses.inLibrary') : t('timelapses.onPrinter')}</span>
      {/if}
    </button>
    <div class="meta">
      <b class="ellipsis" title={v.name}>{title}</b>
      {#if v.job}
        <span class="row small when">
          <span class="badge tone-{st!.tone}">{st!.label}</span>
          <span class="muted ellipsis">{friendlyDate(v.job.startedAt)}</span>
        </span>
      {/if}
      <span class="row small muted foot">
        <span class="num">{formatBytes(v.size)}</span>
        <span class="spacer"></span>
        {#if !inLibrary && section && can('operator')}
          {@const busy = moving.has(itemKey(item))}
          <button class="small" onclick={() => moveToLibrary(section, item)} disabled={busy || !section.online} title={t('files.moveToLibraryHint')}>
            {busy ? (movePercent[itemKey(item)] !== undefined ? t('files.movingPercent', { percent: movePercent[itemKey(item)] }) : t('files.moving')) : t('files.moveToLibrary')}
          </button>
        {/if}
        <IconButton icon="download" label={t('common.download')} variant="ghost" size="small" href={downloadUrl(item)} />
        {#if can('operator')}
          <IconButton icon="trash" label={t('common.delete')} variant="ghost" class="danger" size="small" onclick={() => remove(section, item)} />
        {/if}
      </span>
    </div>
  </article>
{/snippet}

{#snippet gallery(key: string, section: Section | null, items: Item[])}
  {@const limit = limitOf(key)}
  {#each byMonth(items.slice(0, limit)) as group (group.key)}
    <div class="month">
      <h3 class="month-title">{group.label}</h3>
      <div class="gallery">
        {#each group.items as item (itemKey(item))}
          {@render card(section, item)}
        {/each}
      </div>
    </div>
  {/each}
  {#if items.length > limit}
    <div class="more">
      <button onclick={() => (limits = { ...limits, [key]: limit + PAGE * 2 })}>
        <Icon name="chevron-down" size={18} />{t('timelapses.showMore', { count: Math.min(PAGE * 2, items.length - limit) })}
      </button>
      <span class="muted small">{t('timelapses.shown', { shown: limit, total: items.length })}</span>
    </div>
  {/if}
{/snippet}

<div class="container stack">
  <PageHeader title={t('timelapses.title')} subtitle={t('timelapses.intro')}>
    {#snippet actions()}
      {#if linkable}
        <Segmented
          label={t('timelapses.show')}
          value={show}
          onchange={(v) => (show = v)}
          options={[
            { value: 'all', label: t('timelapses.all') },
            { value: 'linked', label: t('timelapses.linkedOnly') },
          ]}
        />
      {/if}
      {#if (sections?.length ?? 0) > 1 || unmatched.length}
        <select bind:value={filter} aria-label={t('timelapses.filter')}>
          <option value="all">{t('timelapses.allPrinters')}</option>
          {#each sections ?? [] as s (s.printerId)}<option value={s.printerId}>{s.name}</option>{/each}
          {#if unmatched.length}<option value="library">{t('files.library')}</option>{/if}
        </select>
      {/if}
      <IconButton icon="refresh" label={t('common.reload')} onclick={() => load(true)} />
    {/snippet}
  </PageHeader>

  {#if error}<div class="alert error">{error}</div>{/if}
  {#if libraryError}<div class="alert error small">{libraryError}</div>{/if}

  {#if sections === null && !error}
    <div class="empty">{t('common.loading')}</div>
  {:else if sections && sections.length === 0 && !unmatched.length}
    <EmptyState card icon="printer" title={t('filament.noPrinters')}>
      {#snippet action()}<a class="btn primary" href="#/add"><Icon name="plus" size={18} />{t('printers.add')}</a>{/snippet}
    </EmptyState>
  {:else if settled && count === 0}
    {#each sections ?? [] as s (s.printerId)}
      {#if !s.online || s.error}
        <div class="alert {s.error ? 'error' : 'info'} small"><b>{s.name}</b> · {s.error ?? t('timelapses.offline')}</div>
      {/if}
    {/each}
    <EmptyState card icon="film" title={t('timelapses.noneTitle')} text={t('timelapses.howTo')} />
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
          <p class="muted small" style="margin:0">{show === 'linked' ? t('timelapses.noneLinked') : t('timelapses.none')}</p>
        {/if}
        {#if items.length}
          {@render gallery(String(s.printerId), s, items)}
        {/if}
      </section>
    {/each}
    {#if unmatched.length && (filter === 'all' || filter === 'library')}
      <section class="card stack">
        <header style="margin:0">
          <h2>{t('files.library')}</h2>
          <span class="muted small">{t('timelapses.count', { count: unmatchedItems.length })}</span>
        </header>
        <p class="muted small" style="margin:0">{t('timelapses.libraryOther')}</p>
        {#if unmatchedItems.length}
          {@render gallery('library', null, unmatchedItems)}
        {:else}
          <p class="muted small" style="margin:0">{t('timelapses.noneLinked')}</p>
        {/if}
      </section>
    {/if}
  {/if}
</div>

{#if viewer}
  <MediaViewer printerId={viewer.printerId} dir={viewer.dir} items={viewer.items} bind:index={viewer.index} onClose={() => (viewer = null)} />
{/if}

<style>
  .month {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .month + .month {
    margin-top: 8px;
  }
  .month-title {
    margin: 0;
    font-size: 0.85rem;
    font-weight: 600;
    color: var(--muted);
    text-transform: capitalize;
  }
  .gallery {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(240px, 100%), 1fr));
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
    width: 32px;
    height: 32px;
    border-radius: 50%;
    display: grid;
    place-items: center;
    background: rgb(0 0 0 / 60%);
    color: #fff;
  }
  .thumb:hover .play,
  .thumb:focus-visible .play {
    background: var(--accent);
    color: var(--on-accent);
  }
  .where {
    position: absolute;
    inset: 8px 8px auto auto;
    background: rgb(0 0 0 / 60%);
    border-color: transparent;
    color: #fff;
  }
  .where.saved {
    background: var(--accent);
    color: var(--on-accent);
  }
  .meta {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 10px 10px 6px;
    flex: 1;
    min-width: 0;
  }
  .when {
    flex-wrap: nowrap;
    min-width: 0;
  }
  .foot {
    margin-top: auto;
    gap: 4px;
    flex-wrap: nowrap;
  }
  .foot .num {
    margin-right: 4px;
  }
  .ellipsis {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }
  .more {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 6px;
    padding-top: 4px;
  }
</style>
