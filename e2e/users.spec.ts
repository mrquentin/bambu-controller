import { card, expect, test } from './fixtures.ts';

const VIEWER = { username: 'watcher', password: 'Watch-Only-42!' };

test('an invited viewer can watch printers but not control or manage them', async ({ page, browser, printerId }) => {
  // The admin creates an invitation link on the Users page.
  await page.goto('/#/users');
  const invite = card(page, 'Invite someone');
  await invite.getByLabel('Role').selectOption('viewer');
  await invite.getByLabel('Note (optional)').fill('e2e');
  await invite.getByRole('button', { name: 'Create invitation link' }).click();
  const linkInput = invite.getByLabel('Link');
  await expect(linkInput).toHaveValue(/\/#\/link\/[\w-]{43}$/);
  const link = await linkInput.inputValue();
  await expect(invite.getByText('Invitation · Viewer')).toBeVisible();

  // Someone else opens it in a fresh browser (not signed in) and creates their account.
  const context = await browser.newContext({ storageState: undefined });
  try {
    const guest = await context.newPage();
    await guest.goto(link);
    await expect(guest.getByText("You've been invited to Bambu Controller as Viewer")).toBeVisible();
    await guest.getByLabel('Username').fill(VIEWER.username);
    await guest.getByLabel('Password', { exact: true }).fill(VIEWER.password);
    await guest.getByLabel('Confirm password').fill(VIEWER.password);
    await guest.getByRole('button', { name: 'Create account' }).click();

    await expect(guest.getByRole('heading', { name: 'Printers', level: 1 })).toBeVisible();
    await expect(guest.getByText(VIEWER.username, { exact: true })).toBeVisible();
    await expect(guest.getByRole('link', { name: /Add printer/ })).toHaveCount(0);
    await expect(guest.getByRole('link', { name: 'Users' })).toHaveCount(0);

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

  // Back on the admin side: the new account is listed with its role, the link is gone.
  await page.reload();
  const users = card(page, 'Users');
  await expect(users.getByLabel(`Role of ${VIEWER.username}`)).toHaveValue('viewer');
  await expect(page.getByText('Invitation · Viewer')).toHaveCount(0);
});
