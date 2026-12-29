<script lang="ts">
  import { LIBRARY_TIMELAPSES, joinPath, mediaOf } from '../../../shared/files.ts';
  import { t } from '../lib/i18n.svelte';
  import { backdrop, modal } from '../lib/motion';
  import IconButton from './IconButton.svelte';

  let {
    printerId,
    dir,
    items,
    index = $bindable(),
    onClose,
  }: {
    /** null: the files are in the library (on this server). */
    printerId: number | null;
    dir: string;
    items: string[];
    index: number;
    onClose: () => void;
  } = $props();

  const library = $derived(printerId === null);
  const base = $derived(library ? '/api/library' : `/api/printers/${printerId}/files`);
  const name = $derived(items[index]);
  const full = $derived(joinPath(dir, name));
  const src = $derived(`${base}/stream?path=${encodeURIComponent(full)}`);
  const media = $derived(mediaOf(name));
  const kind = $derived(media?.kind ?? null);
  // X1-series timelapses have a matching thumbnail in /timelapse/thumbnail/<name>.jpg.
  // It has its own endpoint: a second stream request would cancel the video's.
  // Library timelapses keep it next to the video, as <name>.jpg.
  const poster = $derived(
    library
      ? dir.startsWith(`${LIBRARY_TIMELAPSES}/`) && kind === 'video'
        ? `/api/library/thumbnail?path=${encodeURIComponent(`${full}.jpg`)}`
        : undefined
      : dir.startsWith('/timelapse') && kind === 'video'
      ? `/api/printers/${printerId}/timelapses/thumbnail?path=${encodeURIComponent(
          `/timelapse/thumbnail/${name.replace(/\.[^.]+$/, '')}.jpg`,
        )}`
      : undefined,
  );
  let failed = $state(false);

  $effect(() => {
    void src;
    failed = false;
  });

  const prev = () => index > 0 && (index -= 1);
  const next = () => index < items.length - 1 && (index += 1);

  // Swipe left / right on a photo for the next / previous one (videos keep their own gestures).
  let swipe: { x: number; y: number } | null = null;
  function swipeStart(e: PointerEvent) {
    if (kind === 'image' && e.pointerType !== 'mouse') swipe = { x: e.clientX, y: e.clientY };
  }
  function swipeEnd(e: PointerEvent) {
    if (!swipe) return;
    const dx = e.clientX - swipe.x;
    const dy = e.clientY - swipe.y;
    swipe = null;
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) (dx < 0 ? next : prev)();
  }

  function onKey(e: KeyboardEvent) {
    if (e.key === 'Escape') onClose();
    else if (e.key === 'ArrowLeft' && kind === 'image') prev();
    else if (e.key === 'ArrowRight' && kind === 'image') next();
  }
</script>

<svelte:window onkeydown={onKey} />

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div class="modal-backdrop" transition:backdrop onclick={(e) => e.target === e.currentTarget && onClose()}>
  <div class="viewer" transition:modal role="dialog" aria-modal="true" aria-label={name}>
    <header>
      <div class="titles">
        <b class="title" title={full}>{name}</b>
        {#if items.length > 1}<span class="muted small num">{index + 1} / {items.length}</span>{/if}
      </div>
      <div class="tools">
        {#if items.length > 1}
          <IconButton icon="chevron-left" label={t('media.previous')} variant="ghost" tip="bottom" onclick={prev} disabled={index === 0} />
          <IconButton icon="chevron-right" label={t('media.next')} variant="ghost" tip="bottom" onclick={next} disabled={index === items.length - 1} />
        {/if}
        <span class="gap"></span>
        <IconButton icon="download" label={t('common.download')} variant="ghost" tip="bottom" href="{base}/download?path={encodeURIComponent(full)}" />
        <IconButton icon="close" label={t('common.closeEsc')} variant="ghost" tip="bottom" onclick={onClose} />
      </div>
    </header>

    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div class="stage" onpointerdown={swipeStart} onpointerup={swipeEnd} onpointercancel={() => (swipe = null)}>
      {#key src}
        {#if failed}
          <div class="muted">{t('media.failed')}</div>
        {:else if kind === 'video'}
          <!-- svelte-ignore a11y_media_has_caption -->
          <video {src} {poster} controls autoplay playsinline preload="metadata" onerror={() => (failed = true)}></video>
        {:else if kind === 'image'}
          <img {src} alt={name} onerror={() => (failed = true)} />
        {/if}
      {/key}
    </div>

    {#if media?.transcoded}
      <p class="muted small note">{t('media.transcoded')}</p>
    {/if}
  </div>
</div>

<style>
  .viewer {
    width: min(1200px, 100%);
    max-height: calc(100vh - 32px);
    max-height: calc(100dvh - 32px);
    display: flex;
    flex-direction: column;
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    overflow: hidden;
  }
  header {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 6px 6px 14px;
    border-bottom: 1px solid var(--border);
  }
  .titles {
    display: flex;
    align-items: baseline;
    gap: 10px;
    flex: 1;
    min-width: 0;
  }
  .title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }
  .tools {
    display: flex;
    align-items: center;
    gap: 2px;
    flex: none;
  }
  .stage {
    touch-action: pan-y pinch-zoom;
  }
  .stage {
    background: #000;
    display: grid;
    place-items: center;
    min-height: 240px;
    flex: 1;
    overflow: hidden;
  }
  video,
  img {
    display: block;
    max-width: 100%;
    max-height: calc(100vh - 140px);
    max-height: calc(100dvh - 140px);
  }
  /* Phones: the name and count on their own line, the buttons under them. */
  @media (max-width: 520px) {
    header {
      flex-wrap: wrap;
      padding: 8px 6px 4px 12px;
      row-gap: 2px;
    }
    .titles {
      flex-basis: 100%;
    }
    .tools {
      width: 100%;
    }
    .gap {
      flex: 1;
    }
  }
  .note {
    margin: 0;
    padding: 8px 12px;
  }
</style>
