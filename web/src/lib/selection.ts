/** The selection rules of selection.svelte.ts, without Svelte state (unit-tested). */

export interface Modifiers {
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
}

/**
 * The selection after a click on `key`, as in file managers: a plain click
 * selects only it, Ctrl / ⌘ adds or removes it, Shift selects the range from
 * the anchor (the last item clicked without Shift), Ctrl / ⌘ + Shift adds
 * that range. `order` is the items in display order.
 */
export function clickSelection(
  selected: ReadonlySet<string>,
  anchor: string | null,
  key: string,
  order: readonly string[],
  event: Modifiers,
): { selected: Set<string>; anchor: string | null } {
  const add = event.ctrlKey || event.metaKey;
  if (event.shiftKey && anchor !== null && order.includes(anchor) && order.includes(key)) {
    const [a, b] = [order.indexOf(anchor), order.indexOf(key)].sort((x, y) => x - y);
    const range = order.slice(a, b + 1);
    return { selected: new Set(add ? [...selected, ...range] : range), anchor };
  }
  if (!add) return { selected: new Set([key]), anchor: key };
  const next = new Set(selected);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return { selected: next, anchor: key };
}
