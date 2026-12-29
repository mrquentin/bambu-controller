/**
 * Motion for things that appear, leave or move, after the transitions.dev
 * recipes (modal, menu dropdown, toast, tabs sliding, accordion). Opening is
 * short and decelerating, closing shorter still, and nothing waits for it:
 * a leaving element is inert at once. Only transform and opacity change,
 * except `disclose`, which has to move what is below it. CSS-only motion and
 * the shared CSS tokens are in app.css.
 *
 * With "reduce motion" set in the system, everything switches instantly.
 */
import { quintOut } from 'svelte/easing';
import { slide, type TransitionConfig } from 'svelte/transition';
import { prefersReducedMotion } from 'svelte/motion';

type Direction = { direction: 'in' | 'out' | 'both' };
type Transition = (options?: Direction) => TransitionConfig;

/** 0 when the user asked for less motion. Easing: quintOut is the recipes' cubic-bezier(0.22, 1, 0.36, 1). */
export const duration = (ms: number) => (prefersReducedMotion.current ? 0 : ms);

/** Different durations for opening and closing, picked when the transition starts. */
function openClose(open: number, close: number, css: (direction: 'in' | 'out') => TransitionConfig['css']): Transition {
  return (options) => {
    const direction = options?.direction === 'out' ? 'out' : 'in';
    return { duration: duration(direction === 'in' ? open : close), easing: quintOut, css: css(direction) };
  };
}

/** The dimmed page behind a dialog or drawer. */
export const backdrop = (_node: Element) => openClose(250, 150, () => (t) => `opacity: ${t}`);

/** A dialog growing slightly into place. */
export const modal = (_node: Element) => openClose(250, 150, () => (t, u) => `opacity: ${t}; transform: scale(${1 - 0.04 * u})`);

/** A menu growing out of its button: set transform-origin to the corner next to it. */
export const menu = (_node: Element) =>
  openClose(200, 120, (direction) => {
    const shrink = direction === 'in' ? 0.03 : 0.01;
    return (t, u) => `opacity: ${t}; transform: scale(${1 - shrink * u})`;
  });

/** A toast rising from the bottom edge. */
export const toastMotion = (_node: Element) =>
  openClose(300, 200, () => (t, u) => `opacity: ${t}; transform: translateY(${16 * u}px) scale(${1 - 0.03 * u})`);

/** A section folding open in the page. */
export const disclose = (node: Element) => slide(node, { duration: duration(200), easing: quintOut });

const SELECTED = '[aria-pressed="true"], [aria-checked="true"], [aria-current="page"]';

/**
 * One highlight that slides to the selected child instead of jumping. The
 * container draws it as a pseudo-element from `--pill-x` and `--pill-w`, and
 * animates it only under `[data-pill="ready"]`, so that it is simply in place
 * on first paint and after a resize.
 */
export function slidingPill(node: HTMLElement) {
  function place(animate: boolean) {
    const selected = node.querySelector<HTMLElement>(SELECTED);
    if (!animate) node.dataset.pill = 'still';
    node.style.setProperty('--pill-x', `${selected?.offsetLeft ?? 0}px`);
    node.style.setProperty('--pill-w', `${selected?.offsetWidth ?? 0}px`);
    if (!animate) void node.offsetWidth; // apply the jump before transitions are back on
    node.dataset.pill = 'ready';
  }

  place(false);
  const selection = new MutationObserver(() => place(true));
  selection.observe(node, { subtree: true, attributeFilter: ['aria-pressed', 'aria-checked', 'aria-current'] });
  // Labels change width with the language and once the font has loaded.
  const size = new ResizeObserver(() => place(false));
  size.observe(node);
  for (const child of node.children) size.observe(child);

  return {
    destroy() {
      selection.disconnect();
      size.disconnect();
    },
  };
}
