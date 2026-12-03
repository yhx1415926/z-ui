#!/usr/bin/env node
/**
 * Codex import runner: reads screenshots queued on the 导入 page with the Codex CLI and sends
 * the draft rows back. Runs on your Mac (Codex uses your own ChatGPT / OpenAI login).
 *
 *   npm run codex-import            # keep watching for jobs (Ctrl+C to stop)
 *   npm run codex-import -- --once  # handle what is queued now, then exit
 *
 * Settings, from the environment or .env.codex at the repository root (git-ignored):
 *   ZUI_URL=http://localhost:8787   # the API (local) or https://your-domain (Cloudflare)
 *   ZUI_IMPORT_TOKEN=zui_…          # 安全 → API 令牌, scope "import"
 *   CF_ACCESS_CLIENT_ID=…           # if the site is behind Cloudflare Access: a service token
 *   CF_ACCESS_CLIENT_SECRET=…       #   allowed by a "Service Auth" policy on /api/agent/
 *   ZUI_POLL_MAX_SEC=60             # optional: slowest polling when idle (each poll = 1 Worker request)
 *   CODEX_MODEL=                    # optional, e.g. gpt-5.5; default = your Codex config
 *   CODEX_TIMEOUT_MIN=10            # optional
 *
 * Safety: Codex runs read-only, without network, in an empty temp folder holding only the
 * images, and it never sees the token (it is removed from Codex's environment). It only
 * returns JSON; this script posts it, and the server checks every id and amount. The token
 * itself can only read import jobs and write drafts — booking stays with you on the page.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const envFile = join(ROOT, '.env.codex');
if (existsSync(envFile)) process.loadEnvFile(envFile);

const BASE = (process.env.ZUI_URL || 'http://localhost:8787').replace(/\/$/, '');
const TOKEN = process.env.ZUI_IMPORT_TOKEN || '';
const MODEL = process.env.CODEX_MODEL || '';
const TIMEOUT_MS = Math.max(1, Number(process.env.CODEX_TIMEOUT_MIN) || 10) * 60_000;
const ONCE = process.argv.includes('--once');
const CF_ID = process.env.CF_ACCESS_CLIENT_ID || '';
const CF_SECRET = process.env.CF_ACCESS_CLIENT_SECRET || '';
// Poll every 5 s right after a job, slowing down to ZUI_POLL_MAX_SEC while idle, so a runner
// left open costs ~1,440 Worker requests a day instead of ~17,000.
const POLL_MIN_MS = 5_000;
const POLL_MAX_MS = Math.max(5, Number(process.env.ZUI_POLL_MAX_SEC) || 60) * 1000;
const SECRET_ENV = ['ZUI_IMPORT_TOKEN', 'CF_ACCESS_CLIENT_ID', 'CF_ACCESS_CLIENT_SECRET'];
const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

if (!TOKEN.startsWith('zui_')) {
  console.error('✗ ZUI_IMPORT_TOKEN is not set. Create one on the 安全 page (API 令牌) and put it in .env.codex:');
  console.error(`    ZUI_URL=${BASE}\n    ZUI_IMPORT_TOKEN=zui_…`);
  process.exit(1);
}

const log = (...a) => console.log(new Date().toLocaleTimeString(), ...a);

async function call(method, path, body) {
  const res = await fetch(`${BASE}/api/agent${path}`, {
    method,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      ...(CF_ID && { 'cf-access-client-id': CF_ID, 'cf-access-client-secret': CF_SECRET }),
      ...(body !== undefined && { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
  });
  if (res.status === 204) return null;
  // Cloudflare Access answers at the edge: a redirect to its login page, or 403.
  if ((res.status >= 300 && res.status < 400) || (res.status === 403 && !(res.headers.get('content-type') ?? '').includes('json'))) {
    const e = new Error(
      `${method} ${path}: blocked by Cloudflare Access (${res.status}) — set CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET to a service token allowed on /api/agent/`,
    );
    e.status = 401;
    throw e;
  }
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const e = new Error(`${method} ${path}: ${res.status} ${err.error ?? res.statusText}`);
    e.status = res.status;
    throw e;
  }
  return (res.headers.get('content-type') ?? '').includes('json') ? res.json() : Buffer.from(await res.arrayBuffer());
}

// Structured output: every key required, nulls allowed where the screenshot may not say.
const str = { type: ['string', 'null'] };
const ROW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ref: str,
    image: { type: ['integer', 'null'] },
    type: { type: 'string', enum: ['expense', 'income', 'transfer', 'repay'] },
    date: str,
    amount: str,
    currency: str,
    originalAmount: str,
    originalCurrency: str,
    accountId: str,
    cardId: str,
    toAccountId: str,
    toAmount: str,
    categoryId: str,
    tagIds: { type: 'array', items: { type: 'string' } },
    counterparty: str,
    note: str,
    externalId: str,
    accountHint: str,
    confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
    issues: { type: 'array', items: { type: 'string' } },
  },
};
ROW_SCHEMA.required = Object.keys(ROW_SCHEMA.properties);
const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: { rows: { type: 'array', items: ROW_SCHEMA }, notes: { type: 'string' } },
  required: ['rows', 'notes'],
};

function prompt(job, files) {
  const rework = job.feedback || job.reworkRowIds || job.rows.length > 0;
  const booked = job.rows.filter((r) => r.transactionId).map((r) => r.id);
  const lines = [
    '你在把记账相关的截图（支付宝/微信/银行 App 的账单列表或详情、小票、信用卡账单等）读成流水草稿，供用户在网页上核对后入账。',
    `附件图片依次是 ${files.map((f, i) => `image ${i} = ${f}`).join('，')}。`,
    '不要运行任何命令，也不要读写文件；只按给定的 JSON schema 输出最终结果。',
    '',
    '## 规则',
    '- 每笔交易一行。多张截图有重叠（滚动截图）时，同一笔只输出一次。image 填它出自哪张图（0 开始）。',
    '- 跳过交易失败、已关闭、已撤销的记录；"退款"记为 income（counterparty 写原商户，note 写"退款"）。',
    `- date：YYYY-MM-DD。截图没有年份时按今天 ${job.context.today} 推断（不晚于今天）。看不清就 null。`,
    '- amount：账户实际扣款/入账的金额，正数的十进制字符串，如 "12.50"，不带货币符号；currency：这个金额的币种（三位代码，如 CNY、USD）。',
    '- 外币消费（商户标价币种 ≠ 账户币种）：originalAmount/originalCurrency 填商户标价；amount/currency 填实际扣的账户币种金额，看不到就都填 null（入账时按汇率换算）。',
    '- type：支出 expense、收入 income；信用卡还款 = repay：accountId 是付款账户（储蓄卡、余额等），toAccountId 是被还款的信用卡账户（type 为 credit），只认得出卡号后四位时也可以把那张信用卡填在 cardId；其他账户之间互转、充值/提现 = transfer：accountId 是转出方，toAccountId 是转入方。跨币种时 toAmount 填到账金额。',
    '- accountId / cardId / toAccountId 只能用下面 context.accounts 里的 id。按截图上的支付方式（如"招商银行信用卡(1234)"、"余额宝"）对照账户名、机构名和卡的 last4。用户说明里指定了账户时以说明为准。没有把握就填 null，并把截图上的原文写进 accountHint。',
    '- categoryId 只能用 context.categories 里 kind 与 type 一致的 id；同一商户优先沿用 context.history 里以前用过的分类。不确定就 null。transfer 一般不填分类，repay 不填分类。',
    '- tagIds 只能用 context.tags 里的 id，通常留空（账户默认标签会自动加上）。',
    '- counterparty：商户或对方名称，简洁，去掉订单号之类的后缀。note：商品名称等有用信息，没有就 null。externalId：订单号/交易单号，看得到就填，否则 null。',
    '- confidence：对这一行的整体把握。issues：用中文简短列出不确定的地方（如"金额被遮挡"、"年份是推断的"），没有就空数组。',
    '- notes：用中文 1–3 句话总结读到了什么、哪里需要用户注意。',
  ];
  if (job.instructions) lines.push('', '## 用户说明', job.instructions);
  if (rework) {
    lines.push('', '## 这是返工');
    if (job.feedback) lines.push(`用户反馈：${job.feedback}`);
    lines.push('当前草稿（金额是最小货币单位的整数，例如 1250 = 12.50；你输出时仍用十进制字符串）：', JSON.stringify(job.rows));
    if (job.reworkRowIds?.length) {
      lines.push(
        `只返回这些行的新版本：${JSON.stringify(job.reworkRowIds)}。ref 填原行 id；一行要拆成多行时都填同一个 ref；确实需要新增的行 ref 填 null。其他行不要返回（会原样保留）。`,
      );
    } else {
      lines.push('重新读全部图片，返回完整列表；与草稿里某行是同一笔时 ref 填它的 id，否则 null。');
    }
    if (booked.length) lines.push(`这些行已入账，不要再返回它们，也不要返回与它们相同的交易：${JSON.stringify(booked)}。`);
  } else {
    lines.push('', '每行 ref 填 null。');
  }
  lines.push('', '## context', JSON.stringify(job.context));
  return lines.join('\n');
}

function runCodex(dir, files, text) {
  const args = ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', '--ephemeral', '--color', 'never', '-C', dir, '--output-schema', join(dir, 'schema.json'), '-o', join(dir, 'out.json')];
  if (MODEL) args.push('-m', MODEL);
  for (const f of files) args.push('-i', join(dir, f));
  const env = { ...process.env };
  for (const k of SECRET_ENV) delete env[k];
  return new Promise((ok, fail) => {
    const child = spawn('codex', args, { cwd: dir, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    child.stdout.on('data', () => {});
    child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-4000)));
    const timer = setTimeout(() => child.kill('SIGTERM'), TIMEOUT_MS);
    child.on('error', (e) => {
      clearTimeout(timer);
      fail(e.code === 'ENOENT' ? new Error('codex CLI not found — install it with: npm i -g @openai/codex') : e);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (signal) return fail(new Error(`Codex stopped after ${TIMEOUT_MS / 60_000} min (${signal})`));
      if (code !== 0) return fail(new Error(`Codex exited with ${code}: ${stderr.trim().split('\n').slice(-5).join(' ')}`));
      ok();
    });
    child.stdin.end(text);
  });
}

async function handle(job) {
  log(`▶ ${job.title} (attempt ${job.attempt}, ${job.images.length} image(s)${job.reworkRowIds ? `, rework ${job.reworkRowIds.length} row(s)` : job.feedback ? ', rework' : ''})`);
  const dir = mkdtempSync(join(tmpdir(), 'zui-codex-'));
  try {
    const files = [];
    for (const [i, img] of job.images.entries()) {
      const name = `image-${i}.${EXT[img.mime] ?? 'img'}`;
      writeFileSync(join(dir, name), await call('GET', `/jobs/${job.id}/images/${img.id}`));
      files.push(name);
    }
    writeFileSync(join(dir, 'schema.json'), JSON.stringify(OUTPUT_SCHEMA));
    await runCodex(dir, files, prompt(job, files));
    const out = JSON.parse(readFileSync(join(dir, 'out.json'), 'utf8'));
    if (!Array.isArray(out.rows)) throw new Error('Codex returned no rows');
    const r = await call('POST', `/jobs/${job.id}/result`, { attempt: job.attempt, rows: out.rows, notes: out.notes ?? null });
    log(`✓ ${job.title}: ${out.rows.length} row(s) read, draft now has ${r.rows}`);
  } catch (e) {
    log(`✗ ${job.title}: ${e.message}`);
    if (e.status !== 409) await call('POST', `/jobs/${job.id}/fail`, { attempt: job.attempt, error: String(e.message).slice(0, 3000) }).catch(() => {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

let stopping = false;
process.on('SIGINT', () => {
  if (stopping) process.exit(130);
  stopping = true;
  log('stopping after the current job (Ctrl+C again to quit now)');
});

log(`Codex import runner → ${BASE}${ONCE ? ' (once)' : ''}${CF_ID ? ' via Cloudflare Access service token' : ''}`);
let idle = POLL_MIN_MS;
while (!stopping) {
  let job;
  try {
    job = await call('POST', '/claim');
  } catch (e) {
    if (e.status === 401 || e.status === 403) {
      console.error(`✗ ${e.message}${/Access/.test(e.message) ? '' : ' — check ZUI_IMPORT_TOKEN (revoked, expired, or missing the "import" scope)'}`);
      process.exit(1);
    }
    log(`… ${e.message}; retrying`);
    if (ONCE) process.exit(1);
    await new Promise((r) => setTimeout(r, 15_000));
    continue;
  }
  if (job) {
    await handle(job);
    idle = POLL_MIN_MS;
  } else if (ONCE) break;
  else {
    await new Promise((r) => setTimeout(r, idle));
    idle = Math.min(POLL_MAX_MS, idle * 2);
  }
}
