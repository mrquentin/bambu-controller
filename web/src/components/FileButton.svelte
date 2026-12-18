<!--
  Styled replacement for <input type="file">: a button that opens the picker,
  followed by the chosen file name(s). Works inside a <label class="field">
  (clicking the label text opens the picker too).

    <label class="field">
      {t('backup.file')}
      <FileButton accept=".json,.gz" bind:files onchange={(f) => (file = f[0] ?? null)} required />
    </label>

  Set `files` back to null (it is bindable) to clear the selection.
-->
<script lang="ts">
  import { t } from '../lib/i18n.svelte';
  import Icon, { type IconName } from './Icon.svelte';

  type Props = {
    accept?: string;
    multiple?: boolean;
    disabled?: boolean;
    required?: boolean;
    name?: string;
    /** Button text; defaults to "Choose a file" / "Choose files". */
    label?: string;
    icon?: IconName;
    variant?: 'default' | 'primary';
    /** The chosen files, or null. Bindable. */
    files?: File[] | null;
    onchange?: (files: File[]) => void;
  };

  let {
    accept,
    multiple = false,
    disabled = false,
    required = false,
    name,
    label,
    icon = 'upload',
    variant = 'default',
    files = $bindable(null),
    onchange,
  }: Props = $props();

  let input = $state<HTMLInputElement>();

  // Clearing `files` from outside also clears the native input.
  $effect(() => {
    if (!files?.length && input?.files?.length) input.value = '';
  });

  function changed() {
    const list = [...(input?.files ?? [])];
    files = list.length ? list : null;
    onchange?.(list);
  }

  const chosen = $derived(
    !files?.length ? null : files.length === 1 ? files[0].name : t('fileButton.count', { count: files.length }),
  );
</script>

<span class="file-button">
  <button type="button" class:primary={variant === 'primary'} {disabled} onclick={() => input?.click()}>
    <Icon name={icon} size={16} />
    {label ?? t(multiple ? 'fileButton.chooseMany' : 'fileButton.choose')}
  </button>
  <span class="name" class:muted={!chosen} title={files?.map((f) => f.name).join('\n')} aria-live="polite">
    {chosen ?? t('fileButton.none')}
  </span>
  <input
    bind:this={input}
    class="visually-hidden"
    type="file"
    tabindex="-1"
    aria-hidden="true"
    {accept}
    {multiple}
    {disabled}
    {required}
    {name}
    onchange={changed}
  />
</span>

<style>
  .file-button {
    position: relative;
    display: inline-flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px 10px;
    min-width: 0;
    max-width: 100%;
    color: var(--text);
    font-size: 0.95rem;
  }
  .name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 0.9rem;
  }
</style>
