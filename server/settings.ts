import { TWO_FACTOR_POLICIES, type LoginPolicy, type TwoFactorPolicy } from '../shared/api.ts';
import { db } from './db.ts';

/**
 * Server-wide settings changed in the app by an admin (unlike the environment
 * settings in config.ts), stored as JSON in app_settings. Unknown or damaged
 * values read as the default.
 */

/** Setting keys and how to check a stored value. */
const SETTINGS = {
  require_2fa: {
    fallback: 'none' as TwoFactorPolicy,
    valid: (v: unknown): v is TwoFactorPolicy => TWO_FACTOR_POLICIES.includes(v as TwoFactorPolicy),
  },
};
export type SettingKey = keyof typeof SETTINGS;
export const SETTING_KEYS = Object.keys(SETTINGS) as SettingKey[];

export function getSetting<K extends SettingKey>(key: K): (typeof SETTINGS)[K]['fallback'] {
  const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as { value: string } | undefined;
  if (!row) return SETTINGS[key].fallback;
  try {
    const value = JSON.parse(row.value);
    return SETTINGS[key].valid(value) ? value : SETTINGS[key].fallback;
  } catch {
    return SETTINGS[key].fallback;
  }
}

export function setSetting<K extends SettingKey>(key: K, value: (typeof SETTINGS)[K]['fallback']) {
  if (!SETTINGS[key].valid(value)) throw new Error(`Invalid value for setting ${key}`);
  db.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
    key,
    JSON.stringify(value),
  );
}

/** A stored value is valid for its key (backup restore). */
export function validSetting(key: string, json: string): boolean {
  if (!(SETTING_KEYS as string[]).includes(key)) return false;
  try {
    return SETTINGS[key as SettingKey].valid(JSON.parse(json));
  } catch {
    return false;
  }
}

export const loginPolicy = (): LoginPolicy => ({ requireTwoFactor: getSetting('require_2fa') });
