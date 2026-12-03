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
 *   CODEX_TIMEOUT_MIN=10            # optional: per round
 *   CODEX_IMAGES_PER_RUN=6          # optional: screenshots per Codex run (a long batch goes in rounds)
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
const PER_ROUND = Math.max(1, Math.min(20, Number(process.env.CODEX_IMAGES_PER_RUN) || 6));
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

// ------------------------------------------------------------------ terminal progress

const TTY = process.stdout.isTTY;
const CLEAR = '\r\x1b[2K';
const spin = { timer: null, label: '', t0: 0, round: '' };
const elapsed = (t0) => {
  const s = Math.round((Date.now() - t0) / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
/** A spinner with a timer on the last line (only in a terminal); log lines print above it. */
function spinner(label) {
  spin.label = label;
  if (!TTY || spin.timer) return;
  spin.t0 = Date.now();
  let i = 0;
  spin.timer = setInterval(() => process.stdout.write(`${CLEAR}  ${'⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'[i++ % 10]} ${spin.round}${spin.label} ${elapsed(spin.t0)}`), 100);
}
function stopSpinner() {
  if (!spin.timer) return;
  clearInterval(spin.timer);
  spin.timer = null;
  process.stdout.write(CLEAR);
}
const log = (...a) => {
  if (spin.timer) process.stdout.write(CLEAR);
  console.log(new Date().toLocaleTimeString(), ...a);
};
/** An indented progress line under the current job. */
const step = (text) => {
  if (spin.timer) process.stdout.write(CLEAR);
  console.log(`  ${text}`);
};
const oneLine = (text, max = 110) => {
  const t = String(text)
    .replace(/^\s*\*\*(.+?)\*\*\s*/, '$1 — ')
    .replace(/\*\*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

/** Show one event of `codex exec --json`. */
function showEvent(ev) {
  const item = ev.item;
  if (ev.type === 'turn.started') spinner('Codex 识别中');
  else if (ev.type === 'item.started' && item?.type === 'reasoning') spinner('思考中');
  else if (ev.type === 'item.completed' && item?.type === 'reasoning' && item.text) {
    step(`💭 ${oneLine(item.text)}`);
    spinner('Codex 识别中');
  } else if (ev.type === 'item.started' && item?.type === 'command_execution') step(`$ ${oneLine(item.command ?? '')}`);
  else if (ev.type === 'item.completed' && item?.type === 'agent_message') spinner('整理结果');
  else if (ev.type === 'turn.completed' && ev.usage) {
    const u = ev.usage;
    step(`🔢 token：输入 ${u.input_tokens ?? 0}（缓存 ${u.cached_input_tokens ?? 0}）· 输出 ${u.output_tokens ?? 0}${u.reasoning_output_tokens ? `（思考 ${u.reasoning_output_tokens}）` : ''}`);
  } else if (ev.type === 'error' || ev.type === 'turn.failed') step(`⚠ ${oneLine(ev.message ?? ev.error?.message ?? JSON.stringify(ev))}`);
}

/** The rows Codex read, one line each. */
function showRows(rows, job, offset = 0) {
  const acc = new Map(job.context.accounts.map((a) => [a.id, a.name]));
  const TYPE = { expense: '支出', income: '收入', transfer: '转账', repay: '还款' };
  rows.forEach((r, i) => {
    const sign = r.type === 'income' ? '+' : r.type === 'expense' ? '-' : '';
    const money = r.amount ? `${sign}${r.amount} ${r.currency ?? ''}`.trim() : r.originalAmount ? `${r.originalAmount} ${r.originalCurrency ?? ''}（原币）` : '金额?';
    const from = acc.get(r.accountId) ?? (r.accountHint ? `「${r.accountHint}」` : '账户?');
    const to = r.toAccountId ? ` → ${acc.get(r.toAccountId) ?? '?'}` : '';
    const flag = r.confidence === 'low' || r.issues?.length ? ` ⚠ ${oneLine(r.issues?.join('；') || '没把握', 40)}` : '';
    step(`${String(offset + i + 1).padStart(3)}. ${r.date ?? '日期?'}  ${TYPE[r.type] ?? r.type}  ${money}  ${r.counterparty ?? ''}  [${from}${to}]${flag}`);
  });
}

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

/**
 * One round's prompt. `round` = { files: [{ index, name }], rows (the draft rows of these
 * images), reworkRowIds (of these rows, or null), k, n }.
 */
function prompt(job, round) {
  const { files, rows, reworkRowIds } = round;
  const rework = job.feedback || reworkRowIds || rows.length > 0;
  const booked = rows.filter((r) => r.transactionId).map((r) => r.id);
  const lines = [
    '你在把记账相关的截图（支付宝/微信/银行 App 的账单列表或详情、小票、信用卡账单等）读成流水草稿，供用户在网页上核对后入账。',
    `附件图片依次是 ${files.map((f) => `image ${f.index} = ${f.name}`).join('，')}；每行的 image 填这里的编号。`,
    ...(round.n > 1 ? [`这一批共 ${job.images.length} 张截图，分 ${round.n} 组处理，这是第 ${round.k} 组：只输出这几张图里的交易。`] : []),
    '不要运行任何命令，也不要读写文件；只按给定的 JSON schema 输出最终结果。',
    '',
    '## 规则',
    '- 每笔交易一行。多张截图有重叠（滚动截图）时，同一笔只输出一次。image 填它出自哪张图（0 开始）。',
    '- 按交易时间从早到晚排列所有行（最早的在前）。',
    '- 跳过交易失败、已关闭、已撤销的记录；"退款"记为 income，counterparty 写原商户。',
    `- date：YYYY-MM-DD。截图没有年份时按今天 ${job.context.today} 推断（不晚于今天）。看不清就 null。`,
    '- amount：账户实际扣款/入账的金额，正数的十进制字符串，如 "12.50"，不带货币符号；currency：这个金额的币种（三位代码，如 CNY、USD）。',
    '- 外币消费（商户标价币种 ≠ 账户币种）：originalAmount/originalCurrency 填商户标价；amount/currency 填实际扣的账户币种金额，看不到就都填 null（入账时按汇率换算）。',
    '- type：支出 expense、收入 income；信用卡还款 = repay：accountId 是付款账户（储蓄卡、余额等），toAccountId 是被还款的信用卡账户（type 为 credit），只认得出卡号后四位时也可以把那张信用卡填在 cardId；其他账户之间互转、充值/提现 = transfer：accountId 是转出方，toAccountId 是转入方。跨币种时 toAmount 填到账金额。',
    '- accountId / cardId / toAccountId 只能用下面 context.accounts 里的 id。按截图上的支付方式（如"招商银行信用卡(1234)"、"余额宝"）对照账户名、机构名和卡的 last4。用户说明里指定了账户时以说明为准。账户只能根据截图上显示的支付方式或用户说明判断：不要根据商户历史、其他行或余额变化去推断，每一行单独判断；截图没有显示支付方式又没有说明时填 null，并把截图上能看到的相关原文写进 accountHint。',
    '- categoryId：expense 和 income 每一行都必须填，只能用 context.categories 里 kind 与 type 一致的 id（name 是「父分类 / 子分类」，优先选最具体的子分类）。同一商户优先沿用 context.history 里以前用过的分类；没有历史就按商户名称、商品和金额推断最接近的分类；完全看不出用途时选「其他」一类的兜底分类，并在 issues 里写明分类是推断的。transfer 和 repay 填 null。',
    '- tagIds 只能用 context.tags 里的 id，通常留空（账户默认标签会自动加上）。',
    '- counterparty：商户或对方名称，简洁，去掉订单号之类的后缀。note 一律填 null，不写备注。externalId：订单号/交易单号，看得到就填，否则 null。',
    '- confidence：对这一行的整体把握。issues：用中文简短列出不确定的地方（如"金额被遮挡"、"年份是推断的"），没有就空数组。',
    '- notes：用中文 1–3 句话总结读到了什么、哪里需要用户注意。',
  ];
  if (job.instructions) lines.push('', '## 用户说明', job.instructions);
  if (rework) {
    lines.push('', '## 这是返工');
    if (job.feedback) lines.push(`用户反馈：${job.feedback}`);
    lines.push('当前草稿（这几张图的行；金额是最小货币单位的整数，例如 1250 = 12.50；你输出时仍用十进制字符串）：', JSON.stringify(rows));
    if (reworkRowIds?.length) {
      lines.push(
        `只返回这些行的新版本：${JSON.stringify(reworkRowIds)}。ref 填原行 id；一行要拆成多行时都填同一个 ref；确实需要新增的行 ref 填 null。其他行不要返回（会原样保留）。`,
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
  const args = ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', '--ephemeral', '--color', 'never', '--json', '-C', dir, '--output-schema', join(dir, 'schema.json'), '-o', join(dir, 'out.json')];
  if (MODEL) args.push('-m', MODEL);
  for (const f of files) args.push('-i', join(dir, f));
  const env = { ...process.env };
  for (const k of SECRET_ENV) delete env[k];
  return new Promise((ok, fail) => {
    const child = spawn('codex', args, { cwd: dir, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith('{')) continue;
        try {
          showEvent(JSON.parse(line));
        } catch {
          // not an event line
        }
      }
    });
    child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-4000)));
    const timer = setTimeout(() => child.kill('SIGTERM'), TIMEOUT_MS);
    child.on('error', (e) => {
      clearTimeout(timer);
      stopSpinner();
      fail(e.code === 'ENOENT' ? new Error('codex CLI not found — install it with: npm i -g @openai/codex') : e);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      stopSpinner();
      if (signal) return fail(new Error(`Codex stopped after ${TIMEOUT_MS / 60_000} min (${signal})`));
      if (code !== 0) return fail(new Error(`Codex exited with ${code}: ${stderr.trim().split('\n').slice(-5).join(' ')}`));
      ok();
    });
    child.stdin.end(text);
  });
}

/** Image indexes in rounds of PER_ROUND; a rework of some rows reads only their images. */
function planRounds(job) {
  const n = job.images.length;
  const redo = job.reworkRowIds?.length ? new Set(job.reworkRowIds) : null;
  let indexes = job.images.map((_, i) => i);
  if (redo) {
    const picked = job.rows.filter((r) => redo.has(r.id));
    if (picked.length && picked.every((r) => r.image != null && r.image < n)) indexes = [...new Set(picked.map((r) => r.image))].sort((x, y) => x - y);
  }
  const groups = [];
  for (let i = 0; i < indexes.length; i += PER_ROUND) groups.push(indexes.slice(i, i + PER_ROUND));
  return groups.map((images, k) => {
    const mine = new Set(images);
    // Rows without a (known) image go with the first round.
    const rows = job.rows.filter((r) => (r.image != null && r.image < n ? mine.has(r.image) : k === 0));
    const reworkRowIds = redo ? rows.filter((r) => redo.has(r.id)).map((r) => r.id) : null;
    return { images, rows, reworkRowIds: reworkRowIds?.length ? reworkRowIds : null, k: k + 1, n: groups.length };
  });
}

const sameTx = (a, b) =>
  a.type === b.type && a.date === b.date && a.amount === b.amount && (a.currency ?? '') === (b.currency ?? '') && (a.counterparty ?? '') === (b.counterparty ?? '');

async function handle(job) {
  log(`▶ ${job.title}（第 ${job.attempt} 次，${job.images.length} 张图${job.reworkRowIds ? `，返工 ${job.reworkRowIds.length} 行` : job.feedback ? '，返工' : ''}）`);
  if (job.feedback) step(`💬 反馈：${oneLine(job.feedback)}`);
  const t0 = Date.now();
  const rounds = planRounds(job);
  const total = rounds.reduce((n, r) => n + r.images.length, 0);
  if (rounds.length > 1) step(`📦 分 ${rounds.length} 组，每组最多 ${PER_ROUND} 张`);
  const rows = [];
  const notes = [];
  let done = 0;
  try {
    for (const round of rounds) {
      const dir = mkdtempSync(join(tmpdir(), 'zui-codex-'));
      try {
        const files = [];
        for (const [i, index] of round.images.entries()) {
          const img = job.images[index];
          const name = `image-${index}.${EXT[img.mime] ?? 'img'}`;
          spin.round = round.n > 1 ? `第 ${round.k}/${round.n} 组 · ` : '';
          spinner(`下载图片 ${i + 1}/${round.images.length}`);
          writeFileSync(join(dir, name), await call('GET', `/jobs/${job.id}/images/${img.id}`));
          files.push({ index, name });
        }
        stopSpinner();
        spin.round = round.n > 1 ? `第 ${round.k}/${round.n} 组 · ` : '';
        step(`↓ ${round.n > 1 ? `第 ${round.k}/${round.n} 组：` : ''}图 ${round.images.map((i) => i + 1).join('、')}，交给 Codex${MODEL ? `（${MODEL}）` : ''}`);
        writeFileSync(join(dir, 'schema.json'), JSON.stringify(OUTPUT_SCHEMA));
        await runCodex(dir, files.map((f) => f.name), prompt(job, { ...round, files }));
        const out = JSON.parse(readFileSync(join(dir, 'out.json'), 'utf8'));
        if (!Array.isArray(out.rows)) throw new Error('Codex returned no rows');
        // A transaction on both sides of a round boundary (overlapping screenshots) is kept once.
        const first = round.images[0];
        const fresh = out.rows.filter((r) => !(r.image === first && rows.some((p) => p.image === first - 1 && sameTx(p, r))));
        rows.push(...fresh);
        showRows(fresh, job, rows.length - fresh.length);
        if (out.notes) {
          notes.push(out.notes);
          step(`📝 ${oneLine(out.notes, 200)}`);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      done += round.images.length;
      // Keeps the job's lease and shows "第 k/n 组" on the page.
      if (round.k < round.n) await call('POST', `/jobs/${job.id}/progress`, { attempt: job.attempt, done, total });
    }
    const r = await call('POST', `/jobs/${job.id}/result`, { attempt: job.attempt, rows, notes: notes.join(' ').slice(0, 4000) || null });
    log(`✓ ${job.title}：读到 ${rows.length} 行，草稿共 ${r.rows} 行，用时 ${elapsed(t0)}，去网页核对`);
  } catch (e) {
    stopSpinner();
    log(`✗ ${job.title}：${e.message}`);
    if (e.status !== 409) await call('POST', `/jobs/${job.id}/fail`, { attempt: job.attempt, error: String(e.message).slice(0, 3000) }).catch(() => {});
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
