import { request as playwrightRequest } from '@playwright/test';
import fs from 'node:fs';
import { ADMIN, FAKE_PRINTER, card, clickAndConfirm, expect, test } from './fixtures.ts';

test('change password shows validation errors and keeps the old password', async ({ page }) => {
  await page.goto('/#/settings/password');
  const form = card(page, 'Change password');
  await expect(form).toBeVisible();
  const current = form.getByLabel('Current password');
  const next = form.getByLabel('New password', { exact: true });
  const confirm = form.getByLabel('Confirm new password');
  const submit = form.getByRole('button', { name: 'Change password' });

  // Mismatch: caught in the browser.
  await current.fill(ADMIN.password);
  await next.fill('Another-Secret-123');
  await confirm.fill('Another-Secret-124');
  await submit.click();
  await expect(page.getByText('New passwords do not match')).toBeVisible();

  // Too weak: rejected by the server's password policy.
  await next.fill('aaaaaaaaaaaa');
  await confirm.fill('aaaaaaaaaaaa');
  await submit.click();
  await expect(page.getByText(/Use at least 3 of: lowercase, uppercase, digits, symbols/)).toBeVisible();

  // Wrong current password.
  await current.fill('Not-The-Password-1');
  await next.fill('Another-Secret-123');
  await confirm.fill('Another-Secret-123');
  await submit.click();
  await expect(page.getByText('Current password is incorrect')).toBeVisible();

  // Nothing changed: the session is still valid.
  await page.reload();
  await expect(page.getByRole('button', { name: 'Account' })).toBeVisible();
});

test('the account menu leads to settings, whose side menu switches sections', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Account' }).click();
  const menu = page.getByRole('menu');
  await expect(menu.getByText('Administrator')).toBeVisible();
  await menu.getByRole('menuitem', { name: 'Settings' }).click();
  await expect(menu).toBeHidden();
  await expect(page.getByRole('heading', { name: 'Settings', level: 1 })).toBeVisible();

  const sections = page.getByRole('navigation', { name: 'Settings sections' });
  await expect(sections.getByRole('link', { name: 'Profile' })).toHaveAttribute('aria-current', 'page');
  await expect(card(page, 'Profile').getByText('Administrator')).toBeVisible();

  await sections.getByRole('link', { name: 'Password' }).click();
  await expect(card(page, 'Change password')).toBeVisible();

  await sections.getByRole('link', { name: 'Security log' }).click();
  await expect(page).toHaveURL(/#\/settings\/security$/);
  await expect(card(page, 'Security log')).toBeVisible();
  await expect(card(page, 'Change password')).toHaveCount(0);

  // Without SMTP, the Email section explains how to set it up, under "Setup help".
  await sections.getByRole('link', { name: 'Email' }).click();
  await expect(card(page, 'Email').getByText('Not set up')).toBeVisible();
  await expect(page.getByText('SMTP_HOST')).toBeHidden();
  await card(page, 'Email').getByText('Setup help').click();
  await expect(page.getByText('SMTP_HOST')).toBeVisible();

  // Escape closes the menu.
  await page.getByRole('button', { name: 'Account' }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toBeHidden();
});

test('an admin downloads an encrypted backup', async ({ page, printerId }) => {
  expect(printerId).toBeGreaterThan(0); // a printer, so the backup holds an access code
  await page.goto('/#/settings/backup');
  const form = card(page, 'Download a backup');
  await form.getByLabel('Backup passphrase').fill('e2e backup passphrase');
  await form.getByLabel('Confirm passphrase').fill('something else entirely');
  await form.getByRole('button', { name: 'Download backup' }).click();
  await expect(page.getByText('Passphrases do not match')).toBeVisible();

  await form.getByLabel('Confirm passphrase').fill('e2e backup passphrase');
  const [download] = await Promise.all([page.waitForEvent('download'), form.getByRole('button', { name: 'Download backup' }).click()]);
  expect(download.suggestedFilename()).toMatch(/^bambu-controller-backup-\d{4}-\d{2}-\d{2}\.json$/);
  const text = fs.readFileSync(await download.path(), 'utf8');
  expect(JSON.parse(text).format).toBe('bambu-controller-backup');
  expect(text).not.toContain(FAKE_PRINTER.accessCode);

  // Restoring (which signs everyone out) needs a file first, then a confirmation.
  await expect(card(page, 'Restore a backup').getByRole('button', { name: 'Restore' })).toBeDisabled();
});

test('forgot password without SMTP points to an administrator', async ({ browser }) => {
  const context = await browser.newContext({ storageState: undefined });
  try {
    const page = await context.newPage();
    await page.goto('/');
    await expect(page.getByLabel('Username or email')).toBeVisible();
    await page.getByRole('button', { name: 'Forgot password?' }).click();
    await expect(page.getByText('Ask an administrator for a password reset link')).toBeVisible();
    await page.getByRole('button', { name: 'Back to sign in' }).click();
    await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
  } finally {
    await context.close();
  }
});

test('an API token is created once, works as a bearer token on /api/v1 and can be revoked', async ({ page, baseURL }) => {
  await page.goto('/#/settings/tokens');
  const tokens = card(page, 'API tokens');
  // Unique per run: a retry runs against the same server.
  const name = `e2e ${Date.now()}`;
  await tokens.getByLabel('Name').fill(name);
  await tokens.getByLabel('Role').selectOption('viewer');
  await tokens.getByRole('button', { name: 'Create token' }).click();
  const input = tokens.getByLabel('Token', { exact: true });
  await expect(input).toHaveValue(/^bc_[\w-]{43}$/);
  const token = await input.inputValue();
  const row = tokens.getByRole('row').filter({ hasText: name });
  await expect(row).toContainText('Viewer');
  await expect(row).toContainText(token.slice(0, 7));

  // A script: no cookie, no CSRF header, just the token.
  const script = await playwrightRequest.newContext({ baseURL, extraHTTPHeaders: { Authorization: `Bearer ${token}` } });
  try {
    const state = await script.get('/api/v1/auth/state');
    expect(state.ok()).toBe(true);
    expect((await state.json()).user).toMatchObject({ username: ADMIN.username, role: 'viewer' });
    expect((await script.get('/api/v1/printers')).ok()).toBe(true);
    expect((await script.get('/api/v1/tokens')).status()).toBe(403);

    await page.reload();
    await expect(row).not.toContainText('never used');
    await clickAndConfirm(page, row.getByRole('button', { name: 'Revoke' }));
    await expect(row).toHaveCount(0);
    expect((await script.get('/api/v1/printers')).status()).toBe(401);
  } finally {
    await script.dispose();
  }
});
