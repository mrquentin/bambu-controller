<!--
  Segmented control: a few mutually exclusive choices drawn as one pill.
  Each segment is a toggle button (aria-pressed).

    <Segmented label={t('files.source')} options={[{ value: 'printer', label: 'Printer' }, { value: 'library', label: 'Library' }]} value={source} onchange={switchTo} />
-->
<script lang="ts" generics="T extends string | number">
  import { slidingPill } from '../lib/motion';

  type Props = {
    options: { value: T; label: string; title?: string }[];
    value: T;
    /** Accessible name of the group. */
    label: string;
    disabled?: boolean;
    onchange: (value: T) => void;
  };

  let { options, value, label, disabled = false, onchange }: Props = $props();
</script>

<div class="segmented" use:slidingPill role="group" aria-label={label}>
  {#each options as o (o.value)}
    <button type="button" class:on={o.value === value} aria-pressed={o.value === value} title={o.title} {disabled} onclick={() => o.value !== value && onchange(o.value)}>
      {o.label}
    </button>
  {/each}
</div>

<style>
  .segmented {
    position: relative;
    isolation: isolate;
    display: inline-flex;
    align-items: stretch;
    gap: 2px;
    padding: 2px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--bg-2);
    min-width: 0;
  }
  button {
    min-height: 30px;
    padding: 4px 12px;
    border: none;
    border-radius: calc(var(--radius-sm) - 2px);
    background: transparent;
    color: var(--muted);
    font-size: 0.875rem;
  }
  button:hover:not(:disabled) {
    background: var(--card-2);
    border-color: transparent;
    color: var(--text);
  }
  button.on,
  button.on:hover:not(:disabled) {
    background: transparent;
    color: var(--text);
  }
  /* The selected segment's background (see slidingPill). */
  .segmented::before {
    content: '';
    position: absolute;
    z-index: -1;
    inset: 2px auto 2px 0;
    width: var(--pill-w, 0);
    transform: translateX(var(--pill-x, 0));
    border-radius: calc(var(--radius-sm) - 2px);
    background: var(--card-2);
    box-shadow: 0 0 0 1px var(--border), 0 1px 2px var(--shadow);
  }
  .segmented:global([data-pill='ready'])::before {
    transition:
      transform var(--dur-fast) var(--ease-out),
      width var(--dur-fast) var(--ease-out);
  }
  @media (prefers-reduced-motion: reduce) {
    .segmented:global([data-pill='ready'])::before {
      transition: none;
    }
  }
  @media (max-width: 700px) {
    button {
      min-height: 34px;
    }
  }
</style>
