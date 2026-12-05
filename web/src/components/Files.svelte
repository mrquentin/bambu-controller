<script lang="ts">
  import type { RemoteFile } from '../../../shared/api.ts';
  import { LIBRARY_PRINTS, LIBRARY_TIMELAPSES, PROJECT_FILE, joinPath, mediaOf, movableToLibrary } from '../../../shared/files.ts';
  import { api } from '../lib/api';
  import { formatBytes } from '../lib/bambu';
  import { toast, toastError } from '../lib/toast.svelte';
  import { t } from '../lib/i18n.svelte';
  import { confirmAction } from '../lib/confirm.svelte';
  import { can } from '../lib/session.svelte';
  import { Selection, rowClickSelects } from '../lib/selection.svelte';
  import { moveToLibrary as moveFilesToLibrary } from '../lib/library-move';
  import MediaViewer from './MediaViewer.svelte';
  import PrintDialog from './PrintDialog.svelte';

  let { printerId, online }: { printerId: number; online: boolean } = $props();

  const SHORTCUTS = { printer: ['/', '/cache', '/model', '/timelapse'], library: [LIBRARY_PRINTS, LIBRARY_TIMELAPSES] };

  /** The printer's storage, or the library: files kept on this server (any printer can print them). */
  let source = $state<'printer' | 'library'>('printer');
  const library = $derived(source === 'library');
  const root = $derived(library ? '/api/library' : `/api/printers/${printerId}/files`);
  /** The library is on this server: it can be browsed while the printer is offline. */
  const reachable = $derived(library || online);
  let path = $state('/');
  let files = $state<RemoteFile[] | null>(null);
  let loading = $state(false);
  let error = $state<string | null>(null);
  let uploading = $state(false);
  let printTarget = $state<{ path: string; source: 'printer' | 'library' } | null>(null);
  const canUpload = $derived(!library || path === LIBRARY_PRINTS || path.startsWith(`${LIBRARY_PRINTS}/`));

  /** The search box filters the folder being shown. */
  let filter = $state('');
  const shown = $derived((files ?? []).filter((f) => !filter.trim() || f.name.toLowerCase().includes(filter.trim().toLowerCase())));

  /** Files can be selected (folders can't) to move or delete them together. */
  const selection = new Selection();
  const selectable = $derived(shown.filter((f) => !f.isDirectory).map((f) => f.name));
  $effect(() => selection.keepOnly(selectable));
  const selectedFiles = $derived(selectable.filter((name) => selection.has(name)));
  const movable = $derived(library ? [] : selectedFiles.filter((name) => movableToLibrary(joinPath(path, name))));
  /** A bulk action in progress: what it does and how far it got. */
  let bulk = $state<{ label: 'files.movingMany' | 'files.deleting'; done: number; total: number; current?: string | null; bytes?: number; size?: number } | null>(
    null,
  );

  function rowClick(event: MouseEvent, f: RemoteFile) {
    if (f.isDirectory || !rowClickSelects(event)) return;
    selection.click(f.name, selectable, event);
  }

  const mediaFiles = $derived(shown.filter((f) => !f.isDirectory && mediaOf(f.name)).map((f) => f.name));
  let viewerIndex = $state<number | null>(null);
  const openViewer = (name: string) => (viewerIndex = mediaFiles.indexOf(name));

  const q = (p: string) => encodeURIComponent(p);

  let loadSeq = 0;
  async function load(dir = path) {
    const seq = ++loadSeq;
    loading = true;
    error = null;
    try {
      const listing = await api<RemoteFile[]>(`${root}?path=${q(dir)}`);
      if (seq !== loadSeq) return;
      if (dir !== path) {
        selection.clear();
        filter = '';
      }
      files = listing;
      path = dir;
    } catch (err) {
      if (seq === loadSeq) error = (err as Error).message;
    } finally {
      if (seq === loadSeq) loading = false;
    }
  }

  function up() {
    const parts = path.split('/').filter(Boolean);
    parts.pop();
    load(`/${parts.join('/')}`);
  }

  function switchTo(next: 'printer' | 'library') {
    if (next === source) return;
    source = next;
    selection.clear();
    filter = '';
    files = null;
    error = null;
    path = next === 'library' ? LIBRARY_PRINTS : '/';
    if (reachable) load(path);
    else loadSeq++;
  }

  /** Move the selected print files and timelapses to the library: one request, one printer connection. */
  async function moveSelected() {
    const names = [...movable];
    bulk = { label: 'files.movingMany', done: 0, total: names.length };
    try {
      const result = await moveFilesToLibrary(
        printerId,
        names.map((name) => joinPath(path, name)),
        (p) => (bulk = { label: 'files.movingMany', ...p }),
      );
      bulk = null;
      finish(
        result.moved.length ? t('files.movedMany', { count: result.moved.length }) : null,
        result.failed.map((f) => `${f.from.split('/').pop()}: ${f.error}`),
      );
    } catch (err) {
      bulk = null;
      finish(null, [(err as Error).message]);
    }
  }

  async function deleteSelected() {
    const names = [...selectedFiles];
    const ok = await confirmAction({
      title: t('files.confirmDeleteManyTitle', { count: names.length }),
      message: t(library ? 'files.confirmDeleteManyLibrary' : 'files.confirmDeleteMany', { count: names.length }),
      confirmLabel: t('common.delete'),
      danger: true,
    });
    if (!ok) return;
    let deleted = 0;
    const failures: string[] = [];
    bulk = { label: 'files.deleting', done: 0, total: names.length };
    for (const name of names) {
      try {
        await api(`${root}?path=${q(joinPath(path, name))}`, { method: 'DELETE' });
        deleted += 1;
      } catch (err) {
        failures.push(`${name}: ${(err as Error).message}`);
      }
      bulk = { ...bulk, done: bulk.done + 1 };
    }
    bulk = null;
    finish(deleted ? t('files.deletedMany', { count: deleted }) : null, failures);
  }

  function finish(success: string | null, failures: string[]) {
    if (success) toast(success, 'success');
    if (failures.length) toastError(new Error(failures.join('\n')));
    selection.clear();
    load();
  }

  let autoLoaded = false;
  $effect(() => {
    if (online && !autoLoaded) {
      autoLoaded = true;
      load('/');
    }
  });

  async function remove(file: RemoteFile) {
    const ok = await confirmAction({
      title: t('files.confirmDeleteTitle'),
      message: t(library ? 'files.confirmDeleteLibrary' : 'files.confirmDelete', { name: file.name }),
      confirmLabel: t('common.delete'),
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`${root}?path=${q(joinPath(path, file.name))}`, { method: 'DELETE' });
      toast(t('files.deleted'), 'success');
      load();
    } catch (err) {
      toastError(err);
    }
  }

  async function upload(event: Event) {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    uploading = true;
    try {
      const body = new FormData();
      body.append('file', file);
      await api(`${root}/upload?path=${q(path)}`, { body });
      toast(t('files.uploaded', { name: file.name }), 'success');
      load();
    } catch (err) {
      toastError(err);
    } finally {
      uploading = false;
      input.value = '';
    }
  }

</script>

<section class="card stack">
  <header style="margin:0">
    <h2>{t('files.title')}</h2>
    <div class="row">
      <!-- Disabled while a folder loads: `path` only switches once its listing arrives. -->
      <div class="segmented" role="group" aria-label={t('files.source')}>
        <button class="small" class:active={!library} aria-pressed={!library} onclick={() => switchTo('printer')}>{t('files.onPrinter')}</button>
        <button class="small" class:active={library} aria-pressed={library} onclick={() => switchTo('library')} title={t('files.libraryHint')}>{t('files.library')}</button>
      </div>
      {#if can('operator') && canUpload}
        <label class="btn small" class:disabled={!reachable || uploading || loading}>
          {uploading ? t('files.uploading') : t('files.upload')}
          <input type="file" hidden accept={library ? '.3mf,.gcode' : undefined} onchange={upload} disabled={!reachable || uploading || loading} />
        </label>
      {/if}
      <button class="small" onclick={() => load()} disabled={!reachable || loading}>
        {loading ? t('common.loading') : t('common.reload')}
      </button>
    </div>
  </header>

  {#if files === null && loading}
    <div class="muted small">{library ? t('common.loading') : t('files.connecting')}</div>
  {:else if files === null && !reachable}
    <div class="muted small">{t('files.offline')}</div>
  {/if}

  {#if files !== null || error}
    <div class="row">
      {#each SHORTCUTS[source] as dir}
        <button class="small" class:active={path === dir} onclick={() => load(dir)} disabled={!reachable}>{dir}</button>
      {/each}
    </div>
    <div class="row small">
      {#if path !== '/'}<button class="small ghost" onclick={up} title={t('files.parent')} aria-label={t('files.parent')}>↑</button>{/if}
      <code>{path}</code>
    </div>
  {/if}

  {#if error}<div class="alert error small">{error}</div>{/if}

  {#if files && files.length > 0}
    <div class="row listbar">
      <input class="search" type="search" placeholder={t('files.search')} aria-label={t('files.search')} bind:value={filter} />
      {#if bulk}
        <span class="small">{t(bulk.label, { done: Math.min(bulk.done + (bulk.current ? 1 : 0), bulk.total), total: bulk.total })}</span>
        {#if bulk.current && bulk.size}
          <span class="muted small ellipsis" title={bulk.current}>
            {bulk.current.split('/').pop()} · {t('files.transferred', { done: formatBytes(bulk.bytes ?? 0), size: formatBytes(bulk.size) })}
          </span>
          <progress max={bulk.size} value={bulk.bytes ?? 0}></progress>
        {/if}
      {:else if selection.size}
        <span class="small"><b>{t('files.selected', { count: selectedFiles.length })}</b></span>
        {#if can('operator') && !library}
          <button
            class="small primary"
            onclick={moveSelected}
            disabled={!online || movable.length === 0}
            title={movable.length ? t('files.moveToLibraryHint') : t('files.nothingMovable')}
          >
            {movable.length && movable.length < selectedFiles.length
              ? t('files.moveSomeToLibrary', { count: movable.length })
              : t('files.moveToLibrary')}
          </button>
        {/if}
        {#if can('operator')}
          <button class="small danger" onclick={deleteSelected} disabled={!reachable}>{t('common.delete')}</button>
        {/if}
        <button class="small ghost" onclick={() => selection.clear()}>{t('files.clearSelection')}</button>
      {:else}
        <span class="muted small hint">{t('files.selectHint')}</span>
      {/if}
    </div>
  {/if}

  {#if files && files.length === 0}
    <div class="muted small">{t('files.emptyFolder')}</div>
  {:else if files && shown.length === 0}
    <div class="muted small">{t('files.noMatch')}</div>
  {:else if files}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_static_element_interactions -->
    <div class="table-wrap" tabindex="0" onkeydown={selection.keys(() => selectable)}>
      <table>
        <thead>
          <tr>
            <th class="check">
              <input
                type="checkbox"
                aria-label={t('files.selectAll')}
                checked={selectable.length > 0 && selectedFiles.length === selectable.length}
                indeterminate={selectedFiles.length > 0 && selectedFiles.length < selectable.length}
                disabled={selectable.length === 0 || bulk !== null}
                onchange={() => (selectedFiles.length === selectable.length ? selection.clear() : selection.all(selectable))}
              />
            </th>
            <th colspan="3" class="muted small">{t('files.name')}</th>
          </tr>
        </thead>
        <tbody>
          {#each shown as f (f.name)}
            {@const picked = !f.isDirectory && selection.has(f.name)}
            <tr class:selected={picked} onclick={(e) => rowClick(e, f)} onmousedown={(e) => e.shiftKey && e.preventDefault()}>
              <td class="check">
                {#if !f.isDirectory}
                  <input type="checkbox" checked={picked} disabled={bulk !== null} aria-label={t('files.selectOne', { name: f.name })} onchange={() => selection.toggle(f.name)} />
                {/if}
              </td>
              <td class="name">
                {#if f.isDirectory}
                  <button class="link" onclick={() => load(joinPath(path, f.name))}>📁 {f.name}</button>
                {:else if mediaOf(f.name)}
                  <button class="link" onclick={(e) => !(e.shiftKey || e.ctrlKey || e.metaKey) && openViewer(f.name)}>
                    {mediaOf(f.name)?.kind === 'video' ? '🎬' : '🖼'} {f.name}
                  </button>
                {:else}
                  <span>{f.name}</span>
                {/if}
              </td>
              <td class="muted small nowrap">{f.isDirectory ? '' : formatBytes(f.size)}</td>
              <td class="actions">
                {#if !f.isDirectory}
                  {#if PROJECT_FILE.test(f.name) && can('operator')}
                    <button class="small primary" onclick={() => (printTarget = { path: joinPath(path, f.name), source })} disabled={!online}>{t('files.print')}</button>
                  {/if}
                  {#if mediaOf(f.name)}
                    {@const label = mediaOf(f.name)?.kind === 'video' ? t('files.play') : t('files.view')}
                    <button class="small" onclick={() => openViewer(f.name)} title={label} aria-label={label}>▶</button>
                  {/if}
                  <a class="btn small" href="{root}/download?path={q(joinPath(path, f.name))}" title={t('common.download')} aria-label={t('common.download')}>⬇</a>
                  {#if can('operator')}
                    <button class="small danger" onclick={() => remove(f)} title={t('common.delete')} aria-label={t('common.delete')}>✕</button>
                  {/if}
                {/if}
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {/if}
</section>

{#if viewerIndex !== null && viewerIndex >= 0}
  <MediaViewer printerId={library ? null : printerId} dir={path} items={mediaFiles} bind:index={viewerIndex} onClose={() => (viewerIndex = null)} />
{/if}

{#if printTarget}
  <PrintDialog {printerId} path={printTarget.path} source={printTarget.source} onClose={() => (printTarget = null)} />
{/if}

<style>
  .table-wrap {
    max-height: calc(100vh - 360px);
    min-height: 200px;
    overflow: auto;
  }
  .table-wrap:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  .listbar {
    flex-wrap: wrap;
    gap: 8px;
    min-height: 32px;
  }
  .search {
    width: min(240px, 100%);
  }
  .listbar progress {
    width: 120px;
  }
  .ellipsis {
    max-width: 220px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  th.check,
  td.check {
    width: 28px;
    padding-right: 0;
  }
  tr.selected td {
    background: color-mix(in srgb, var(--accent) 14%, transparent);
  }
  tbody tr {
    cursor: default;
  }
  .name {
    word-break: break-all;
  }
  .actions {
    text-align: right;
    white-space: nowrap;
  }
  .actions > * {
    margin-left: 4px;
  }
  .nowrap {
    white-space: nowrap;
  }
  button.link {
    background: none;
    border: none;
    padding: 0;
    color: var(--text);
  }
  button.link:hover {
    color: var(--accent);
    background: none;
  }
  .segmented {
    display: inline-flex;
  }
  .segmented button {
    border-radius: 0;
  }
  .segmented button:first-child {
    border-radius: var(--radius-sm) 0 0 var(--radius-sm);
  }
  .segmented button:last-child {
    border-radius: 0 var(--radius-sm) var(--radius-sm) 0;
    margin-left: -1px;
  }
  label.btn.disabled {
    opacity: 0.45;
    pointer-events: none;
  }
  @media (max-width: 700px) {
    .table-wrap {
      max-height: none;
      min-height: 0;
    }
    tr {
      display: grid;
      grid-template-columns: 28px minmax(0, 1fr) auto;
      align-items: center;
      border-bottom: 1px solid var(--border);
      padding: 6px 0;
    }
    td,
    th {
      border-bottom: none;
      padding: 2px 4px;
    }
    td.check {
      grid-row: 1 / span 2;
    }
    td.name {
      grid-column: 2 / -1;
    }
    .listbar .hint {
      display: none;
    }
    .actions > * {
      margin-left: 6px;
    }
  }
</style>
