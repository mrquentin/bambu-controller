<script lang="ts">
  import { onMount, tick } from 'svelte';
  import type { LibraryUsage, PrinterSummary, RemoteFile } from '../../../shared/api.ts';
  import { LIBRARY_PRINTS, LIBRARY_TIMELAPSES, PROJECT_FILE, joinPath, mediaOf, projectName } from '../../../shared/files.ts';
  import { api } from '../lib/api';
  import { formatBytes } from '../lib/bambu';
  import { confirmAction } from '../lib/confirm.svelte';
  import { formatDate, t } from '../lib/i18n.svelte';
  import { backdrop, modal } from '../lib/motion';
  import { can } from '../lib/session.svelte';
  import { Selection } from '../lib/selection.svelte';
  import { toast, toastError } from '../lib/toast.svelte';
  import EmptyState from '../components/EmptyState.svelte';
  import FileTable from '../components/FileTable.svelte';
  import Icon from '../components/Icon.svelte';
  import IconButton from '../components/IconButton.svelte';
  import MediaViewer from '../components/MediaViewer.svelte';
  import PageHeader from '../components/PageHeader.svelte';
  import PathCrumbs from '../components/PathCrumbs.svelte';
  import PrintDialog from '../components/PrintDialog.svelte';
  import UploadButton from '../components/UploadButton.svelte';

  /**
   * The library (files kept on this server): how full it is, and its two
   * folders to browse and manage: open, play, print on a printer, download,
   * rename, delete, add folders and print files.
   */
  const ROOTS = [
    { path: LIBRARY_PRINTS, label: 'library.prints' },
    { path: LIBRARY_TIMELAPSES, label: 'library.timelapses' },
  ] as const;

  let usage = $state<LibraryUsage | null>(null);
  let path = $state<string>(LIBRARY_PRINTS);
  let files = $state<RemoteFile[] | null>(null);
  let loading = $state(false);
  let error = $state<string | null>(null);
  let filter = $state('');
  let uploading = $state(false);

  /** Inline editing: a new folder's name, or the entry being renamed and its new name. */
  let newFolder = $state<string | null>(null);
  let renaming = $state<{ from: string; name: string } | null>(null);

  let printers = $state<PrinterSummary[]>([]);
  /** Print: pick the printer, then the print dialog. */
  let printPick = $state<string | null>(null);
  let printTarget = $state<{ printerId: number; path: string } | null>(null);

  const root = $derived(ROOTS.find((r) => path === r.path || path.startsWith(`${r.path}/`))!.path);
  const rootInfo = $derived(ROOTS.find((r) => r.path === root)!);
  /** The path from the folder's root (Print files / Timelapses), as breadcrumbs. */
  const crumbs = $derived(
    path
      .split('/')
      .filter(Boolean)
      .map((name, i, all) => ({ label: i === 0 ? t(rootInfo.label) : name, path: `/${all.slice(0, i + 1).join('/')}` })),
  );
  const shown = $derived((files ?? []).filter((f) => !filter || f.name.toLowerCase().includes(filter.trim().toLowerCase())));
  // Timelapse thumbnails (<video>.jpg) go with their video.
  const visible = $derived(
    root === LIBRARY_TIMELAPSES ? shown.filter((f) => f.isDirectory || !(/\.jpg$/i.test(f.name) && (files ?? []).some((v) => `${v.name}.jpg` === f.name))) : shown,
  );
  /** Files can be selected (folders can't) to delete them together. */
  const selection = new Selection();
  const selectable = $derived(visible.filter((f) => !f.isDirectory).map((f) => f.name));
  $effect(() => selection.keepOnly(selectable));
  const selectedFiles = $derived(selectable.filter((name) => selection.has(name)));
  let deleting = $state<{ done: number; total: number } | null>(null);

  const mediaFiles = $derived(visible.filter((f) => !f.isDirectory && mediaOf(f.name)).map((f) => f.name));
  let viewerIndex = $state<number | null>(null);

  const q = (p: string) => encodeURIComponent(p);
  const isOnline = (p: PrinterSummary) => p.connection.status === 'online';

  let loadSeq = 0;
  async function load(dir = path) {
    const seq = ++loadSeq;
    loading = true;
    error = null;
    try {
      const listing = await api<RemoteFile[]>(`/api/library?path=${q(dir)}`);
      if (seq !== loadSeq) return;
      if (dir !== path) {
        filter = '';
        selection.clear();
      }
      files = listing;
      path = dir;
      newFolder = null;
      renaming = null;
    } catch (err) {
      if (seq === loadSeq) error = (err as Error).message;
    } finally {
      if (seq === loadSeq) loading = false;
    }
  }

  async function loadUsage() {
    try {
      usage = await api<LibraryUsage>('/api/library/usage');
    } catch {
      // The listing reports errors; the summary just stays as it was.
    }
  }

  function refresh() {
    load();
    loadUsage();
  }

  onMount(() => {
    refresh();
    api<PrinterSummary[]>('/api/printers')
      .then((list) => (printers = list))
      .catch(() => {});
  });

  async function upload(chosen: File[]) {
    uploading = true;
    try {
      for (const file of chosen) {
        const body = new FormData();
        body.append('file', file);
        const res = await api<{ name: string }>(`/api/library/upload?path=${q(path)}`, { body });
        toast(t('files.uploaded', { name: res.name }), 'success');
      }
    } catch (err) {
      toastError(err);
    } finally {
      uploading = false;
      refresh();
    }
  }

  async function startNewFolder() {
    renaming = null;
    newFolder = '';
    await tick();
    document.getElementById('library-new-folder')?.focus();
  }

  async function createFolder() {
    const name = newFolder?.trim();
    if (!name) return void (newFolder = null);
    try {
      await api('/api/library/folders', { body: { path, name } });
      newFolder = null;
      load();
    } catch (err) {
      toastError(err);
    }
  }

  async function startRename(f: RemoteFile) {
    newFolder = null;
    renaming = { from: joinPath(path, f.name), name: f.name };
    await tick();
    const input = document.getElementById('library-rename') as HTMLInputElement | null;
    input?.focus();
    // Select the name without its extension, as file managers do.
    const ext = f.isDirectory ? null : /(\.gcode)?\.[^.]+$/i.exec(f.name);
    input?.setSelectionRange(0, ext ? ext.index : f.name.length);
  }

  async function rename() {
    if (!renaming) return;
    const { from, name } = renaming;
    if (!name.trim() || name.trim() === from.split('/').pop()) return void (renaming = null);
    try {
      await api('/api/library/rename', { body: { path: from, name: name.trim() } });
      renaming = null;
      load();
    } catch (err) {
      toastError(err);
    }
  }

  const editKeys = (save: () => void, cancel: () => void) => (e: KeyboardEvent) => {
    if (e.key === 'Enter') save();
    else if (e.key === 'Escape') {
      e.stopPropagation();
      cancel();
    }
  };

  async function remove(f: RemoteFile) {
    const ok = await confirmAction({
      title: f.isDirectory ? t('library.confirmDeleteFolderTitle') : t('files.confirmDeleteTitle'),
      message: t(f.isDirectory ? 'library.confirmDeleteFolder' : 'files.confirmDeleteLibrary', { name: f.name }),
      confirmLabel: t('common.delete'),
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`/api/library?path=${q(joinPath(path, f.name))}`, { method: 'DELETE' });
      toast(t('files.deleted'), 'success');
      refresh();
    } catch (err) {
      toastError(err);
    }
  }

  async function deleteSelected() {
    const names = [...selectedFiles];
    const ok = await confirmAction({
      title: t('files.confirmDeleteManyTitle', { count: names.length }),
      message: t('files.confirmDeleteManyLibrary', { count: names.length }),
      confirmLabel: t('common.delete'),
      danger: true,
    });
    if (!ok) return;
    let deleted = 0;
    const failures: string[] = [];
    deleting = { done: 0, total: names.length };
    for (const name of names) {
      try {
        await api(`/api/library?path=${q(joinPath(path, name))}`, { method: 'DELETE' });
        deleted += 1;
      } catch (err) {
        failures.push(`${name}: ${(err as Error).message}`);
      }
      deleting = { ...deleting, done: deleting.done + 1 };
    }
    deleting = null;
    if (deleted) toast(t('files.deletedMany', { count: deleted }), 'success');
    if (failures.length) toastError(new Error(failures.join('\n')));
    selection.clear();
    refresh();
  }

  function print(f: RemoteFile) {
    const target = joinPath(path, f.name);
    const online = printers.filter(isOnline);
    // One printer that can print: no need to ask which.
    if (printers.length === 1 && online.length === 1) printTarget = { printerId: online[0].printer.id, path: target };
    else printPick = target;
  }

  /** The two folders are tabs: arrow keys move between them. */
  function tabKeys(e: KeyboardEvent) {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home' && e.key !== 'End') return;
    e.preventDefault();
    const at = ROOTS.findIndex((r) => r.path === root);
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? ROOTS.length - 1 : (at + (e.key === 'ArrowRight' ? 1 : -1) + ROOTS.length) % ROOTS.length;
    load(ROOTS[next].path);
    document.getElementById(`library-tab-${next}`)?.focus();
  }

  const usageOf = (folder: string) => usage?.folders.find((u) => u.path === folder) ?? null;
  // Both folders are usually on the same disk: show its free space once, unless they differ.
  const disks = $derived.by(() => {
    const seen = new Map<string, { free: number; total: number }>();
    for (const u of usage?.folders ?? []) {
      if (u.freeBytes === null || u.totalBytes === null) continue;
      seen.set(`${u.totalBytes}`, { free: u.freeBytes, total: u.totalBytes });
    }
    return [...seen.values()];
  });
</script>

<div class="container stack library">
  <PageHeader title={t('library.title')} subtitle={t('library.intro')}>
    {#snippet actions()}
      <IconButton icon="refresh" label={loading ? t('common.loading') : t('common.reload')} onclick={refresh} disabled={loading} />
      {#if can('operator')}
        <button onclick={startNewFolder} disabled={loading || files === null}><Icon name="plus" size={18} />{t('library.newFolder')}</button>
        {#if root === LIBRARY_PRINTS}
          <UploadButton variant="primary" multiple accept=".3mf,.gcode" busy={uploading} disabled={loading || files === null} onfiles={upload} />
        {/if}
      {/if}
    {/snippet}
  </PageHeader>

  <div class="summary">
    <!-- The two folders, with what they hold, are the tabs of the listing below. -->
    <div class="tabs" role="tablist" aria-label={t('library.folders')}>
      {#each ROOTS as r, i (r.path)}
        {@const u = usageOf(r.path)}
        {@const on = root === r.path}
        <button
          id="library-tab-{i}"
          class="card stat tab"
          role="tab"
          aria-selected={on}
          aria-controls="library-panel"
          tabindex={on ? 0 : -1}
          onclick={() => !on || path !== r.path ? load(r.path) : undefined}
          onkeydown={tabKeys}
        >
          <span class="row small tab-name"><Icon name={r.path === LIBRARY_PRINTS ? 'file' : 'film'} size={16} /> {t(r.label)}</span>
          <b class="num">{u ? t('library.files', { count: u.files }) : '—'}</b>
          <span class="muted small num">{u ? formatBytes(u.bytes) : ''}</span>
        </button>
      {/each}
    </div>
    {#each disks as d, i (i)}
      {@const used = Math.min(100, Math.max(0, ((d.total - d.free) / d.total) * 100))}
      <div class="card stat disk">
        <span class="small muted">{t('library.disk')}</span>
        <b class="num">{t('library.free', { size: formatBytes(d.free) })}</b>
        <div class="meter" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow={Math.round(used)} aria-label={t('library.disk')}>
          <span style="width:{used}%" class:warn={used > 90}></span>
        </div>
        <span class="muted small num">{t('library.ofTotal', { size: formatBytes(d.total) })}</span>
      </div>
    {/each}
  </div>

  <div class="card stack table-panel" id="library-panel" role="tabpanel" aria-labelledby="library-tab-{ROOTS.findIndex((r) => r.path === root)}">
    <div class="toolbar">
      <PathCrumbs label={t('library.location')} icon={rootInfo.path === LIBRARY_PRINTS ? 'file' : 'film'} {crumbs} onnavigate={(dir) => load(dir)} />
      <span class="spacer"></span>
      {#if files?.length || filter}
        <input class="search" type="search" placeholder={t('library.filter')} aria-label={t('library.filter')} bind:value={filter} />
      {/if}
    </div>

    {#if deleting}
      <div class="row small listbar">{t('files.deleting', { done: deleting.done, total: deleting.total })}</div>
    {:else if selection.size}
      <div class="row small listbar">
        <b>{t('files.selected', { count: selectedFiles.length })}</b>
        {#if can('operator')}<button class="small danger" onclick={deleteSelected}><Icon name="trash" size={16} />{t('common.delete')}</button>{/if}
        <button class="small ghost" onclick={() => selection.clear()}>{t('files.clearSelection')}</button>
      </div>
    {/if}

    {#if error}<div class="alert error small">{error}</div>{/if}

    {#if files === null && !error}
      <div class="muted small">{t('common.loading')}</div>
    {:else if files}
      <FileTable
        files={visible}
        {selection}
        {selectable}
        label={t(rootInfo.label)}
        locked={deleting !== null}
        onfolder={(f) => load(joinPath(path, f.name))}
        onmedia={(f) => (viewerIndex = mediaFiles.indexOf(f.name))}
        editing={renaming ? renaming.from.split('/').pop() : null}
      >
        {#snippet top()}
          {#if newFolder !== null}
            <tr class="full">
              <td colspan="5">
                <span class="editor">
                  <Icon name="folder" size={18} />
                  <input
                    id="library-new-folder"
                    bind:value={newFolder}
                    placeholder={t('library.folderName')}
                    aria-label={t('library.folderName')}
                    onkeydown={editKeys(createFolder, () => (newFolder = null))}
                  />
                  <button class="small primary" onclick={createFolder}>{t('library.create')}</button>
                  <button class="small ghost" onclick={() => (newFolder = null)}>{t('common.cancel')}</button>
                </span>
              </td>
            </tr>
          {/if}
        {/snippet}
        {#snippet editor()}
          {#if renaming}
            <span class="editor">
              <input id="library-rename" bind:value={renaming.name} aria-label={t('library.rename')} onkeydown={editKeys(rename, () => (renaming = null))} />
              <button class="small primary" onclick={rename}>{t('common.save')}</button>
              <button class="small ghost" onclick={() => (renaming = null)}>{t('common.cancel')}</button>
            </span>
          {/if}
        {/snippet}
        {#snippet actions(f)}
          {@const full = joinPath(path, f.name)}
          {@const media = f.isDirectory ? null : mediaOf(f.name)}
          {#if PROJECT_FILE.test(f.name) && can('operator')}
            <button
              class="small primary print"
              onclick={() => print(f)}
              disabled={!printers.some(isOnline)}
              title={printers.some(isOnline) ? undefined : t('library.noPrinterOnline')}
            >
              <Icon name="play" size={14} />{t('files.print')}
            </button>
          {/if}
          {#if media}
            <IconButton
              icon={media.kind === 'video' ? 'play' : 'image'}
              label={media.kind === 'video' ? t('files.play') : t('files.view')}
              variant="ghost"
              size="small"
              onclick={() => (viewerIndex = mediaFiles.indexOf(f.name))}
            />
          {/if}
          {#if !f.isDirectory}
            <IconButton icon="download" label={t('common.download')} variant="ghost" size="small" href="/api/library/download?path={q(full)}" />
          {/if}
          {#if can('operator')}
            <IconButton icon="pencil" label={t('library.rename')} variant="ghost" size="small" onclick={() => startRename(f)} />
            <IconButton icon="trash" label={t('common.delete')} variant="ghost" class="danger" size="small" onclick={() => remove(f)} />
          {/if}
        {/snippet}
        {#snippet empty()}
          {#if newFolder === null}
            {#if filter}
              <p class="muted small empty-note">{t('library.noMatch')}</p>
            {:else if path !== root}
              <EmptyState icon="folder" title={t('files.emptyFolder')} compact />
            {:else if root === LIBRARY_PRINTS}
              <EmptyState icon="file" title={t('library.emptyPrintsTitle')} text={t('library.emptyPrints')}>
                {#snippet action()}
                  {#if can('operator')}
                    <UploadButton variant="primary" multiple accept=".3mf,.gcode" busy={uploading} onfiles={upload} label={t('files.uploadHere')} />
                  {/if}
                {/snippet}
              </EmptyState>
            {:else}
              <EmptyState icon="film" title={t('library.emptyTimelapsesTitle')} text={t('library.emptyTimelapses')}>
                {#snippet action()}<a class="btn" href="#/timelapses"><Icon name="film" size={18} />{t('timelapses.title')}</a>{/snippet}
              </EmptyState>
            {/if}
          {/if}
        {/snippet}
      </FileTable>
    {/if}
  </div>
</div>

<svelte:window onkeydown={(e) => e.key === 'Escape' && printPick && (printPick = null)} />

{#if printPick}
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
  <div class="modal-backdrop" transition:backdrop onclick={(e) => e.target === e.currentTarget && (printPick = null)}>
    <div class="modal stack" transition:modal role="dialog" aria-modal="true" aria-labelledby="pick-title">
      <h2 id="pick-title">{t('library.pickPrinter')}</h2>
      <p class="pick-file">
        <b>{projectName(printPick.split('/').pop() ?? printPick)}</b>
        <span class="muted small">{printPick}</span>
      </p>
      <div class="stack picks">
        {#each printers as p (p.printer.id)}
          <button
            class="pick"
            disabled={!isOnline(p)}
            onclick={() => {
              printTarget = { printerId: p.printer.id, path: printPick! };
              printPick = null;
            }}
          >
            <Icon name="printer" size={18} />
            <span>{p.printer.name}</span>
            <span class="spacer"></span>
            <span class="muted small">{isOnline(p) ? p.printer.model : t('library.offline')}</span>
          </button>
        {/each}
      </div>
      <div class="row" style="justify-content:flex-end">
        <button onclick={() => (printPick = null)}>{t('common.cancel')}</button>
      </div>
    </div>
  </div>
{/if}

{#if printTarget}
  <PrintDialog printerId={printTarget.printerId} path={printTarget.path} source="library" onClose={() => (printTarget = null)} />
{/if}

{#if viewerIndex !== null && viewerIndex >= 0}
  <MediaViewer printerId={null} dir={path} items={mediaFiles} bind:index={viewerIndex} onClose={() => (viewerIndex = null)} />
{/if}

<style>
  /* A file list stays readable on very wide screens. */
  .library {
    container: library / inline-size;
    max-width: calc(1440px + 2 * var(--page-pad));
  }
  .summary {
    display: grid;
    grid-template-columns: minmax(0, 2fr) repeat(auto-fit, minmax(min(220px, 100%), 1fr));
    gap: 12px;
  }
  .tabs {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 12px;
  }
  .stat {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    justify-content: flex-start;
    gap: 4px;
    text-align: left;
    color: var(--text);
    margin: 0;
    white-space: normal;
    font-weight: 400;
  }
  .stat b {
    font-size: 1.15rem;
  }
  .tab {
    display: grid;
    grid-row: span 3;
    grid-template-rows: subgrid;
    grid-template-columns: minmax(0, 1fr);
    position: relative;
    cursor: pointer;
  }
  .tab:hover:not([aria-selected='true']) {
    background: var(--card-2);
    border-color: var(--hover-border);
  }
  .tab .tab-name {
    flex-wrap: nowrap;
    align-items: flex-start;
    overflow-wrap: anywhere;
    text-wrap: balance;
    color: var(--muted);
    font-weight: 500;
  }
  .tab[aria-selected='true'] {
    border-color: var(--accent);
    background: color-mix(in srgb, var(--accent) 8%, var(--card));
    box-shadow: inset 0 0 0 1px var(--accent);
  }
  .tab[aria-selected='true'] .tab-name {
    color: var(--accent);
  }
  .tab:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  .meter {
    width: 100%;
    height: 6px;
    border-radius: 999px;
    background: var(--card-2);
    overflow: hidden;
  }
  .meter span {
    display: block;
    height: 100%;
    background: var(--accent);
  }
  .meter span.warn {
    background: var(--danger, #d33);
  }
  .toolbar {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    margin: 0 0 0 -8px;
  }
  .search {
    width: min(260px, 100%);
  }
  .listbar {
    flex-wrap: wrap;
    gap: 8px;
  }
  .editor {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    padding: 4px 0;
  }
  .editor input {
    flex: 1 1 200px;
    max-width: 420px;
  }
  .editor :global(.icon) {
    color: var(--accent);
  }
  .print {
    margin-right: 4px;
  }
  .empty-note {
    padding: 12px 4px;
    margin: 0;
  }
  .pick-file {
    display: flex;
    flex-direction: column;
    gap: 2px;
    margin: 0;
    overflow-wrap: anywhere;
  }
  .picks {
    gap: 6px;
  }
  .pick {
    display: flex;
    align-items: center;
    gap: 10px;
    text-align: left;
  }
  @container library (max-width: 680px) {
    .summary {
      grid-template-columns: minmax(0, 1fr);
    }
  }
  @media (max-width: 700px) {
    .search {
      width: 100%;
    }
  }
</style>
