/**
 * Multiple selection in a list, as in file managers: a click selects one
 * item, Ctrl / ⌘ + click adds or removes one, Shift + click selects the range
 * from the last clicked item (Ctrl + Shift adds the range), Ctrl / ⌘ + A
 * selects everything and Escape clears. Items are identified by a key; the
 * caller passes the keys in display order.
 */
import { clickSelection, type Modifiers } from './selection.ts';

export class Selection {
  selected = $state(new Set<string>());
  /** Where Shift ranges start: the last item clicked without Shift. */
  private anchor: string | null = null;

  get size() {
    return this.selected.size;
  }

  has(key: string) {
    return this.selected.has(key);
  }

  /** A click on an item, with the modifier keys of the event. */
  click(key: string, order: string[], event: Modifiers) {
    const next = clickSelection(this.selected, this.anchor, key, order, event);
    this.selected = next.selected;
    this.anchor = next.anchor;
  }

  /** A checkbox: add or remove one item, keeping the others. */
  toggle(key: string) {
    const next = new Set(this.selected);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    this.selected = next;
    this.anchor = key;
  }

  all(order: string[]) {
    this.selected = new Set(order);
  }

  clear() {
    this.selected = new Set();
    this.anchor = null;
  }

  /** Forget items that are gone (deleted, filtered out). */
  keepOnly(order: string[]) {
    const present = new Set(order);
    if ([...this.selected].some((k) => !present.has(k))) this.selected = new Set([...this.selected].filter((k) => present.has(k)));
  }

  /**
   * Keyboard shortcuts for a list: Ctrl / ⌘ + A and Escape, unless the user is
   * typing in a field.
   */
  keys(order: () => string[]) {
    return (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
        event.preventDefault();
        this.all(order());
      } else if (event.key === 'Escape' && this.size) {
        this.clear();
      }
    };
  }
}

/** Whether a click on a row should select it rather than run what was clicked (a button, link, field). */
export function rowClickSelects(event: MouseEvent): boolean {
  const target = event.target as HTMLElement | null;
  if (!target) return false;
  // Modifier clicks always select, even on the name.
  if (event.shiftKey || event.ctrlKey || event.metaKey) return !target.closest('input, a.btn, .actions');
  return !target.closest('button, a, input, label, .actions');
}
