import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { clickSelection } from '../web/src/lib/selection.ts';

/** File-manager selection rules (web/src/lib/selection.ts). */
const order = ['a', 'b', 'c', 'd', 'e'];
const none = { shiftKey: false, ctrlKey: false, metaKey: false };
const ctrl = { ...none, ctrlKey: true };
const meta = { ...none, metaKey: true };
const shift = { ...none, shiftKey: true };
const ctrlShift = { ...none, ctrlKey: true, shiftKey: true };
const keys = (s: Set<string>) => [...s].sort();

describe('file selection', () => {
  it('selects only the clicked item on a plain click', () => {
    const r = clickSelection(new Set(['a', 'b']), 'a', 'd', order, none);
    assert.deepEqual(keys(r.selected), ['d']);
    assert.equal(r.anchor, 'd');
  });

  it('adds or removes one item with Ctrl or ⌘', () => {
    let r = clickSelection(new Set(['a']), 'a', 'c', order, ctrl);
    assert.deepEqual(keys(r.selected), ['a', 'c']);
    r = clickSelection(r.selected, r.anchor, 'a', order, meta);
    assert.deepEqual(keys(r.selected), ['c']);
    assert.equal(r.anchor, 'a');
  });

  it('selects the range from the anchor with Shift, either way, keeping the anchor', () => {
    let r = clickSelection(new Set(['b']), 'b', 'd', order, shift);
    assert.deepEqual(keys(r.selected), ['b', 'c', 'd']);
    assert.equal(r.anchor, 'b');
    // Shift again from the same anchor replaces the range.
    r = clickSelection(r.selected, r.anchor, 'a', order, shift);
    assert.deepEqual(keys(r.selected), ['a', 'b']);
  });

  it('adds the range to the selection with Ctrl + Shift', () => {
    const r = clickSelection(new Set(['a', 'd']), 'd', 'e', order, ctrlShift);
    assert.deepEqual(keys(r.selected), ['a', 'd', 'e']);
  });

  it('treats Shift without a usable anchor as a plain click', () => {
    assert.deepEqual(keys(clickSelection(new Set(), null, 'c', order, shift).selected), ['c']);
    assert.deepEqual(keys(clickSelection(new Set(['x']), 'x', 'c', order, shift).selected), ['c']);
  });
});
