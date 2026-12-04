<script lang="ts">
  import { onMount } from 'svelte';
  import type { PrinterSummary, Timelapse } from '../../../shared/api.ts';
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

  /** Every printer's timelapses, each with the print it was recorded for. */
  interface Section {
    printerId: number;
    name: string;
    online: boolean;
    videos: Timelapse[] | null;
    error: string | null;
  }

  let sections = $state<Section[] | null>(null);
  let error = $state<string | null>(null);
  let filter = $state<number | 'all'>('all');
  let viewer = $state<{ printerId: number; items: string[]; index: number } | null>(null);

  const thumbnailUrl = (printerId: number, path: string) => `/api/printers/${printerId}/timelapses/thumbnail?path=${encodeURIComponent(path)}`;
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
      await Promise.all(sections.map((s) => loadPrinter(s, refresh)));
    } catch (err) {
      error = (err as Error).message;
    }
  }

  onMount(() => {
    load();
  });

  const visible = $derived((sections ?? []).filter((s) => filter === 'all' || s.printerId === filter));
  const count = $derived((sections ?? []).reduce((n, s) => n + (s.videos?.length ?? 0), 0));

  function open(section: Section, video: Timelapse) {
    const items = (section.videos ?? []).map((v) => v.name);
    viewer = { printerId: section.printerId, items, index: items.indexOf(video.name) };
  }

  async function remove(section: Section, video: Timelapse) {
    const ok = await confirmAction({
      title: t('timelapses.confirmDeleteTitle'),
      message: t('files.confirmDelete', { name: video.name }),
      confirmLabel: t('common.delete'),
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`/api/printers/${section.printerId}/files?path=${encodeURIComponent(video.path)}`, { method: 'DELETE' });
      toast(t('files.deleted'), 'success');
      section.videos = (section.videos ?? []).filter((v) => v.path !== video.path);
    } catch (err) {
      toastError(err);
    }
  }
</script>

<div class="container stack">
  <div class="row">
    <h1>{t('timelapses.title')}</h1>
    <span class="spacer"></span>
    {#if (sections?.length ?? 0) > 1}
      <select bind:value={filter} aria-label={t('timelapses.filter')}>
        <option value="all">{t('timelapses.allPrinters')}</option>
        {#each sections ?? [] as s (s.printerId)}<option value={s.printerId}>{s.name}</option>{/each}
      </select>
    {/if}
    <button onclick={() => load(true)}>{t('common.reload')}</button>
  </div>
  <p class="muted small" style="margin:0">{t('timelapses.intro')}</p>

  {#if error}<div class="alert error">{error}</div>{/if}

  {#if sections === null && !error}
    <div class="empty">{t('common.loading')}</div>
  {:else if sections && sections.length === 0}
    <div class="card empty">{t('filament.noPrinters')}</div>
  {:else}
    {#each visible as s (s.printerId)}
      <section class="card stack">
        <header style="margin:0">
          <h2><a href={printerPage(s.printerId)}>{s.name}</a></h2>
          {#if s.videos}<span class="muted small">{t('timelapses.count', { count: s.videos.length })}</span>{/if}
        </header>
        {#if !s.online}
          <p class="muted small" style="margin:0">{t('timelapses.offline')}</p>
        {:else if s.error}
          <div class="alert error small">{s.error}</div>
        {:else if s.videos === null}
          <p class="muted small" style="margin:0">{t('files.connecting')}</p>
        {:else if s.videos.length === 0}
          <p class="muted small" style="margin:0">{t('timelapses.none')}</p>
        {:else}
          <div class="gallery">
            {#each s.videos as v (v.path)}
              {@const st = v.job ? jobStatusInfo(v.job.status) : null}
              <article class="video">
                <button class="thumb" onclick={() => open(s, v)} aria-label={t('files.play')}>
                  {#if v.thumbnail && !failed.has(v.thumbnail)}
                    <img
                      src={thumbnailUrl(s.printerId, v.thumbnail)}
                      alt=""
                      loading="lazy"
                      onerror={() => (failed = new Set(failed).add(v.thumbnail!))}
                    />
                  {:else}
                    <span class="placeholder"><Icon name="film" size={36} /></span>
                  {/if}
                  <span class="play">▶</span>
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
                    <a class="btn small" href="/api/printers/{s.printerId}/files/download?path={encodeURIComponent(v.path)}" title={t('common.download')} aria-label={t('common.download')}>⬇</a>
                    {#if can('operator')}
                      <button class="small ghost" onclick={() => remove(s, v)} title={t('common.delete')} aria-label={t('common.delete')}>✕</button>
                    {/if}
                  </span>
                </div>
              </article>
            {/each}
          </div>
        {/if}
      </section>
    {/each}
    {#if sections && count === 0 && sections.every((s) => s.videos !== null || !s.online)}
      <p class="muted small">{t('timelapses.howTo')}</p>
    {/if}
  {/if}
</div>

{#if viewer}
  <MediaViewer printerId={viewer.printerId} dir="/timelapse" items={viewer.items} bind:index={viewer.index} onClose={() => (viewer = null)} />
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
