import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import dayjs from 'dayjs';
import { ADMIN, ADMIN_TOTP_SECRET, BASE_URL, totp } from './fixtures.ts';

/**
 * README screenshots: seeds a made-up ledger on the throwaway e2e database and captures pages
 * at 2× into docs/screenshots/. Skipped in normal runs:
 *
 *   SHOTS=1 npx playwright test e2e/readme-shots.spec.ts
 */
test.skip(!process.env.SHOTS, 'set SHOTS=1 to refresh the README screenshots');
test.describe.configure({ mode: 'serial' });
test.use({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });

const OUT = resolve(import.meta.dirname, '../docs/screenshots');
let page: Page;

async function api<T = any>(method: string, path: string, data?: unknown): Promise<T> {
  const r = await page.request.fetch(`/api${path}`, { method, data, headers: { 'x-zui-csrf': '1', origin: BASE_URL } });
  expect(r.ok(), `${method} ${path}: ${await r.text()}`).toBe(true);
  return (await r.json()) as T;
}

const day = (monthsAgo: number, d: number) => dayjs().subtract(monthsAgo, 'month').date(d).format('YYYY-MM-DD');
const past = (s: string) => (s > dayjs().format('YYYY-MM-DD') ? dayjs(s).subtract(1, 'month').format('YYYY-MM-DD') : s);

test('README screenshots', async ({ browser }) => {
  test.setTimeout(180_000);
  mkdirSync(OUT, { recursive: true });
  const context = await browser.newContext();
  page = await context.newPage();

  for (let attempt = 0; ; attempt++) {
    await page.goto('/login');
    await page.getByPlaceholder('用户名').fill(ADMIN.username);
    await page.getByPlaceholder('密码').fill(ADMIN.password);
    await page.locator('.ant-otp input').first().click();
    await page.keyboard.type(totp(ADMIN_TOTP_SECRET, Date.now() + 30_000));
    await page.getByRole('button', { name: /^登\s*录$/ }).click();
    const ok = await page
      .getByRole('heading', { name: /欢迎/ })
      .waitFor({ timeout: 5_000 })
      .then(() => true)
      .catch(() => false);
    if (ok) break;
    if (attempt === 2) throw new Error('login failed');
    await page.waitForTimeout(30_000 - (Date.now() % 30_000) + 500);
  }

  // ---------------------------------------------------------------- demo data (all made up)
  for (const [c, perUsd] of [['CNY', 7.12], ['HKD', 7.79], ['EUR', 0.92], ['GBP', 0.79], ['JPY', 151.3]] as const) {
    await api('PUT', `/fx/${c}`, { perUsd });
  }
  const cats = await api<{ id: string; name: string; kind: string }[]>('GET', '/categories');
  const cat = (name: string, kind = 'expense') => (cats.find((c) => c.kind === kind && c.name.includes(name)) ?? cats.find((c) => c.kind === kind))!.id;

  const inst = async (name: string, country: string, type: string) => (await api('POST', '/institutions', { name, country, type })).id as string;
  const acct = async (institutionId: string, name: string, type: string, currencies: [string, number][], extra: Record<string, unknown> = {}) =>
    (
      await api('POST', '/accounts', {
        institutionId,
        name,
        type,
        currencies: currencies.map(([currency, openingBalance]) => ({ currency, openingBalance })),
        openingDate: '2026-01-01',
        ...extra,
      })
    ).id as string;

  const chase = await inst('Chase', 'US', 'bank');
  const schwab = await inst('Charles Schwab', 'US', 'broker');
  const cmb = await inst('招商银行', 'CN', 'bank');
  const alipay = await inst('支付宝', 'CN', 'ewallet');
  const hsbc = await inst('HSBC HK', 'HK', 'bank');
  const wise = await inst('Wise', 'ZZ', 'bank');

  const checking = await acct(chase, 'Total Checking', 'checking', [['USD', 1240000]], { theme: 'ocean' });
  const sapphire = await acct(chase, 'Sapphire Preferred', 'credit', [['USD', 0]], { creditLimit: 2000000, theme: 'midnight' });
  const brokerage = await acct(schwab, 'Brokerage', 'investment', [['USD', 0]]);
  const yikatong = await acct(cmb, '一卡通', 'checking', [['CNY', 8600000]], { theme: 'sunset' });
  const cmbCredit = await acct(cmb, '信用卡', 'credit', [['CNY', 0]], { creditLimit: 5000000, theme: 'violet' });
  const alipayBal = await acct(alipay, '余额', 'ewallet', [['CNY', 320000]]);
  const hsbcOne = await acct(hsbc, 'One', 'savings', [['HKD', 3200000]]);
  await acct(wise, 'Multi-currency', 'checking', [['USD', 180000], ['EUR', 95000]], { theme: 'emerald' });

  const sapphireCard = (await api('POST', '/cards', { accountId: sapphire, last4: '4417', funding: 'credit', brand: 'visa', nickname: 'Sapphire', theme: 'midnight', statementDay: 12, dueDay: 8 })).id;
  await api('POST', '/cards', { accountId: checking, last4: '5521', funding: 'debit', brand: 'visa', nickname: 'Chase Debit', theme: 'ocean' });
  const cmbCard = (await api('POST', '/cards', { accountId: cmbCredit, last4: '8866', funding: 'credit', brand: 'unionpay', nickname: '招行经典白', theme: 'violet' })).id;

  const tx = (body: Record<string, unknown>) => api('POST', '/transactions', body);
  for (let m = 5; m >= 0; m--) {
    const d = (n: number) => past(day(m, n));
    await tx({ type: 'income', accountId: checking, amount: 860000, occurredAt: d(1), categoryId: cat('工资', 'income'), counterparty: 'Acme Inc.' });
    await tx({ type: 'expense', accountId: checking, amount: 285000, occurredAt: d(2), categoryId: cat('房租'), counterparty: 'Avalon Apartments' });
    await tx({ type: 'expense', accountId: sapphire, cardId: sapphireCard, amount: 18000 + m * 2300, occurredAt: d(6), categoryId: cat('超市'), counterparty: 'Whole Foods' });
    await tx({ type: 'expense', accountId: sapphire, cardId: sapphireCard, amount: 6400 + m * 900, occurredAt: d(9), categoryId: cat('餐饮'), counterparty: 'Sweetgreen' });
    await tx({ type: 'expense', accountId: sapphire, cardId: sapphireCard, amount: 4200 + m * 500, occurredAt: d(14), categoryId: cat('交通'), counterparty: 'Uber' });
    await tx({ type: 'expense', accountId: checking, amount: 12000 + m * 800, occurredAt: d(18), categoryId: cat('水电'), counterparty: 'Con Edison' });
    await tx({ type: 'expense', accountId: alipayBal, amount: 9800 + m * 1500, occurredAt: d(11), categoryId: cat('外卖'), counterparty: '美团外卖' });
    await tx({ type: 'expense', accountId: cmbCredit, cardId: cmbCard, amount: 45900 + m * 3000, occurredAt: d(16), categoryId: cat('网购'), counterparty: '京东' });
    if (m % 2 === 0) await tx({ type: 'transfer', fromAccountId: checking, toAccountId: hsbcOne, amount: 100000, occurredAt: d(20), fee: 1500 });
    if (m % 3 === 1) await tx({ type: 'expense', accountId: sapphire, cardId: sapphireCard, amount: 62000, occurredAt: d(22), categoryId: cat('机票'), counterparty: 'United Airlines' });
  }
  await tx({ type: 'expense', accountId: alipayBal, originalCurrency: 'USD', originalAmount: 2000, amount: 14400, occurredAt: past(day(0, 2)), categoryId: cat('AI'), counterparty: 'Claude Pro' });
  await tx({ type: 'transfer', fromAccountId: yikatong, toAccountId: alipayBal, amount: 200000, occurredAt: past(day(0, 1)) });

  const bill = (b: Record<string, unknown>) => api('POST', '/bills', { kind: 'subscription', freq: 'monthly', pastPolicy: 'record', ...b });
  const soon = (n: number) => dayjs().add(n, 'day').subtract(3, 'month').format('YYYY-MM-DD');
  await bill({ name: 'Netflix', amount: 1549, currency: 'USD', accountId: sapphire, cardId: sapphireCard, categoryId: cat('流媒体'), startDate: soon(2) });
  await bill({ name: 'ChatGPT Plus', amount: 2000, currency: 'USD', accountId: sapphire, cardId: sapphireCard, categoryId: cat('AI'), startDate: soon(5) });
  await bill({ name: 'iCloud+ 200GB', amount: 2100, currency: 'CNY', accountId: alipayBal, categoryId: cat('软件'), startDate: soon(9) });
  await bill({ name: 'Cloudflare 域名续费', kind: 'once', freq: null, amount: 1034, currency: 'USD', accountId: sapphire, categoryId: cat('域名'), startDate: dayjs().add(12, 'day').format('YYYY-MM-DD') });

  const trade = (symbol: string, side: string, quantity: string, price: string, tradeDate: string) =>
    api('POST', '/invest/trades', { symbol, side, quantity, price, tradeDate, accountId: brokerage, cashAccountId: checking });
  await trade('VOO', 'buy', '12', '478.20', past(day(5, 4)));
  await trade('AAPL', 'buy', '25', '192.35', past(day(4, 8)));
  await trade('NVDA', 'buy', '40', '108.60', past(day(3, 12)));
  await trade('MSFT', 'buy', '8', '415.00', past(day(2, 15)));
  await trade('NVDA', 'sell', '10', '142.80', past(day(1, 10)));
  for (const [s, p] of [['VOO', '548.30'], ['AAPL', '236.12'], ['NVDA', '151.47'], ['MSFT', '428.65']] as const) await api('PUT', `/invest/prices/${s}`, { price: p });
  await api('POST', '/watch/alerts', { symbol: 'NVDA', direction: 'above', target: '165', note: '考虑减仓' });

  // ---------------------------------------------------------------- screenshots
  const capture = async (path: string, name: string, ready: () => Promise<unknown>) => {
    await page.goto(path);
    await ready();
    await page.waitForTimeout(1500); // number and chart animations
    await page.screenshot({ path: `${OUT}/${name}.png` });
  };
  await capture('/', 'dashboard', () => expect(page.getByText('Total Checking', { exact: true }).first()).toBeVisible());
});
