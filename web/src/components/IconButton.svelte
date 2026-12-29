<!--
  Icon-only button. `label` names it for screen readers and shows as a tooltip
  on hover and keyboard focus, so sighted users don't have to guess.
  With `href` it renders a link styled the same way.

    <IconButton icon="pencil" label={t('common.edit')} onclick={edit} />
    <IconButton icon="trash" label={t('common.delete')} variant="danger" size="small" onclick={remove} />
    <IconButton icon="lightbulb" label={t('lights.chamber')} pressed={on} onclick={toggle} />
-->
<script lang="ts">
  import type { HTMLAnchorAttributes, HTMLButtonAttributes } from 'svelte/elements';
  import Icon, { type IconName } from './Icon.svelte';

  type Props = {
    icon: IconName;
    /** Accessible name and tooltip text. */
    label: string;
    variant?: 'default' | 'ghost' | 'danger';
    size?: 'small' | 'normal';
    /** Toggle state: sets aria-pressed and the active style. */
    pressed?: boolean;
    /** Render a link instead of a button. */
    href?: string;
    /** Where the tooltip goes; it flips below when there is no room above. */
    tip?: 'top' | 'bottom';
  } & Omit<HTMLButtonAttributes, 'children' | 'class'> & { class?: string };

  let {
    icon,
    label,
    variant = 'default',
    size = 'normal',
    pressed,
    href,
    tip = 'top',
    class: extraClass = '',
    type = 'button',
    disabled,
    ...rest
  }: Props = $props();

  let el = $state<HTMLElement>();
  let tipEl = $state<HTMLElement>();
  let open = $state(false);
  let pos = $state({ x: 0, y: 0, below: false });

  function place() {
    if (!el) return;
    const r = el.getBoundingClientRect();
    const h = tipEl?.offsetHeight ?? 26;
    const w = tipEl?.offsetWidth ?? 0;
    const below = tip === 'bottom' ? r.bottom + h + 8 < innerHeight : r.top - h - 8 < 0;
    const half = w / 2;
    const x = Math.min(Math.max(r.left + r.width / 2, half + 6), innerWidth - half - 6);
    pos = { x, y: below ? r.bottom + 6 : r.top - 6, below };
  }

  function show(e: Event) {
    // Touch taps fire pointerenter too; a tooltip that sticks after a tap is just noise.
    if (e instanceof PointerEvent && e.pointerType === 'touch') return;
    if (e.type === 'focus' && !el?.matches(':focus-visible')) return;
    open = true;
    place();
    requestAnimationFrame(place); // again once the tooltip has a size
  }
  const hide = () => (open = false);
  const onkey = (e: KeyboardEvent) => e.key === 'Escape' && hide();

  // Only an open tooltip listens for scrolling (of the page or any scroll box).
  $effect(() => {
    if (!open) return;
    addEventListener('scroll', hide, { capture: true, passive: true });
    addEventListener('resize', hide);
    return () => {
      removeEventListener('scroll', hide, { capture: true });
      removeEventListener('resize', hide);
    };
  });

  const classes = $derived(['icon-btn', variant !== 'default' && variant, size === 'small' && 'small', pressed && 'active', extraClass].filter(Boolean).join(' '));
</script>

{#if href}
  <a
    bind:this={el}
    {href}
    class={['btn', classes]}
    aria-label={label}
    onpointerenter={show}
    onpointerleave={hide}
    onfocus={show}
    onblur={hide}
    onkeydown={onkey}
    {...rest as HTMLAnchorAttributes}
  >
    <Icon name={icon} size={size === 'small' ? 16 : 18} />
  </a>
{:else}
  <button
    bind:this={el}
    {type}
    {disabled}
    class={classes}
    aria-label={label}
    aria-pressed={pressed}
    onpointerenter={show}
    onpointerleave={hide}
    onpointerdown={hide}
    onfocus={show}
    onblur={hide}
    onkeydown={onkey}
    {...rest as HTMLButtonAttributes}
  >
    <Icon name={icon} size={size === 'small' ? 16 : 18} />
  </button>
{/if}

{#if open}
  <span
    bind:this={tipEl}
    class="tooltip"
    class:below={pos.below}
    style:left="{pos.x}px"
    style:top="{pos.y}px"
    aria-hidden="true">{label}</span
  >
{/if}

<style>
  .icon-btn {
    width: 36px;
    height: 36px;
    min-height: 0;
    padding: 0;
    flex: none;
  }
  .icon-btn.small {
    width: 32px;
    height: 32px;
  }
  .icon-btn.ghost {
    color: var(--muted);
  }
  .icon-btn.ghost:hover:not(:disabled) {
    color: var(--text);
  }
  .icon-btn.danger {
    color: var(--danger-text);
  }
  .icon-btn.ghost.danger {
    border-color: transparent;
  }
  /* Comfortable touch targets on phones and tablets. */
  @media (pointer: coarse) {
    .icon-btn,
    .icon-btn.small {
      width: 40px;
      height: 40px;
    }
  }

  .tooltip {
    position: fixed;
    z-index: 2000;
    transform: translate(-50%, -100%);
    max-width: min(260px, calc(100vw - 12px));
    padding: 4px 8px;
    border-radius: 6px;
    background: var(--text);
    color: var(--bg);
    font-size: 0.78rem;
    font-weight: 500;
    line-height: 1.3;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    pointer-events: none;
    box-shadow: 0 4px 12px var(--shadow);
    /* A beat late, so moving across a toolbar doesn't flash every label. */
    animation: tip var(--dur-quick) ease-out 80ms backwards;
  }
  @keyframes tip {
    from {
      opacity: 0;
      scale: 0.98;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .tooltip {
      animation: none;
    }
  }
  .tooltip.below {
    transform: translate(-50%, 0);
  }
</style>
