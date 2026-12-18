<!--
  A folder listing, shared by the printer's Files tab and the Library page:
  checkbox · name (folder / file / video / image icon) · size · modified ·
  row actions. Folders open on click, media open in the viewer, files can be
  selected (click, Ctrl / ⌘ + click, Shift + click, Ctrl / ⌘ + A, Escape).
  In narrow panels each row stacks: the name, then size, date and actions.

    <FileTable files={shown} {selection} {selectable} label={t('files.title')} onfolder={(f) => load(f.name)} onmedia={view}>
      {#snippet actions(f)}<IconButton icon="trash" label={t('common.delete')} variant="ghost" onclick={() => remove(f)} />{/snippet}
      {#snippet empty()}<EmptyState icon="folder" title={t('files.emptyFolder')} />{/snippet}
    </FileTable>

  Put the primary action (Print) first and destructive ones (Delete) last.
-->
<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { RemoteFile } from '../../../shared/api.ts';
  import { mediaOf } from '../../../shared/files.ts';
  import { formatBytes } from '../lib/bambu';
  import { formatDate, t } from '../lib/i18n.svelte';
  import { type Selection, rowClickSelects } from '../lib/selection.svelte';
  import Icon, { type IconName } from './Icon.svelte';

  type Props = {
    /** The rows, in display order (already filtered). */
    files: RemoteFile[];
    selection: Selection;
    /** Names of the rows that can be selected (files, not folders), in display order. */
    selectable: string[];
    /** Accessible name of the table. */
    label: string;
    /** Checkboxes are disabled: a bulk action is running. */
    locked?: boolean;
    onfolder: (f: RemoteFile) => void;
    /** Open a video or image in the viewer. Without it, media names are plain text. */
    onmedia?: (f: RemoteFile) => void;
    /** Extra rows at the top of the body (an inline "new folder" editor): `<tr class="full"><td colspan="5">`. */
    top?: Snippet;
    /** The row being edited (by name): `editor` replaces its name cell. */
    editing?: string | null;
    editor?: Snippet<[RemoteFile]>;
    /** Row actions, right-aligned: primary first, destructive last. */
    actions?: Snippet<[RemoteFile]>;
    /** Shown instead of the table when there are no rows. */
    empty?: Snippet;
  };

  let { files, selection, selectable, label, locked = false, onfolder, onmedia, top, editing = null, editor, actions, empty }: Props = $props();

  const selected = $derived(selectable.filter((name) => selection.has(name)));
  const modified = (e: MouseEvent) => e.shiftKey || e.ctrlKey || e.metaKey;

  function iconOf(f: RemoteFile): IconName {
    if (f.isDirectory) return 'folder';
    const media = mediaOf(f.name);
    return media ? (media.kind === 'video' ? 'film' : 'image') : 'file';
  }

  function rowClick(event: MouseEvent, f: RemoteFile) {
    if (f.isDirectory || !rowClickSelects(event)) return;
    selection.click(f.name, selectable, event);
  }

  /** ISO dates are formatted; printers may only give the FTP listing's text ("Jan 01 12:00"), shown as is. */
  function when(f: RemoteFile): { long: string; short: string } {
    if (!f.modifiedAt) return { long: '', short: '' };
    const at = /^\d{4}-\d{2}-\d{2}T/.test(f.modifiedAt) ? Date.parse(f.modifiedAt) : NaN;
    if (Number.isNaN(at)) return { long: f.modifiedAt, short: f.modifiedAt };
    return { long: formatDate(at, { dateStyle: 'medium', timeStyle: 'short' }), short: formatDate(at, { dateStyle: 'short' }) };
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_static_element_interactions -->
<div class="table-wrap" tabindex="0" onkeydown={selection.keys(() => selectable)}>
  <table class="file-table" aria-label={label}>
    {#if files.length}
      <thead>
        <tr>
          <th class="check-cell">
            <label>
              <input
                type="checkbox"
                aria-label={t('files.selectAll')}
                checked={selectable.length > 0 && selected.length === selectable.length}
                indeterminate={selected.length > 0 && selected.length < selectable.length}
                disabled={selectable.length === 0 || locked}
                onchange={() => (selected.length === selectable.length ? selection.clear() : selection.all(selectable))}
              />
            </label>
          </th>
          <th class="name">{t('files.name')}</th>
          <th class="size num">{t('files.size')}</th>
          <th class="when num">{t('files.modified')}</th>
          <th class="actions"><span class="visually-hidden">{t('files.actions')}</span></th>
        </tr>
      </thead>
    {/if}
    <tbody>
      {@render top?.()}
      {#each files as f (f.name)}
        {@const picked = !f.isDirectory && selection.has(f.name)}
        {@const media = f.isDirectory ? null : mediaOf(f.name)}
        {@const date = when(f)}
        <tr class:selected={picked} class:folder={f.isDirectory} onclick={(e) => rowClick(e, f)} onmousedown={(e) => e.shiftKey && e.preventDefault()}>
          <td class="check-cell">
            {#if !f.isDirectory}
              <label>
                <input type="checkbox" checked={picked} disabled={locked} aria-label={t('files.selectOne', { name: f.name })} onchange={() => selection.toggle(f.name)} />
              </label>
            {/if}
          </td>
          <td class="name">
            {#if editing === f.name && editor}
              {@render editor(f)}
            {:else if f.isDirectory}
              <button class="link" onclick={(e) => !modified(e) && onfolder(f)}>
                <Icon name="folder" size={18} /><span class="label" title={f.name}>{f.name}</span>
              </button>
            {:else if media && onmedia}
              <button class="link" onclick={(e) => !modified(e) && onmedia(f)}>
                <Icon name={iconOf(f)} size={18} /><span class="label" title={f.name}>{f.name}</span>
              </button>
            {:else}
              <span class="link"><Icon name={iconOf(f)} size={18} /><span class="label" title={f.name}>{f.name}</span></span>
            {/if}
          </td>
          <td class="size num muted">{f.isDirectory ? '' : formatBytes(f.size)}</td>
          <td class="when num muted" title={date.long}><span class="long">{date.long}</span><span class="short">{date.short}</span></td>
          <td class="actions">
            {#if actions}<div class="acts">{@render actions(f)}</div>{/if}
          </td>
        </tr>
      {/each}
    </tbody>
  </table>
  {#if files.length === 0}{@render empty?.()}{/if}
</div>

<style>
  .table-wrap {
    max-height: calc(100vh - 320px);
    max-height: calc(100dvh - 320px);
    min-height: 240px;
    overflow: auto;
    border-radius: var(--radius-sm);
  }
  .table-wrap:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  thead th {
    position: sticky;
    top: 0;
    z-index: 1;
    background: var(--card);
    font-size: 0.8rem;
    white-space: nowrap;
  }
  th.num,
  td.num {
    text-align: right;
  }
  td.size,
  td.when {
    white-space: nowrap;
    font-size: 0.85rem;
  }
  .short {
    display: none;
  }
  td.name {
    width: 100%;
    padding-left: 2px;
  }
  @media (hover: hover) {
    tbody tr:hover {
      background: color-mix(in srgb, var(--text) 4%, transparent);
    }
  }
  tbody tr.selected,
  tbody tr.selected:hover {
    background: color-mix(in srgb, var(--accent) 14%, transparent);
  }
  .link {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    max-width: 100%;
    min-height: 32px;
    padding: 2px 0;
    color: var(--text);
    text-align: left;
    font-weight: 400;
    white-space: normal;
  }
  button.link {
    background: none;
    border: none;
  }
  button.link:hover:not(:disabled) {
    color: var(--accent);
    background: none;
  }
  .link :global(.icon) {
    color: var(--muted);
  }
  tr.folder .link :global(.icon) {
    color: var(--accent);
  }
  /* Long names wrap on two lines at most (anywhere if they have no spaces), the rest in the tooltip. */
  .label {
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    overflow-wrap: anywhere;
    min-width: 0;
  }
  .actions {
    white-space: nowrap;
    padding-block: 4px;
  }
  .acts {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 4px;
  }
  @container table-panel (max-width: 760px) {
    .table-wrap {
      max-height: none;
      min-height: 0;
    }
    /* [✓] name
           size     actions
           date              */
    thead tr,
    tbody tr {
      display: grid;
      grid-template-columns: 40px minmax(0, 1fr) auto;
      align-items: center;
      column-gap: 8px;
      border-bottom: 1px solid var(--border);
    }
    tbody tr {
      padding: 4px 0;
    }
    td,
    th {
      border-bottom: none;
      padding: 0 4px 0 0;
    }
    thead th.size,
    thead th.when,
    thead th.actions {
      display: none;
    }
    thead th.name {
      grid-column: 2 / -1;
    }
    td.check-cell {
      grid-row: 1;
      align-self: start;
    }
    td.name {
      grid-column: 2 / -1;
      width: auto;
    }
    /* Keep distinguishing suffixes visible without relying on hover. */
    .label {
      display: block;
      line-clamp: none;
      -webkit-line-clamp: unset;
    }
    td.size,
    td.when {
      grid-column: 2;
      text-align: left;
      font-size: 0.8rem;
      line-height: 1.35;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    td.size {
      grid-row: 2;
    }
    td.when {
      grid-row: 3;
    }
    /* Compact rows: the date without the time (the full one is in the tooltip). */
    .long {
      display: none;
    }
    .short {
      display: inline;
    }
    tr.folder td.size {
      display: none;
    }
    tr.folder td.when,
    tr.folder td.actions {
      grid-row: 2;
    }
    td.actions {
      grid-column: 3;
      grid-row: 2 / span 2;
      padding: 0;
    }
    /* Rows from `top` (made by the caller): one cell, the full width. */
    .file-table :global(tbody tr.full),
    .file-table :global(tbody tr.full > td) {
      display: block;
    }
  }
</style>
