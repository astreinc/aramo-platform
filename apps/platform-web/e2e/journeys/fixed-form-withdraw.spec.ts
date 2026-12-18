// FIXED-FORM-WITHDRAW-1 (Directive v1.0 LOCKED 04ccfde1) T-7 — on a published fixed-form default,
// Withdraw… (setup panel, not the top bar) opens the shared dialog with a notice period and a
// required reason; the pending withdrawal shows its bar and is cancelled through the shared
// Cancel withdrawal dialog. The template route is stateful so each reload sees the change.

import { expect, test } from '@playwright/test';

import { openFixedFormStudio } from '../fixtures/fixed-form';

const FX = { templateId: 'dt_ffwithdraw', title: 'Withdrawable form', pages: 1 } as const;
const VERSION = `${FX.templateId}_v1`;
const AT = '2026-10-01T00:00:00.000Z';

test('FFW · withdraw with a reason, then cancel the pending withdrawal', async ({ page }) => {
  let effective: string | null = null;
  const withdrawals: unknown[] = [];
  let cancels = 0;
  const template = () => ({
    id: FX.templateId,
    owner_scope: 'PLATFORM',
    document_type_id: `dty_${FX.templateId}`,
    name: FX.title,
    description: null,
    template_kind: 'UPLOADED_PDF',
    status: 'ACTIVE',
    products: ['sign'],
    current_version: { id: VERSION, version_number: 1, status: 'ACTIVE' },
    draft_version_id: null,
    withdraw_notice_at: effective === null ? null : AT,
    withdraw_effective_at: effective,
    created_at: AT,
    updated_at: AT,
    versions: [],
  });
  await openFixedFormStudio(page, FX, {
    overrides: [
      { path: new RegExp(`^/platform/document-templates/${FX.templateId}$`), reply: () => ({ body: template() }) },
      {
        method: 'POST',
        path: new RegExp(`^/platform/document-templates/${FX.templateId}/withdraw$`),
        reply: ({ body }) => {
          withdrawals.push(body);
          effective = new Date(Date.now() + 14 * 86_400_000).toISOString();
          return { body: template() };
        },
      },
      {
        method: 'POST',
        path: new RegExp(`^/platform/document-templates/${FX.templateId}/withdraw/cancel$`),
        reply: () => {
          cancels += 1;
          effective = null;
          return { body: template() };
        },
      },
    ],
  });

  // FFW-1 — Withdraw lives in the setup panel's Withdrawal section, not the top bar.
  const section = page.getByTestId('ffs-withdrawal');
  await expect(section).toContainText('Available to tenants');
  await expect(page.locator('header').getByRole('button', { name: 'Withdraw…' })).toHaveCount(0);
  await section.getByRole('button', { name: 'Withdraw…' }).click();

  const dialog = page.getByRole('dialog');
  const commit = dialog.getByRole('button', { name: 'Withdraw template' });
  await expect(commit).toBeDisabled();
  await dialog.getByLabel(/Notice period/).fill('14');
  await dialog.getByLabel(/Reason/).fill('A new edition replaces it.');
  await commit.click();
  await expect(dialog).toBeHidden();
  expect(withdrawals).toEqual([{ notice_days: 14, reason: 'A new edition replaces it.' }]);

  // FFW-2 — the pending bar and Cancel withdrawal.
  const bar = page.getByTestId('ffs-withdrawal-bar');
  await expect(bar).toContainText('Withdrawal pending.');
  await expect(section).toContainText('Withdrawal pending · takes effect');
  await bar.getByRole('button', { name: 'Cancel withdrawal' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel withdrawal' }).click();
  await expect(bar).toBeHidden();
  expect(cancels).toBe(1);
  await expect(section).toContainText('Available to tenants');
});
