<!--
  Upload action: a real button (focusable, same size as the buttons next to
  it) that opens the file picker and hands over the chosen files. The hidden
  input is labelled with the button text, so tests can `getByLabel('Upload')`.

    <UploadButton accept=".3mf,.gcode" multiple busy={uploading} onfiles={upload} />
-->
<script lang="ts">
  import { t } from '../lib/i18n.svelte';
  import Icon from './Icon.svelte';

  type Props = {
    accept?: string;
    multiple?: boolean;
    disabled?: boolean;
    /** An upload is running: shows "Uploading…" and disables the button. */
    busy?: boolean;
    variant?: 'default' | 'primary';
    size?: 'small' | 'normal';
    label?: string;
    onfiles: (files: File[]) => void;
  };

  let { accept, multiple = false, disabled = false, busy = false, variant = 'default', size = 'normal', label, onfiles }: Props = $props();

  let input = $state<HTMLInputElement>();
  const text = $derived(label ?? t('files.upload'));

  function changed() {
    const list = [...(input?.files ?? [])];
    if (input) input.value = '';
    if (list.length) onfiles(list);
  }
</script>

<button type="button" class:primary={variant === 'primary'} class:small={size === 'small'} disabled={disabled || busy} onclick={() => input?.click()}>
  <Icon name="upload" size={size === 'small' ? 16 : 18} />
  {busy ? t('files.uploading') : text}
</button>
<input bind:this={input} class="visually-hidden" type="file" tabindex="-1" aria-label={text} {accept} {multiple} disabled={disabled || busy} onchange={changed} />
