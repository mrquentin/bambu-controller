<script lang="ts">
  import { onMount, tick } from 'svelte';
  import type { LibraryUsage, PrinterSummary, RemoteFile } from '../../../shared/api.ts';
  import { LIBRARY_PRINTS, LIBRARY_TIMELAPSES, PROJECT_FILE, joinPath, mediaOf } from '../../../shared/files.ts';
  import { api } from '../lib/api';
  import { formatBytes } from '../lib/bambu';
  import { confirmAction } from '../lib/confirm.svelte';
  import { formatDate, t } from '../lib/i18n.svelte';
  import { can } from '../lib/session.svelte';
  import { Selection, rowClickSelects } from '../lib/selection.svelte';
  import { toast, toastError } from '../lib/toast.svelte';
  import Icon from '../components/Icon.svelte';
  import MediaViewer from '../components/MediaViewer.svelte';
  import PrintDialog from '../components/PrintDialog.svelte';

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
  const crumbs = $derived(
    path
      .split('/')
      .filter(Boolean)
      .map((name, i, all) => ({ name, path: `/${all.slice(0, i + 1).join('/')}` })),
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

  function rowClick(event: MouseEvent, f: RemoteFile) {
    if (f.isDirectory || !rowClickSelects(event)) return;
    selection.click(f.name, selectable, event);
  }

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

  async function upload(event: Event) {
    const input = event.target as HTMLInputElement;
    const chosen = [...(input.files ?? [])];
    if (!chosen.length) return;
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
      input.value = '';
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

<div class="container stack">
  <div class="row">
    <h1>{t('library.title')}</h1>
    <span class="spacer"></span>
    <button onclick={refresh} disabled={loading}>{loading ? t('common.loading') : t('common.reload')}</button>
  </div>
  <p class="muted small" style="margin:0">{t('library.intro')}</p>

  <div class="summary">
    {#each ROOTS as r (r.path)}
      {@const u = usageOf(r.path)}
      <button class="card stat" class:current={root === r.path} onclick={() => load(r.path)}>
        <span class="row small muted"><Icon name={r.path === LIBRARY_PRINTS ? 'folder' : 'film'} size={16} /> {t(r.label)}</span>
        <b>{u ? t('library.files', { count: u.files }) : '—'}</b>
        <span class="muted small">{u ? formatBytes(u.bytes) : ''}</span>
      </button>
    {/each}
    {#each disks as d, i (i)}
      {@const used = Math.min(100, Math.max(0, ((d.total - d.free) / d.total) * 100))}
      <div class="card stat">
        <span class="small muted">{t('library.disk')}</span>
        <b>{t('library.free', { size: formatBytes(d.free) })}</b>
        <div class="meter" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow={Math.round(used)} aria-label={t('library.disk')}>
          <span style="width:{used}%" class:warn={used > 90}></span>
        </div>
        <span class="muted small">{t('library.ofTotal', { size: formatBytes(d.total) })}</span>
      </div>
    {/each}
  </div>

  <section class="card stack">
    <header style="margin:0" class="toolbar">
      <nav class="crumbs small" aria-label={t('library.location')}>
        {#each crumbs as c, i (c.path)}
          {#if i > 0}<span class="muted">/</span>{/if}
          {#if i === crumbs.length - 1}
            <b>{i === 0 ? t(ROOTS.find((r) => r.path === c.path)!.label) : c.name}</b>
          {:else}
            <button class="link" onclick={() => load(c.path)}>{i === 0 ? t(ROOTS.find((r) => r.path === c.path)!.label) : c.name}</button>
          {/if}
        {/each}
      </nav>
      <div class="row">
        <input class="search" type="search" placeholder={t('library.filter')} aria-label={t('library.filter')} bind:value={filter} />
        {#if can('operator')}
          <button class="small" onclick={startNewFolder} disabled={loading || files === null}>{t('library.newFolder')}</button>
          {#if root === LIBRARY_PRINTS}
            <label class="btn small" class:disabled={uploading || loading || files === null}>
              {uploading ? t('files.uploading') : t('files.upload')}
              <input type="file" hidden multiple accept=".3mf,.gcode" onchange={upload} disabled={uploading || loading || files === null} />
            </label>
          {/if}
        {/if}
      </div>
    </header>

    {#if deleting}
      <div class="row small listbar">{t('files.deleting', { done: deleting.done, total: deleting.total })}</div>
    {:else if selection.size}
      <div class="row small listbar">
        <b>{t('files.selected', { count: selectedFiles.length })}</b>
        {#if can('operator')}<button class="small danger" onclick={deleteSelected}>{t('common.delete')}</button>{/if}
        <button class="small ghost" onclick={() => selection.clear()}>{t('files.clearSelection')}</button>
      </div>
    {/if}

    {#if error}<div class="alert error small">{error}</div>{/if}

    {#if files === null && !error}
      <div class="muted small">{t('common.loading')}</div>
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
                  disabled={selectable.length === 0 || deleting !== null}
                  onchange={() => (selectedFiles.length === selectable.length ? selection.clear() : selection.all(selectable))}
                />
              </th>
              <th colspan="4" class="muted small">{t('files.name')}</th>
            </tr>
          </thead>
          <tbody>
            {#if newFolder !== null}
              <tr>
                <td class="name" colspan="5">
                  <span class="row">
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
            {#if path !== root}
              <tr>
                <td class="name" colspan="5">
                  <button class="link" onclick={() => load(crumbs.at(-2)!.path)}>↑ {t('files.parent')}</button>
                </td>
              </tr>
            {/if}
            {#each visible as f (f.name)}
              {@const full = joinPath(path, f.name)}
              {@const media = f.isDirectory ? null : mediaOf(f.name)}
              {@const picked = !f.isDirectory && selection.has(f.name)}
              <tr class:selected={picked} onclick={(e) => rowClick(e, f)} onmousedown={(e) => e.shiftKey && e.preventDefault()}>
                <td class="check">
                  {#if !f.isDirectory}
                    <input type="checkbox" checked={picked} disabled={deleting !== null} aria-label={t('files.selectOne', { name: f.name })} onchange={() => selection.toggle(f.name)} />
                  {/if}
                </td>
                <td class="name">
                  {#if renaming?.from === full}
                    <span class="row">
                      <input
                        id="library-rename"
                        bind:value={renaming.name}
                        aria-label={t('library.rename')}
                        onkeydown={editKeys(rename, () => (renaming = null))}
                      />
                      <button class="small primary" onclick={rename}>{t('common.save')}</button>
                      <button class="small ghost" onclick={() => (renaming = null)}>{t('common.cancel')}</button>
                    </span>
                  {:else if f.isDirectory}
                    <button class="link" onclick={(e) => !(e.shiftKey || e.ctrlKey || e.metaKey) && load(full)}><Icon name="folder" size={18} /> {f.name}</button>
                  {:else if media}
                    <button class="link" onclick={(e) => !(e.shiftKey || e.ctrlKey || e.metaKey) && (viewerIndex = mediaFiles.indexOf(f.name))}>
                      <Icon name={media.kind === 'video' ? 'film' : 'image'} size={18} /> {f.name}
                    </button>
                  {:else}
                    <span class="file"><Icon name="file" size={18} /> {f.name}</span>
                  {/if}
                </td>
                <td class="muted small nowrap">{f.isDirectory ? '' : formatBytes(f.size)}</td>
                <td class="muted small nowrap when">{f.modifiedAt ? formatDate(new Date(f.modifiedAt), { dateStyle: 'medium', timeStyle: 'short' }) : ''}</td>
                <td class="actions">
                  {#if PROJECT_FILE.test(f.name) && can('operator')}
                    <button class="small primary" onclick={() => print(f)} disabled={!printers.some(isOnline)} title={printers.some(isOnline) ? undefined : t('library.noPrinterOnline')}>
                      {t('files.print')}
                    </button>
                  {/if}
                  {#if media}
                    {@const label = media.kind === 'video' ? t('files.play') : t('files.view')}
                    <button class="small" onclick={() => (viewerIndex = mediaFiles.indexOf(f.name))} title={label} aria-label={label}>▶</button>
                  {/if}
                  {#if !f.isDirectory}
                    <a class="btn small" href="/api/library/download?path={q(full)}" title={t('common.download')} aria-label={t('common.download')}>⬇</a>
                  {/if}
                  {#if can('operator')}
                    <button class="small" onclick={() => startRename(f)} title={t('library.rename')} aria-label={t('library.rename')}>✎</button>
                    <button class="small danger" onclick={() => remove(f)} title={t('common.delete')} aria-label={t('common.delete')}>✕</button>
                  {/if}
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
        {#if visible.length === 0 && newFolder === null}
          <p class="muted small empty-note">
            {filter ? t('library.noMatch') : root === LIBRARY_PRINTS ? t('library.emptyPrints') : t('library.emptyTimelapses')}
          </p>
        {/if}
      </div>
    {/if}
  </section>
</div>

<svelte:window onkeydown={(e) => e.key === 'Escape' && printPick && (printPick = null)} />

{#if printPick}
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
  <div class="modal-backdrop" onclick={(e) => e.target === e.currentTarget && (printPick = null)}>
    <div class="modal stack" role="dialog" aria-modal="true" aria-labelledby="pick-title">
      <h2 id="pick-title">{t('library.pickPrinter')}</h2>
      <code class="small">{printPick}</code>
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
  .summary {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(200px, 100%), 1fr));
    gap: 12px;
  }
  .stat {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 4px;
    text-align: left;
    color: var(--text);
    margin: 0;
  }
  button.stat {
    cursor: pointer;
  }
  button.stat.current {
    border-color: var(--accent);
  }
  .stat b {
    font-size: 1.15rem;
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
    flex-wrap: wrap;
    gap: 8px;
  }
  .crumbs {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .search {
    width: min(220px, 100%);
  }
  .table-wrap:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  .listbar {
    flex-wrap: wrap;
    gap: 8px;
  }
  th.check,
  td.check {
    width: 28px;
    padding-right: 0;
  }
  tr.selected td {
    background: color-mix(in srgb, var(--accent) 14%, transparent);
  }
  .table-wrap {
    max-height: calc(100vh - 360px);
    min-height: 200px;
    overflow: auto;
  }
  .name {
    word-break: break-all;
  }
  .name :global(.icon) {
    display: inline-block;
    vertical-align: -4px;
    color: var(--muted);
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
  .empty-note {
    padding: 12px 4px;
    margin: 0;
  }
  button.link {
    background: none;
    border: none;
    padding: 0;
    color: var(--text);
    text-align: left;
  }
  button.link:hover {
    color: var(--accent);
    background: none;
  }
  label.btn.disabled {
    opacity: 0.45;
    pointer-events: none;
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
    td.when {
      display: none;
    }
  }
</style>
