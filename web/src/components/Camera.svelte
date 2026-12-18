<script lang="ts">
  import type { CameraKind } from '../../../shared/printer.ts';
  import { t } from '../lib/i18n.svelte';
  import Icon from './Icon.svelte';
  import IconButton from './IconButton.svelte';
  import Trans from './Trans.svelte';

  let {
    printerId,
    kind,
    error,
  }: { printerId: number; kind: CameraKind; error: string | null } = $props();

  /** No frame after this long: show the troubleshooting hint. */
  const STALL_MS = 15_000;

  let enabled = $state(localStorage.getItem('camera-autoplay') !== 'false');
  let nonce = $state(Date.now());
  let frame: HTMLDivElement;
  let img = $state<HTMLImageElement>();
  /** The stream errored or produced no frame in time (reset on every reload). */
  let failed = $state(false);

  const transport = $derived(t('camera.transport', { transport: kind === 'jpeg' ? 'JPEG · port 6000' : 'RTSPS · port 322' }));

  function toggle() {
    enabled = !enabled;
    nonce = Date.now();
    localStorage.setItem('camera-autoplay', String(enabled));
  }

  function reload() {
    nonce = Date.now();
  }

  function fullscreen() {
    if (document.fullscreenElement) document.exitFullscreen();
    else frame?.requestFullscreen();
  }

  function onError() {
    failed = true;
    setTimeout(reload, 3000);
  }

  // Free the upstream connection while the tab is hidden.
  let hidden = $state(document.hidden);
  $effect(() => {
    const onVisibility = () => {
      hidden = document.hidden;
      if (!hidden) reload();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  });

  // An MJPEG <img> fires no reliable event per frame: poll for the first one.
  // A playing stream clears `failed`; none after STALL_MS sets it.
  $effect(() => {
    void nonce;
    if (!enabled || hidden || kind === 'none') return;
    const started = Date.now();
    const timer = setInterval(() => {
      if (img && img.naturalWidth > 0) failed = false;
      else if (Date.now() - started > STALL_MS) failed = true;
    }, 1000);
    return () => clearInterval(timer);
  });

  const playing = $derived(enabled && !hidden && kind !== 'none');
  const showHint = $derived(kind === 'rtsps' && (!!error || (playing && failed)));
</script>

<section class="card">
  <header>
    <div class="title">
      <h2>{t('camera.title')}</h2>
      {#if kind !== 'none'}
        <span class="transport" title={transport}>
          <Icon name="info" size={15} />
          <span class="visually-hidden">{transport}</span>
        </span>
      {/if}
    </div>
    {#if kind !== 'none'}
      <div class="tools">
        <IconButton
          icon="camera"
          label={t('camera.snapshot')}
          size="small"
          variant="ghost"
          href="/api/printers/{printerId}/camera/snapshot"
          {...{ download: 'snapshot.jpg' }}
        />
        <IconButton icon="expand" label={t('camera.fullscreen')} size="small" variant="ghost" onclick={fullscreen} disabled={!enabled} />
        <IconButton
          icon={enabled ? 'close' : 'video'}
          label={enabled ? t('camera.stop') : t('camera.start')}
          size="small"
          variant="ghost"
          onclick={toggle}
        />
      </div>
    {/if}
  </header>

  <div class="frame" bind:this={frame}>
    {#if kind === 'none'}
      <div class="placeholder muted">{t('camera.disabled')}</div>
    {:else if playing}
      <!-- The placeholder sits underneath; the first decoded frame paints over it. -->
      <div class="placeholder muted">{error ?? t('camera.connecting')}</div>
      <img bind:this={img} src="/api/printers/{printerId}/camera/stream?t={nonce}" alt="" onerror={onError} />
    {:else}
      <button class="placeholder ghost start" onclick={toggle}><Icon name="play" size={18} /> {t('camera.startLive')}</button>
    {/if}
  </div>
  {#if showHint}
    <p class="muted small hint">
      <Trans key="camera.liveviewHint">{#snippet path()}<i>{t('camera.liveviewPath')}</i>{/snippet}</Trans>
    </p>
  {/if}
</section>

<style>
  .title {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .transport {
    display: inline-flex;
    color: var(--muted);
    cursor: help;
  }
  .tools {
    display: flex;
    gap: 2px;
    flex: none;
  }
  .frame {
    position: relative;
    aspect-ratio: 16 / 9;
    background: #000;
    border-radius: var(--radius-sm);
    overflow: hidden;
    display: grid;
    place-items: center;
  }
  .frame:fullscreen {
    border-radius: 0;
  }
  img {
    width: 100%;
    height: 100%;
    object-fit: contain;
    grid-area: 1 / 1;
  }
  .placeholder {
    grid-area: 1 / 1;
    padding: 16px;
    text-align: center;
    font-size: 0.9rem;
  }
  button.placeholder {
    width: 100%;
    height: 100%;
    color: var(--muted);
    gap: 8px;
  }
  .hint {
    margin: 8px 0 0;
  }
</style>
