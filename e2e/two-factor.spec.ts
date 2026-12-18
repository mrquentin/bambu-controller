import { base32Decode, hotp, timeStep } from '../server/totp.ts';
import { card, expect, test } from './fixtures.ts';

// Unique per run: a retry runs against the same server.
const USER = { username: `otp-${Date.now().toString(36)}`, password: 'Two-Factor-42!' };

/** What the authenticator app shows `offset` steps from now. */
const codeFor = (secret: string, offset = 0) => hotp(base32Decode(secret.replace(/\s/g, '')), timeStep(Date.now()) + offset);

test('a user turns on two-factor authentication, then signs in with a code', async ({ page, browser }) => {
  // The admin creates the account (signed in as admin through the saved session).
  const created = await page.request.post('/api/users', {
    headers: { 'x-requested-with': 'e2e' },
    data: { ...USER, role: 'viewer' },
  });
  expect(created.ok()).toBeTruthy();

  const context = await browser.newContext({ storageState: undefined });
  try {
    const user = await context.newPage();
    await user.goto('/');
    await user.getByLabel('Username or email').fill(USER.username);
    await user.getByLabel('Password').fill(USER.password);
    await user.getByRole('button', { name: 'Sign in' }).click();
    await expect(user.getByRole('heading', { name: 'Printers', level: 1 })).toBeVisible();

    // Settings → Two-factor authentication: password, QR code, then a code from the key.
    await user.goto('/#/settings/two-factor');
    const section = card(user, 'Two-factor authentication');
    await section.getByLabel('Current password').fill(USER.password);
    await section.getByRole('button', { name: 'Set up' }).click();
    await expect(section.getByRole('img', { name: 'QR code for your authenticator app' })).toBeVisible();
    await section.getByText('Can’t scan it?').click();
    const secret = (await section.locator('code.secret').innerText()).trim();
    expect(secret.replace(/\s/g, '')).toMatch(/^[A-Z2-7]{32}$/);
    await section.getByLabel('Then enter the code it shows').fill(codeFor(secret));
    await section.getByRole('button', { name: 'Turn on' }).click();

    // Recovery codes are shown once.
    await expect(section.getByText('Your recovery codes')).toBeVisible();
    await expect(section.locator('ol.codes li')).toHaveCount(10);
    const recovery = (await section.locator('ol.codes li').first().innerText()).trim();
    await section.getByRole('button', { name: 'I saved them' }).click();
    await expect(section.getByText('10 recovery codes left.')).toBeVisible();

    // Signing in again now takes the password, then a code (the next step: the current one was used).
    await user.getByRole('button', { name: 'Account' }).click();
    await user.getByRole('menuitem', { name: 'Log out' }).click();
    await user.getByLabel('Username or email').fill(USER.username);
    await user.getByLabel('Password').fill(USER.password);
    await user.getByRole('button', { name: 'Sign in' }).click();
    await expect(user.getByText('Enter the 6-digit code from your authenticator app.')).toBeVisible();
    await user.getByLabel('Code').fill('000000' === codeFor(secret, 1) ? '111111' : '000000');
    await user.getByRole('button', { name: 'Verify' }).click();
    await expect(user.getByText('Invalid code')).toBeVisible();
    await user.getByLabel('Code').fill(codeFor(secret, 1));
    await user.getByRole('button', { name: 'Verify' }).click();
    await expect(user.getByRole('heading', { name: 'Printers', level: 1 })).toBeVisible();

    // A recovery code works too.
    await user.getByRole('button', { name: 'Account' }).click();
    await user.getByRole('menuitem', { name: 'Log out' }).click();
    await user.getByLabel('Username or email').fill(USER.username);
    await user.getByLabel('Password').fill(USER.password);
    await user.getByRole('button', { name: 'Sign in' }).click();
    await user.getByRole('button', { name: 'Use a recovery code' }).click();
    await user.getByLabel('Recovery code').fill(recovery);
    await user.getByRole('button', { name: 'Verify' }).click();
    await expect(user.getByRole('heading', { name: 'Printers', level: 1 })).toBeVisible();
  } finally {
    await context.close();
  }

  // The admin sees it in Users and can reset it.
  await page.goto('/#/settings/users');
  const row = page.getByRole('row').filter({ hasText: USER.username });
  await expect(row.getByText('2FA', { exact: true })).toBeVisible();
  // Less common actions are in the row's "more" menu.
  await row.getByRole('button', { name: `More actions for ${USER.username}` }).click();
  await page.getByRole('menuitem', { name: 'Reset 2FA' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Reset 2FA' }).click();
  await expect(page.getByText(`Two-factor authentication reset for ${USER.username}`)).toBeVisible();
  await expect(row.getByText('2FA', { exact: true })).toHaveCount(0);
});
