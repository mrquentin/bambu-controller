<!--
  "More actions" button for a table row: an icon button that opens a small
  menu of less common actions. The menu is positioned against the viewport,
  so it is never clipped by the table or card around it.

    <RowMenu label={t('settings.moreFor', { name })} items={[{ label: t('users.resetLink'), onclick: reset }]} />
-->
<script lang="ts">
  import { tick } from 'svelte';
  import { menu as menuMotion } from '../../lib/motion';
  import IconButton from '../IconButton.svelte';

  type Item = { label: string; onclick: () => void; danger?: boolean };
  let { label, items }: { label: string; items: Item[] } = $props();

  let open = $state(false);
  let root = $state<HTMLElement>();
  let menu = $state<HTMLElement>();
  let pos = $state({ top: 0, right: 0, above: false });

  async function toggle() {
    open = !open;
    if (!open) return;
    place();
    await tick();
    place();
    menu?.querySelector<HTMLElement>('[role=menuitem]')?.focus({ preventScroll: true });
  }

  function place() {
    const button = root?.querySelector('button');
    if (!button) return;
    const r = button.getBoundingClientRect();
    const h = menu?.offsetHeight ?? 0;
    // Below the button, or above it when there is no room underneath.
    const above = r.bottom + 4 + h > innerHeight && r.top - 4 - h > 0;
    pos = { above, top: above ? r.top - 4 - h : r.bottom + 4, right: Math.max(8, innerWidth - r.right) };
  }

  function close(focusButton = false) {
    open = false;
    if (focusButton) root?.querySelector('button')?.focus();
  }

  function run(item: Item) {
    close();
    item.onclick();
  }

  function onkeydown(e: KeyboardEvent) {
    if (!open) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      close(true);
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const all = [...(menu?.querySelectorAll<HTMLElement>('[role=menuitem]') ?? [])];
      const i = all.indexOf(document.activeElement as HTMLElement);
      all[(i + (e.key === 'ArrowDown' ? 1 : all.length - 1)) % all.length]?.focus();
    }
  }

  function onWindowClick(e: MouseEvent) {
    if (open && !root?.contains(e.target as Node) && !menu?.contains(e.target as Node)) close();
  }

  // An open menu closes when the page scrolls or resizes under it.
  $effect(() => {
    if (!open) return;
    const hide = () => close();
    // From the next frame: the event of a scroll that ended just before the click is still to come.
    const frame = requestAnimationFrame(() => {
      addEventListener('scroll', hide, { capture: true, passive: true });
      addEventListener('resize', hide);
    });
    return () => {
      cancelAnimationFrame(frame);
      removeEventListener('scroll', hide, { capture: true });
      removeEventListener('resize', hide);
    };
  });
</script>

<svelte:window onclick={onWindowClick} {onkeydown} />

<span class="row-menu" bind:this={root}>
  <IconButton icon="more" {label} size="small" variant="ghost" aria-haspopup="menu" aria-expanded={open} onclick={toggle} />
</span>

{#if open}
  <div class="menu" class:above={pos.above} transition:menuMotion role="menu" aria-label={label} bind:this={menu} style:top="{pos.top}px" style:right="{pos.right}px">
    {#each items as item}
      <button role="menuitem" class:danger={item.danger} onclick={() => run(item)}>{item.label}</button>
    {/each}
  </div>
{/if}

<style>
  .row-menu {
    display: inline-flex;
  }
  .menu {
    position: fixed;
    z-index: 50;
    transform-origin: top right;
    min-width: 180px;
    max-width: min(280px, calc(100vw - 16px));
    padding: 6px;
    display: flex;
    flex-direction: column;
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    box-shadow: 0 8px 24px var(--shadow);
  }
  .menu.above {
    transform-origin: bottom right;
  }
  .menu button {
    justify-content: flex-start;
    width: 100%;
    padding: 8px 10px;
    border: none;
    background: none;
    text-align: left;
    white-space: normal;
  }
  .menu button:hover,
  .menu button:focus-visible {
    background: var(--hover);
  }
  .menu button.danger {
    color: var(--danger-text);
  }
</style>
