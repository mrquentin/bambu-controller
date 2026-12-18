<script lang="ts">
  import type { RemoteFile } from '../../../shared/api.ts';
  import { LIBRARY_PRINTS, LIBRARY_TIMELAPSES, PROJECT_FILE, joinPath, mediaOf, movableToLibrary } from '../../../shared/files.ts';
  import { api } from '../lib/api';
  import { formatBytes } from '../lib/bambu';
  import { toast, toastError } from '../lib/toast.svelte';
  import { t } from '../lib/i18n.svelte';
  import { confirmAction } from '../lib/confirm.svelte';
  import { can } from '../lib/session.svelte';
  import { Selection } from '../lib/selection.svelte';
  import { moveToLibrary as moveFilesToLibrary } from '../lib/library-move';
  import EmptyState from './EmptyState.svelte';
  import FileTable from './FileTable.svelte';
  import Icon from './Icon.svelte';
  import IconButton from './IconButton.svelte';
  import MediaViewer from './MediaViewer.svelte';
  import PathCrumbs from './PathCrumbs.svelte';
  import PrintDialog from './PrintDialog.svelte';
  import Segmented from './Segmented.svelte';
  import UploadButton from './UploadButton.svelte';

  let { printerId, online }: { printerId: number; online: boolean } = $props();

  /** Folders to jump to, from the "Go to" menu. */
  const SHORTCUTS = { printer: ['/cache', '/model', '/timelapse'], library: [LIBRARY_PRINTS, LIBRARY_TIMELAPSES] };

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

  /** The library's two folders have names; printer folders are shown as they are. */
  const folderLabel = (dir: string) =>
    dir === LIBRARY_PRINTS ? t('library.prints') : dir === LIBRARY_TIMELAPSES ? t('library.timelapses') : (dir.split('/').pop() ?? dir);

  /** The path as breadcrumbs, from the root (the printer's storage, or the library). */
  const crumbs = $derived([
    { label: library ? t('files.library') : t('files.root'), path: '/' },
    ...path
      .split('/')
      .filter(Boolean)
      .map((name, i, all) => {
        const at = `/${all.slice(0, i + 1).join('/')}`;
        return { label: library ? folderLabel(at) : name, path: at };
      }),
  ]);
  const shortcuts = $derived(SHORTCUTS[source].filter((dir) => dir !== path));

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

  async function upload([file]: File[]) {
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
    }
  }

</script>

<section class="card stack files table-panel">
  <header style="margin:0">
    <div class="title">
      <h2>{t('files.title')}</h2>
      <!-- The library can also be browsed here, to print its files on this printer. -->
      <Segmented
        label={t('files.source')}
        value={source}
        onchange={switchTo}
        options={[
          { value: 'printer', label: t('files.onPrinter') },
          { value: 'library', label: t('files.library'), title: t('files.libraryHint') },
        ]}
      />
    </div>
    <div class="row">
      <!-- Disabled while a folder loads: `path` only switches once its listing arrives. -->
      {#if can('operator') && canUpload}
        <UploadButton accept={library ? '.3mf,.gcode' : undefined} busy={uploading} disabled={!reachable || loading} onfiles={upload} />
      {/if}
      <IconButton icon="refresh" label={loading ? t('common.loading') : t('common.reload')} onclick={() => load()} disabled={!reachable || loading} />
    </div>
  </header>

  {#if files === null && loading}
    <div class="muted small">{library ? t('common.loading') : t('files.connecting')}</div>
  {:else if files === null && !reachable}
    <EmptyState icon="printer" title={t('files.offline')} compact />
  {/if}

  {#if files !== null || error}
    <div class="pathbar">
      <PathCrumbs label={t('library.location')} icon={library ? 'library' : 'home'} {crumbs} disabled={!reachable} onnavigate={(dir) => load(dir)} />
      <span class="spacer"></span>
      {#if shortcuts.length}
        <select
          class="goto"
          aria-label={t('files.goTo')}
          disabled={!reachable}
          value=""
          onchange={(e) => {
            const dir = e.currentTarget.value;
            e.currentTarget.value = '';
            if (dir) load(dir);
          }}
        >
          <option value="" disabled>{t('files.goTo')}</option>
          {#each shortcuts as dir (dir)}<option value={dir}>{library ? folderLabel(dir) : dir}</option>{/each}
        </select>
      {/if}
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
          <button class="small danger" onclick={deleteSelected} disabled={!reachable}><Icon name="trash" size={16} />{t('common.delete')}</button>
        {/if}
        <button class="small ghost" onclick={() => selection.clear()}>{t('files.clearSelection')}</button>
      {:else}
        <span class="muted small hint">{t('files.selectHint')}</span>
      {/if}
    </div>
  {/if}

  {#if files && files.length > 0 && shown.length === 0}
    <div class="muted small">{t('files.noMatch')}</div>
  {:else if files}
    <FileTable
      files={shown}
      {selection}
      {selectable}
      label={t('files.title')}
      locked={bulk !== null}
      onfolder={(f) => load(joinPath(path, f.name))}
      onmedia={(f) => openViewer(f.name)}
    >
      {#snippet actions(f)}
        {#if !f.isDirectory}
          {@const media = mediaOf(f.name)}
          {#if PROJECT_FILE.test(f.name) && can('operator')}
            <button class="small primary print" onclick={() => (printTarget = { path: joinPath(path, f.name), source })} disabled={!online}>
              <Icon name="play" size={14} />{t('files.print')}
            </button>
          {/if}
          {#if media}
            <IconButton icon={media.kind === 'video' ? 'play' : 'image'} label={media.kind === 'video' ? t('files.play') : t('files.view')} variant="ghost" size="small" onclick={() => openViewer(f.name)} />
          {/if}
          <IconButton icon="download" label={t('common.download')} variant="ghost" size="small" href="{root}/download?path={q(joinPath(path, f.name))}" />
          {#if can('operator')}
            <IconButton icon="trash" label={t('common.delete')} variant="ghost" class="danger" size="small" onclick={() => remove(f)} disabled={!reachable} />
          {/if}
        {/if}
      {/snippet}
      {#snippet empty()}
        <EmptyState icon="folder" title={t('files.emptyFolder')} text={canUpload && can('operator') ? t('files.emptyFolderHint') : undefined} compact>
          {#snippet action()}
            {#if can('operator') && canUpload}
              <UploadButton accept={library ? '.3mf,.gcode' : undefined} busy={uploading} disabled={!reachable || loading} onfiles={upload} label={t('files.uploadHere')} />
            {/if}
          {/snippet}
        </EmptyState>
      {/snippet}
    </FileTable>
  {/if}
</section>

{#if viewerIndex !== null && viewerIndex >= 0}
  <MediaViewer printerId={library ? null : printerId} dir={path} items={mediaFiles} bind:index={viewerIndex} onClose={() => (viewerIndex = null)} />
{/if}

{#if printTarget}
  <PrintDialog {printerId} path={printTarget.path} source={printTarget.source} onClose={() => (printTarget = null)} />
{/if}

<style>
  .title {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px 14px;
    min-width: 0;
  }
  .pathbar {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px 8px;
    margin: 0 -8px;
  }
  .goto {
    width: auto;
    padding-block: 5px;
    font-size: 0.85rem;
    margin-right: 8px;
  }
  .listbar {
    flex-wrap: wrap;
    gap: 8px;
    min-height: 36px;
  }
  .search {
    width: min(260px, 100%);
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
  .print {
    margin-right: 4px;
  }
  @media (max-width: 700px) {
    .listbar .hint {
      display: none;
    }
    .search {
      width: 100%;
    }
  }
</style>
