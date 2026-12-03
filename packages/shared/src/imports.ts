import { z } from 'zod';
import { currencyCodeSchema, idSchema, isoDateSchema, positiveMinorSchema, type TransactionInput } from './schemas.ts';

/**
 * Import drafts: screenshots are read by Codex (a runner on the user's Mac, see
 * scripts/codex-import.mjs) into draft rows, which the user reviews and edits before anything is
 * booked. Nothing in a draft touches the ledger until the user commits it.
 */

export const IMPORT_STATUSES = ['draft', 'queued', 'working', 'review', 'failed', 'done'] as const;
export type ImportStatus = (typeof IMPORT_STATUSES)[number];
/** `repay` = a credit card repayment: a transfer into a credit account, linked to its statement. */
export const IMPORT_ROW_TYPES = ['expense', 'income', 'transfer', 'repay'] as const;
export type ImportRowType = (typeof IMPORT_ROW_TYPES)[number];
/** Types that move money between two of the user's accounts. */
export const isMoveType = (t: ImportRowType): t is 'transfer' | 'repay' => t === 'transfer' || t === 'repay';
export const CONFIDENCE_LEVELS = ['high', 'medium', 'low'] as const;

export const IMPORT_IMAGE_MIMES = ['image/jpeg', 'image/png', 'image/webp'] as const;
/** Base64 length of one image (≈ 700 KB of bytes; the web app downsizes before uploading). */
export const IMPORT_IMAGE_MAX_B64 = 960_000;
export const IMPORT_MAX_IMAGES = 100;
export const IMPORT_MAX_ROWS = 1000;

/** Scopes an API token can carry. `import` = read import jobs and submit drafts, nothing else. */
export const API_TOKEN_SCOPES = ['import'] as const;
export type ApiTokenScope = (typeof API_TOKEN_SCOPES)[number];

const nul = <T extends z.ZodType>(s: T) => s.nullable().default(null);

/** One draft line, as stored and as edited on the review page. Amounts are minor units. */
export const importRowSchema = z.object({
  id: z.string().min(1).max(40),
  /** Booked when the batch is committed (unticked rows are skipped). */
  include: z.boolean().default(true),
  type: z.enum(IMPORT_ROW_TYPES),
  occurredAt: nul(isoDateSchema),
  /** What the account paid / received (transfers: what left the source account). */
  amount: nul(positiveMinorSchema),
  currency: nul(currencyCodeSchema),
  /** Foreign-currency charge: what the merchant billed. */
  originalAmount: nul(positiveMinorSchema),
  originalCurrency: nul(currencyCodeSchema),
  accountId: nul(idSchema),
  cardId: nul(idSchema),
  /** Transfers: the destination. Repayments: the credit account being paid off. */
  toAccountId: nul(idSchema),
  toAmount: nul(positiveMinorSchema),
  toCurrency: nul(currencyCodeSchema),
  categoryId: nul(idSchema),
  /** Repayments: the statement it pays (null = the card's latest statement on or before the date). */
  statementId: nul(idSchema),
  tagIds: z.array(idSchema).max(20).default([]),
  counterparty: nul(z.string().trim().max(128)),
  note: nul(z.string().trim().max(2000)),
  /** Which uploaded image (0-based) the row was read from. */
  image: nul(z.number().int().min(0).max(IMPORT_MAX_IMAGES)),
  /** The platform's order / reference number, when the screenshot shows one. */
  externalId: nul(z.string().trim().max(128)),
  /** What the screenshot said about the payment method, e.g. "招商银行信用卡(1234)". */
  accountHint: nul(z.string().trim().max(128)),
  confidence: nul(z.enum(CONFIDENCE_LEVELS)),
  /** Problems Codex (or the server) noticed, shown next to the row. */
  issues: z.array(z.string().max(300)).max(10).default([]),
  /** Set once the row is booked. */
  transactionId: nul(idSchema),
});
export type ImportRow = z.infer<typeof importRowSchema>;

export const importCreateSchema = z.object({
  title: z.string().trim().max(64).nullish(),
  /** Hints for Codex, e.g. "支付宝账单，全部记到支付宝账户". */
  instructions: z.string().trim().max(2000).nullish(),
});

export const importImageSchema = z.object({
  mime: z.enum(IMPORT_IMAGE_MIMES),
  /** Standard base64 (no data: prefix). */
  data: z
    .string()
    .min(16)
    .max(IMPORT_IMAGE_MAX_B64)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/, 'invalid base64'),
});

export const importSubmitSchema = z.object({
  /** Rework: what to fix. */
  feedback: z.string().trim().max(2000).nullish(),
  /** Rework only these rows (others are kept as they are). Empty/absent = the whole batch. */
  rowIds: z.array(z.string().min(1).max(40)).max(IMPORT_MAX_ROWS).nullish(),
});

export const importRowsSchema = z.object({
  rows: z.array(importRowSchema).max(IMPORT_MAX_ROWS),
});

export const importUncommitSchema = z.object({
  /** Undo only these rows. Absent = every booked row of the batch. */
  rowIds: z.array(z.string().min(1).max(40)).max(IMPORT_MAX_ROWS).nullish(),
});

export const importCommitSchema = z.object({
  /** Book only these rows (they must be ticked). Absent = every ticked, unbooked row. */
  rowIds: z.array(z.string().min(1).max(40)).max(IMPORT_MAX_ROWS).nullish(),
});

export const apiTokenCreateSchema = z.object({
  name: z.string().trim().min(1).max(64),
  /** null = never expires. */
  expiresInDays: z.number().int().min(1).max(3650).nullable().default(90),
  scopes: z.array(z.enum(API_TOKEN_SCOPES)).min(1).default(['import']),
});

// ------------------------------------------------------------------ agent (Codex runner)

const looseText = (max: number) =>
  z
    .string()
    .nullish()
    .transform((v) => (v == null ? null : v.trim().slice(0, max) || null));

/**
 * One row as Codex returns it: amounts are decimal strings in major units ("12.50"), ids are
 * picked from the context it was given. The server checks every id and converts the amounts.
 * Deliberately lenient: anything unusable becomes null plus an issue, never a rejected batch.
 */
export const agentRowSchema = z.object({
  /** Rework: the id of the draft row this replaces (null = a new row). */
  ref: looseText(40),
  image: z.number().int().nullish(),
  type: z.enum(IMPORT_ROW_TYPES).catch('expense'),
  date: looseText(10),
  amount: looseText(32),
  currency: looseText(3),
  originalAmount: looseText(32),
  originalCurrency: looseText(3),
  accountId: looseText(40),
  cardId: looseText(40),
  toAccountId: looseText(40),
  toAmount: looseText(32),
  categoryId: looseText(40),
  tagIds: z.array(z.string()).max(20).nullish(),
  counterparty: looseText(128),
  note: looseText(2000),
  externalId: looseText(128),
  accountHint: looseText(128),
  confidence: z.enum(CONFIDENCE_LEVELS).nullish().catch(null),
  issues: z.array(z.string()).max(10).nullish(),
});
export type AgentRow = z.infer<typeof agentRowSchema>;

export const agentResultSchema = z.object({
  /** The attempt number from the claim; a stale runner's result is refused. */
  attempt: z.number().int().min(1),
  rows: z.array(agentRowSchema).max(IMPORT_MAX_ROWS),
  /** Codex's short summary for the user (what it read, what it was unsure about). */
  notes: z.string().max(4000).nullish(),
});

/** Between rounds of a long job: keeps the lease and tells the page how far Codex is. */
export const agentProgressSchema = z.object({
  attempt: z.number().int().min(1),
  done: z.number().int().min(0).max(IMPORT_MAX_IMAGES),
  total: z.number().int().min(1).max(IMPORT_MAX_IMAGES),
});

export const agentFailSchema = z.object({
  attempt: z.number().int().min(1),
  error: z.string().trim().min(1).max(4000),
});

// ------------------------------------------------------------------ DTOs

export interface ImportImageDto {
  id: string;
  mime: string;
  size: number;
}

export interface ImportRowDto extends ImportRow {
  /** An existing transaction that looks the same (same account, day and amount). */
  duplicateOf: string | null;
  /** Another row of this batch that looks the same (overlapping screenshots). */
  duplicateRow: string | null;
}

export interface ImportBatchSummaryDto {
  id: string;
  title: string;
  status: ImportStatus;
  rowCount: number;
  bookedCount: number;
  imageCount: number;
  attempt: number;
  createdAt: number;
  updatedAt: number;
}

export interface ImportBatchDto extends Omit<ImportBatchSummaryDto, 'rowCount' | 'bookedCount' | 'imageCount'> {
  /** While Codex works through a long batch in rounds: images done / total. */
  progress: { done: number; total: number } | null;
  instructions: string | null;
  feedback: string | null;
  reworkRowIds: string[] | null;
  notes: string | null;
  error: string | null;
  claimedAt: number | null;
  committedAt: number | null;
  images: ImportImageDto[];
  rows: ImportRowDto[];
}

export interface ImportListDto {
  items: ImportBatchSummaryDto[];
  /** When a runner last used an import token (null = never): tells the page whether Codex is listening. */
  agentSeenAt: number | null;
}

export interface ImportCommitErrorDto {
  rowId: string;
  error: string;
  code?: string;
}

export interface ApiTokenDto {
  id: string;
  name: string;
  /** First characters of the token, to tell them apart (the token itself is never stored). */
  prefix: string;
  scopes: ApiTokenScope[];
  createdAt: number;
  lastUsedAt: number | null;
  expiresAt: number | null;
}

/** What a runner gets when it claims a job. */
export interface AgentJobDto {
  id: string;
  attempt: number;
  title: string;
  instructions: string | null;
  feedback: string | null;
  /** Rework only these rows; null = read everything (again). */
  reworkRowIds: string[] | null;
  /** Current draft (empty on the first pass). */
  rows: ImportRow[];
  images: ImportImageDto[];
  context: AgentContextDto;
}

export interface AgentContextDto {
  today: string;
  defaultCurrency: string;
  currencies: { code: string; decimals: number }[];
  accounts: {
    id: string;
    name: string;
    institution: string;
    type: string;
    currencies: string[];
    cards: { id: string; name: string; last4: string; virtual: boolean }[];
    defaultCategoryId: string | null;
  }[];
  categories: { id: string; kind: 'expense' | 'income'; name: string }[];
  tags: { id: string; name: string }[];
  /**
   * Merchants booked before and their usual category, to file new rows the same way. No
   * accounts: the account comes from the screenshot (or the user's notes), never from habit.
   */
  history: { counterparty: string; categoryId: string | null; count: number }[];
}

// ------------------------------------------------------------------ helpers

/** Why a draft row cannot be booked yet (i18n key suffixes), or [] when it can. */
export function importRowProblems(r: ImportRow): string[] {
  const out: string[] = [];
  if (!r.occurredAt) out.push('date');
  if (!r.accountId) out.push('account');
  if (isMoveType(r.type)) {
    if (!r.toAccountId) out.push(r.type === 'repay' ? 'creditAccount' : 'toAccount');
    if (!r.amount) out.push('amount');
  } else if (!r.amount && !(r.originalAmount && r.originalCurrency)) out.push('amount');
  return out;
}

/** The transaction request a ready row turns into. */
export function importRowToInput(r: ImportRow): TransactionInput | null {
  if (importRowProblems(r).length) return null;
  const common = {
    occurredAt: r.occurredAt!,
    note: r.note,
    counterparty: r.counterparty,
    tagIds: r.tagIds,
  };
  if (isMoveType(r.type)) {
    return {
      ...common,
      type: 'transfer',
      fromAccountId: r.accountId!,
      toAccountId: r.toAccountId!,
      fromCurrency: r.currency,
      toCurrency: r.toCurrency,
      amount: r.amount!,
      toAmount: r.toAmount,
      categoryId: r.type === 'repay' ? null : r.categoryId,
    };
  }
  return {
    ...common,
    type: r.type,
    accountId: r.accountId!,
    currency: r.currency,
    cardId: r.cardId,
    categoryId: r.categoryId,
    amount: r.amount,
    originalAmount: r.originalCurrency ? r.originalAmount : null,
    originalCurrency: r.originalAmount ? r.originalCurrency : null,
  };
}

/** A blank row (for "add row"). */
export function emptyImportRow(id: string): ImportRow {
  return importRowSchema.parse({ id, type: 'expense' });
}
