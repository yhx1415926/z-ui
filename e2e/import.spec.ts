import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { ADMIN, ADMIN_TOTP_SECRET, BASE_URL, totp } from './fixtures.ts';

/**
 * Screenshot import: API token on the Security page → upload on the 导入 page → a runner (played
 * here by the test, with the token, instead of Codex) returns draft rows → review, bulk edit,
 * rework, book. Uses its own institution so it can run after the other specs.
 */
test.describe.configure({ mode: 'serial' });

const SHOTS = resolve(import.meta.dirname, '../test-results/screens');
const shot = (page: Page, name: string) => page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
const btn = (text: string) => new RegExp(`^([a-z-]+ )?${text.split('').join('\\s*')}`);
const modal = (p: Page) => p.locator('.ant-modal:visible').last();

let context: BrowserContext;
let page: Page;
let token = '';
const ids = { credit: '', savings: '', card: '' };

async function api<T = any>(method: string, path: string, data?: unknown): Promise<T> {
  const r = await page.request.fetch(`/api${path}`, { method, data, headers: { 'x-zui-csrf': '1', origin: BASE_URL } });
  expect(r.ok(), `${method} ${path}: ${await r.text()}`).toBe(true);
  return (await r.json()) as T;
}

/** What scripts/codex-import.mjs does: bearer token only, no cookie. */
async function agent<T = any>(method: string, path: string, data?: unknown): Promise<{ status: number; json: T }> {
  const r = await context.request.fetch(`${BASE_URL}/api/agent${path}`, { method, data, headers: { authorization: `Bearer ${token}`, cookie: '' } });
  const text = await r.text();
  return { status: r.status(), json: (text ? JSON.parse(text) : null) as T };
}

async function pick(root: Locator, label: string, option: string) {
  const input = root.getByLabel(label, { exact: true });
  await input.click();
  await input.pressSequentially(option.slice(0, 2));
  await page.locator('.ant-select-dropdown:visible .ant-select-item-option').filter({ hasText: option }).first().click();
}

const row = (over: Record<string, unknown>) => ({
  ref: null,
  image: 0,
  type: 'expense',
  date: '2026-10-12',
  amount: null,
  currency: null,
  originalAmount: null,
  originalCurrency: null,
  accountId: null,
  cardId: null,
  toAccountId: null,
  toAmount: null,
  categoryId: null,
  tagIds: [],
  counterparty: null,
  note: null,
  externalId: null,
  accountHint: null,
  confidence: 'high',
  issues: [],
  ...over,
});

test.beforeAll(async ({ browser }) => {
  context = await browser.newContext();
  page = await context.newPage();
  // Another spec may have just used this TOTP step: then wait for the next one.
  for (let attempt = 0; attempt < 3; attempt++) {
    await page.goto('/login');
    await page.getByPlaceholder('用户名').fill(ADMIN.username);
    await page.getByPlaceholder('密码').fill(ADMIN.password);
    await page.locator('.ant-otp input').first().click();
    await page.keyboard.type(totp(ADMIN_TOTP_SECRET, Date.now() + 30_000));
    await page.getByRole('button', { name: /^登\s*录$/ }).click();
    const ok = await page
      .getByRole('heading', { name: `欢迎，${ADMIN.displayName}` })
      .waitFor({ timeout: 5_000 })
      .then(() => true)
      .catch(() => false);
    if (ok) return;
    await page.waitForTimeout(30_000 - (Date.now() % 30_000) + 500);
  }
  throw new Error('login failed');
});

test.afterAll(async () => {
  await context.close();
});

test('an API token is created on the Security page and shown once', async () => {
  test.setTimeout(150_000);
  const inst = await api('POST', '/institutions', { name: '导入银行', country: 'CN', type: 'bank' });
  ids.credit = (await api('POST', '/accounts', { institutionId: inst.id, name: '导入信用卡', type: 'credit', currencies: [{ currency: 'CNY' }], openingDate: '2026-01-01' })).id;
  ids.savings = (await api('POST', '/accounts', { institutionId: inst.id, name: '导入储蓄', type: 'savings', currencies: [{ currency: 'CNY', openingBalance: 100000 }], openingDate: '2026-01-01' })).id;
  ids.card = (await api('POST', '/cards', { accountId: ids.credit, last4: '4243', funding: 'credit', nickname: '导入卡' })).id;
  await api('PUT', '/fx/CNY', { perUsd: 7 });

  await page.goto('/security');
  await page.getByRole('button', { name: btn('创建令牌') }).click();
  await modal(page).getByRole('button', { name: /确\s*定|OK/ }).click();
  await expect(modal(page)).toContainText('只显示这一次');
  token = (await modal(page).locator('code').first().innerText()).trim();
  expect(token).toMatch(/^zui_/);
  await shot(page, '50-token-created');
  await modal(page).getByRole('button', { name: btn('完成') }).click();
  await expect(page.locator('.row-title code').filter({ hasText: token.slice(0, 10) })).toBeVisible();
  // Once closed, the token is gone from the page.
  await expect(page.getByText(token)).toHaveCount(0);
  // The token is not a login.
  expect((await context.request.fetch(`${BASE_URL}/api/accounts`, { headers: { authorization: `Bearer ${token}`, cookie: '' } })).status()).toBe(401);
});

test('upload → draft from the runner → review, bulk edit, rework, book', async () => {
  await page.goto('/import');
  await expect(page.locator('.imp-runner')).toContainText('npm run codex-import');
  await page.locator('.ant-upload input[type=file]').setInputFiles(resolve(import.meta.dirname, 'assets/receipt.png'));
  await expect(page.locator('.imp-thumb')).toHaveCount(1);
  await page.getByPlaceholder(/名称（选填/).fill('E2E 账单');
  await page.getByPlaceholder(/给 Codex 的说明/).fill('都是导入银行的');
  await page.getByRole('button', { name: btn('交给 Codex 识别') }).click();
  await expect(page.getByText('等待 Codex 领取…')).toBeVisible();

  // The runner claims the job and answers.
  const claim = await agent('POST', '/claim');
  expect(claim.status).toBe(200);
  const job = claim.json;
  expect(job.instructions).toBe('都是导入银行的');
  expect(job.context.accounts.some((a: { cards: { last4: string }[] }) => a.cards.some((c) => c.last4 === '4243'))).toBe(true);
  const img = await context.request.fetch(`${BASE_URL}/api/agent/jobs/${job.id}/images/${job.images[0].id}`, { headers: { authorization: `Bearer ${token}`, cookie: '' } });
  expect(img.headers()['content-type']).toBe('image/jpeg');
  const result = await agent('POST', `/jobs/${job.id}/result`, {
    attempt: job.attempt,
    notes: '读到 3 笔，美团那笔看不出账户。',
    rows: [
      row({ amount: '38.00', currency: 'CNY', cardId: ids.card, counterparty: '星巴克咖啡' }),
      row({ date: '2026-10-11', amount: '56.50', currency: 'CNY', accountHint: 'Checking 余额', counterparty: '美团外卖', confidence: 'low', issues: ['看不出付款账户'] }),
      row({ date: '2026-10-09', amount: '15.49', currency: 'USD', accountId: ids.credit, cardId: ids.card, counterparty: 'Netflix.com' }),
    ],
  });
  expect(result.status).toBe(200);

  // The page picks the draft up by itself.
  await expect(page.getByText('读到 3 笔，美团那笔看不出账户。')).toBeVisible({ timeout: 15_000 });
  const rows = page.locator('.imp-row');
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(1)).toContainText('Checking 余额');
  await expect(rows.nth(0)).toContainText('原币');
  await shot(page, '51-import-review');

  // Booking with an incomplete row: nothing is written, the row is marked.
  await page.getByRole('button', { name: btn('入账 3 行') }).click();
  await expect(page.getByText(/1 行不能入账/)).toBeVisible();
  await expect(rows.nth(1)).toHaveClass(/imp-row-error/);

  // Rework one row, then take it back (the runner isn't going to answer this time).
  await rows.nth(2).locator('.ant-checkbox-input').first().check();
  await page.getByRole('button', { name: btn('让 Codex 返工') }).click();
  await modal(page).getByRole('textbox').fill('金额应该是 39.00');
  await modal(page).getByRole('button', { name: btn('发送') }).click();
  await expect(page.getByText('等待 Codex 领取…')).toBeVisible();
  const again = await agent('POST', '/claim');
  expect(again.json).toMatchObject({ attempt: 2, feedback: '金额应该是 39.00' });
  expect(again.json.reworkRowIds).toHaveLength(1);
  await agent('POST', `/jobs/${job.id}/result`, {
    attempt: 2,
    rows: [row({ ref: again.json.reworkRowIds[0], amount: '39.00', currency: 'CNY', cardId: ids.card, counterparty: '星巴克咖啡' })],
  });
  await expect(rows.nth(2).locator('input[value="39.00"]')).toBeVisible({ timeout: 15_000 });

  // Bulk edit: the unreadable row gets the savings account.
  await rows.nth(1).locator('.ant-checkbox-input').first().check();
  await page.getByRole('button', { name: btn('批量修改（1）') }).click();
  await pick(modal(page), '账户', '导入储蓄');
  await modal(page).getByRole('button', { name: btn('应用') }).click();
  await expect(page.locator('.ant-card-head').getByText('未保存')).toBeVisible();
  await rows.nth(1).locator('.ant-checkbox-input').first().uncheck();
  await shot(page, '52-import-edited');

  await page.getByRole('button', { name: btn('入账 3 行') }).click();
  await expect(page.getByText('已入账 3 笔')).toBeVisible();
  await expect(page.locator('.ant-card-head').getByText('已入账')).toBeVisible();

  await page.goto('/transactions');
  await expect(page.locator('.ant-table-row').filter({ hasText: '星巴克咖啡' }).first()).toContainText('39.00');
  await expect(page.locator('.ant-table-row').filter({ hasText: 'Netflix.com' }).first()).toContainText('$15.49');
});

test('import and statements live under the 流水 and 账单 entries', async () => {
  await page.goto('/transactions');
  await expect(page.locator('.ant-menu-item-selected')).toContainText('流水');
  await expect(page.getByRole('menuitem', { name: /导入|信用卡还款/ })).toHaveCount(0);
  await page.getByRole('tab', { name: '导入' }).click();
  await expect(page).toHaveURL(/\/import$/);
  await expect(page.locator('.ant-menu-item-selected')).toContainText('流水');
  await expect(page.getByRole('tab', { name: '导入', selected: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /新建导入/ })).toBeVisible();
  await shot(page, '53-section-tabs-import');
  await page.goto('/statements');
  await expect(page.getByRole('tab', { name: '信用卡还款', selected: true })).toBeVisible();
  await expect(page.locator('.ant-menu-item-selected')).toContainText('账单');
  await page.getByRole('tab', { name: '账单' }).click();
  await expect(page).toHaveURL(/\/bills$/);
  await expect(page.getByRole('tab', { name: '账单', selected: true })).toBeVisible();
  await shot(page, '54-section-tabs-bills');
});

test('a credit card repayment row, reviewed in a narrow window, pays the statement', async () => {
  const today = new Date().toISOString().slice(0, 10);
  await api('POST', '/statements', { cardId: ids.card, statementDate: '2026-10-01', dueDate: '2026-10-25', statementAmount: 12000 });
  const b = await api('POST', '/imports', { title: '还款截图' });
  await api('POST', `/imports/${b.id}/images`, { mime: 'image/png', data: readFileSync(resolve(import.meta.dirname, 'assets/receipt.png')).toString('base64') });
  await api('POST', `/imports/${b.id}/submit`, {});
  const job = (await agent('POST', '/claim')).json;
  expect(job.id).toBe(b.id);
  await agent('POST', `/jobs/${b.id}/result`, {
    attempt: job.attempt,
    notes: '读到一笔信用卡还款。',
    rows: [row({ type: 'transfer', date: null, amount: '120.00', currency: 'CNY', toAccountId: ids.credit, counterparty: '招商银行信用卡', confidence: 'medium' })],
  });

  await page.setViewportSize({ width: 720, height: 900 });
  await page.goto('/import');
  await page.locator('.imp-batch').filter({ hasText: '还款截图' }).click();
  const card = page.locator('.imp-row').first();
  await expect(card).toBeVisible();
  // Nothing is cut off: no sideways scrolling, every field is in view.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await card.getByText('还款', { exact: true }).click();
  await expect(card.getByText('信用卡', { exact: true })).toBeVisible();
  await expect(card.getByText('账单', { exact: true })).toBeVisible();
  await expect(card).toContainText('缺 日期、账户');
  await card.locator('.ant-picker input').fill(today);
  await card.locator('.ant-picker input').press('Enter');
  await card.locator('.imp-field').filter({ hasText: '付款账户' }).locator('.ant-select').click();
  await page.keyboard.type('导入储蓄');
  await page.locator('.ant-select-dropdown:visible .ant-select-item-option').filter({ hasText: '导入储蓄' }).first().click();
  await expect(card).not.toContainText('缺');
  await expect(card.locator('.imp-field').filter({ hasText: '账单' })).toContainText('自动匹配：2026-10-01');
  await shot(page, '55-import-repay-narrow');
  await page.getByRole('button', { name: btn('入账 1 行') }).click();
  await expect(page.getByText('已入账 1 笔')).toBeVisible();
  const st = (await api<{ statementDate: string; status: string }[]>('GET', '/statements')).find((x) => x.statementDate === '2026-10-01');
  expect(st?.status).toBe('paid');

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/import');
  await page.locator('.imp-batch').filter({ hasText: 'E2E 账单' }).click();
  await expect(page.locator('.imp-row')).toHaveCount(3);
  await shot(page, '56-import-wide');
});

test('undo booking brings the rows back as drafts', async () => {
  await page.goto('/import');
  await page.locator('.imp-batch').filter({ hasText: 'E2E 账单' }).click();
  const rows = page.locator('.imp-row');
  await expect(rows).toHaveCount(3);
  // The screenshots are gone (fully booked), so no rework.
  await expect(page.getByRole('button', { name: btn('让 Codex 返工') })).toBeDisabled();
  await page.getByRole('button', { name: btn('撤销入账') }).click();
  await page.locator('.ant-popconfirm:visible').getByRole('button', { name: /确\s*定|OK/ }).click();
  await expect(page.getByText('已撤销 3 笔入账')).toBeVisible();
  await expect(page.locator('.ant-card-head').getByText('待核对')).toBeVisible();
  await expect(rows.filter({ hasText: '已入账' })).toHaveCount(0);
  await page.goto('/transactions');
  await expect(page.locator('.ant-table-row').filter({ hasText: '星巴克咖啡' })).toHaveCount(0);
});

test('余额计算 shows each row\'s account balance', async () => {
  await page.goto(`/transactions?accountId=${ids.savings}`);
  await expect(page.getByRole('columnheader', { name: '余额', exact: true })).toHaveCount(0);
  await page.locator('label').filter({ hasText: '余额计算' }).locator('.ant-switch').click();
  await expect(page.getByRole('columnheader', { name: '余额', exact: true })).toBeVisible();
  const accs = await api<{ id: string; currencies: { balance: number }[] }[]>('GET', '/accounts');
  const balance = accs.find((a) => a.id === ids.savings)!.currencies[0]!.balance;
  const first = page.locator('.ant-table-row').first();
  const cells = first.locator('td');
  const text = await cells.nth((await cells.count()) - 1).innerText();
  expect(Number(text.replace(/[^\d.-]/g, ''))).toBe(balance / 100);
  await shot(page, '57-running-balance');
  // Remembered after a reload.
  await page.reload();
  await expect(page.getByRole('columnheader', { name: '余额', exact: true })).toBeVisible();
});
