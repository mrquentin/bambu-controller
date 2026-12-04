import { card, expect, test } from './fixtures.ts';

// Unique per run, like the invitation note below: a retry runs against the same server.
const VIEWER = { username: `watcher-${Date.now().toString(36)}`, password: 'Watch-Only-42!' };

test('an invited viewer can watch printers but not control or manage them', async ({ page, browser, printerId }) => {
  // The admin creates an invitation link in Settings → Invitations.
  await page.goto('/#/settings/invitations');
  const invite = card(page, 'Invite someone');
  await invite.getByLabel('Role').selectOption('viewer');
  // Unique per run: a retry finds the previous attempt's invitation still pending.
  const note = `e2e ${Date.now()}`;
  await invite.getByLabel('Note (optional)').fill(note);
  await invite.getByRole('button', { name: 'Create invitation link' }).click();
  const linkInput = invite.getByLabel('Link');
  await expect(linkInput).toHaveValue(/\/#\/link\/[\w-]{43}$/);
  const link = await linkInput.inputValue();
  await expect(card(page, 'Pending links').getByRole('cell').filter({ hasText: note })).toContainText('Invitation · Viewer');

  // Someone else opens it in a fresh browser (not signed in) and creates their account.
  const context = await browser.newContext({ storageState: undefined });
  try {
    const guest = await context.newPage();
    await guest.goto(link);
    await expect(guest.getByText("You've been invited to Bambu Controller as Viewer")).toBeVisible();
    await guest.getByLabel('Username', { exact: true }).fill(VIEWER.username);
    await guest.getByLabel('Password', { exact: true }).fill(VIEWER.password);
    await guest.getByLabel('Confirm password').fill(VIEWER.password);
    await guest.getByRole('button', { name: 'Create account' }).click();

    await expect(guest.getByRole('heading', { name: 'Printers', level: 1 })).toBeVisible();
    await guest.getByRole('button', { name: 'Account' }).click();
    await expect(guest.getByRole('menu').getByText(VIEWER.username, { exact: true })).toBeVisible();
    await expect(guest.getByRole('menu').getByText('Viewer')).toBeVisible();
    await guest.keyboard.press('Escape');
    await expect(guest.getByRole('link', { name: /Add printer/ })).toHaveCount(0);

    // No administration sections in Settings, even when asked for by URL.
    await guest.goto('/#/settings/users');
    const sections = guest.getByRole('navigation', { name: 'Settings sections' });
    await expect(sections.getByRole('link', { name: 'Profile' })).toHaveAttribute('aria-current', 'page');
    for (const name of ['Users', 'Invitations', 'Email', 'Security log']) {
      await expect(sections.getByRole('link', { name, exact: true })).toHaveCount(0);
    }
    await expect(guest.getByText('Administration')).toHaveCount(0);

    // Read-only printer page: controls disabled, no edit link.
    await guest.goto(`/#/printer/${printerId}`);
    await expect(guest.getByText('Your account can watch this printer but not control it.')).toBeVisible();
    await expect(card(guest, 'Print job').getByRole('button', { name: /Pause/ })).toBeDisabled();
    await expect(guest.getByRole('link', { name: 'Edit' })).toHaveCount(0);

    // The link is used up.
    await guest.goto(link);
    await expect(guest.getByText('This link is invalid, expired or already used')).toBeVisible();
  } finally {
    await context.close();
  }

  // Back on the admin side: the link is gone and the new account is listed with its role.
  await page.reload();
  await expect(page.getByText(note)).toHaveCount(0);
  await page.getByRole('navigation', { name: 'Settings sections' }).getByRole('link', { name: 'Users' }).click();
  const users = card(page, /^Users$/);
  await expect(users.getByLabel(`Role of ${VIEWER.username}`)).toHaveValue('viewer');
});
