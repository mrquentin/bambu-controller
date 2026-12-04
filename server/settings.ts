import { TWO_FACTOR_POLICIES, type CostSettings, type LoginPolicy, type TwoFactorPolicy } from '../shared/api.ts';
import { validCostSettings } from '../shared/forms.ts';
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
  costs: {
    fallback: { currency: 'EUR', filamentPerKg: null, energyPerKwh: null } as CostSettings,
    valid: validCostSettings,
  },
};
export type SettingKey = keyof typeof SETTINGS;
export const SETTING_KEYS = Object.keys(SETTINGS) as SettingKey[];

export async function getSetting<K extends SettingKey>(key: K): Promise<(typeof SETTINGS)[K]['fallback']> {
  const row = await db.get<{ value: string }>('SELECT value FROM app_settings WHERE key = ?', key);
  if (!row) return SETTINGS[key].fallback;
  try {
    const value = JSON.parse(row.value);
    return SETTINGS[key].valid(value) ? value : SETTINGS[key].fallback;
  } catch {
    return SETTINGS[key].fallback;
  }
}

export async function setSetting<K extends SettingKey>(key: K, value: (typeof SETTINGS)[K]['fallback']) {
  if (!SETTINGS[key].valid(value)) throw new Error(`Invalid value for setting ${key}`);
  await db.run(
    'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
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

export const loginPolicy = async (): Promise<LoginPolicy> => ({ requireTwoFactor: await getSetting('require_2fa') });
