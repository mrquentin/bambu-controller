import { t } from './i18n.svelte';

/** "Firefox on Linux"-style name of a browser from its user agent (sessions, push devices). */
export function deviceName(ua: string | null): string {
  if (!ua) return t('settings.unknownDevice');
  const b = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : t('settings.browser');
  const os = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Mac OS/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? t('settings.browserOn', { browser: b, os }) : b;
}
