import {
  CheckOutlined,
  CloseOutlined,
  CloudUploadOutlined,
  DeleteOutlined,
  EditOutlined,
  ExclamationCircleOutlined,
  InboxOutlined,
  PictureOutlined,
  PlusOutlined,
  RedoOutlined,
  RollbackOutlined,
  RobotOutlined,
  SaveOutlined,
  StopOutlined,
  WarningOutlined,
} from '@ant-design/icons';
import { useQueryClient } from '@tanstack/react-query';
import { Alert, App, Button, Card, Checkbox, Col, DatePicker, Empty, Form, Image, Input, Modal, Popconfirm, Radio, Row, Segmented, Select, Space, Spin, Tag, Tooltip, Typography, Upload } from 'antd';
import dayjs from 'dayjs';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  emptyImportRow,
  IMPORT_IMAGE_MAX_B64,
  IMPORT_MAX_IMAGES,
  IMPORT_ROW_TYPES,
  importRowProblems,
  isMoveType,
  type ImportBatchDto,
  type ImportCommitErrorDto,
  type ImportRow,
  type ImportRowDto,
  type ImportRowType,
  type ImportStatus,
  type StatementDto,
} from '@z-ui/shared';
import { ApiError, del, post, put } from '../api/client.ts';
import { errorText, invalidateLedger, useImport, useImports, useStatements } from '../api/hooks.ts';
import { MoneyInput } from '../components/Money.tsx';
import { PageTop } from '../layouts/PanelLayout.tsx';
import { SectionTabs } from '../layouts/sections.tsx';
import { cardLabel, searchable, useAccountOptions, useCardOptions, useLookups, useMoney } from '../lib/format.ts';

const STATUS_COLOR: Record<ImportStatus, string> = {
  draft: 'default',
  queued: 'gold',
  working: 'processing',
  review: 'blue',
  failed: 'red',
  done: 'green',
};
const busy = (s: ImportStatus | undefined) => s === 'queued' || s === 'working';
const rid = () => `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

// ------------------------------------------------------------------ images

async function loadBitmap(file: File): Promise<ImageBitmap> {
  return createImageBitmap(file);
}

function toBase64Jpeg(canvas: HTMLCanvasElement, quality: number): string {
  return canvas.toDataURL('image/jpeg', quality).split(',')[1]!;
}

/**
 * Screenshots → JPEG parts small enough to upload (one request ≤ 1 MB). A long scrolling
 * screenshot is cut into overlapping parts so the text stays readable; Codex is told that
 * parts overlap and merges rows it sees twice.
 */
async function prepareImages(file: File): Promise<string[]> {
  const bmp = await loadBitmap(file);
  const maxW = 1400;
  const scale = Math.min(1, maxW / bmp.width);
  const w = Math.round(bmp.width * scale);
  const h = Math.round(bmp.height * scale);
  const partH = Math.max(Math.round(w * 2.2), 1600);
  const overlap = Math.round(partH * 0.12);
  const parts: { y: number; h: number }[] = [];
  if (h <= partH * 1.25) parts.push({ y: 0, h });
  else for (let y = 0; y < h; y += partH - overlap) parts.push({ y, h: Math.min(partH, h - y) });
  const out: string[] = [];
  for (const p of parts) {
    let quality = 0.86;
    let factor = 1;
    for (;;) {
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(w * factor);
      canvas.height = Math.round(p.h * factor);
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bmp, 0, p.y / scale, bmp.width, p.h / scale, 0, 0, canvas.width, canvas.height);
      const b64 = toBase64Jpeg(canvas, quality);
      if (b64.length <= IMPORT_IMAGE_MAX_B64) {
        out.push(b64);
        break;
      }
      if (quality > 0.6) quality -= 0.1;
      else factor *= 0.8;
    }
  }
  bmp.close();
  return out;
}

// ------------------------------------------------------------------ new batch

function NewBatchCard({ onCreated, onFiles, onClose }: { onCreated: (id: string) => void; onFiles?: () => void; onClose?: () => void }) {
  const { t } = useTranslation();
  const { message } = App.useApp();
  const qc = useQueryClient();
  const [files, setFiles] = useState<File[]>([]);
  const [instructions, setInstructions] = useState('');
  const [title, setTitle] = useState('');
  const [progress, setProgress] = useState<string | null>(null);
  const previews = useMemo(() => files.map((f) => URL.createObjectURL(f)), [files]);
  useEffect(() => () => previews.forEach((u) => URL.revokeObjectURL(u)), [previews]);

  const add = useCallback(
    (list: File[]) => {
      const images = list.filter((f) => f.type.startsWith('image/'));
      if (!images.length) return;
      setFiles((cur) => {
        const next = [...cur, ...images];
        if (next.length > IMPORT_MAX_IMAGES) void message.warning(t('imp.tooManyFiles', { n: IMPORT_MAX_IMAGES, dropped: next.length - IMPORT_MAX_IMAGES }));
        return next.slice(0, IMPORT_MAX_IMAGES);
      });
      onFiles?.();
    },
    [onFiles, message, t],
  );

  // Paste screenshots straight from the clipboard (⌘V).
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;
      const list = [...(e.clipboardData?.files ?? [])];
      if (list.length) {
        e.preventDefault();
        add(list);
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [add]);

  const start = async () => {
    try {
      setProgress(t('imp.preparing'));
      const parts: string[] = [];
      for (const f of files) parts.push(...(await prepareImages(f)));
      if (parts.length > IMPORT_MAX_IMAGES) {
        void message.error(t('imp.tooManyImages', { n: IMPORT_MAX_IMAGES }));
        setProgress(null);
        return;
      }
      const b = await post<ImportBatchDto>('/imports', {
        title: title || null,
        instructions: instructions || null,
      });
      for (const [i, data] of parts.entries()) {
        setProgress(t('imp.uploading', { i: i + 1, n: parts.length }));
        await post(`/imports/${b.id}/images`, { mime: 'image/jpeg', data });
      }
      await post(`/imports/${b.id}/submit`, {});
      setFiles([]);
      setInstructions('');
      setTitle('');
      await qc.invalidateQueries({ queryKey: ['imports'] });
      onCreated(b.id);
    } catch (e) {
      void message.error(errorText(e, t));
    } finally {
      setProgress(null);
    }
  };

  return (
    <Card
      title={
        <span>
          <CloudUploadOutlined /> {t('imp.new')}
        </span>
      }
      extra={onClose && <Button size="small" type="text" icon={<CloseOutlined />} aria-label={t('common.close')} onClick={onClose} />}
    >
      <Row gutter={[16, 12]}>
        <Col xs={24} md={10}>
          <Upload.Dragger
            className="imp-drop"
            multiple
            accept="image/*"
            showUploadList={false}
            beforeUpload={(_f, list) => {
              if (_f === list[0]) add(list as unknown as File[]);
              return false;
            }}
            disabled={!!progress}
          >
            <p className="ant-upload-drag-icon">
              <InboxOutlined />
            </p>
          </Upload.Dragger>
        </Col>
        <Col xs={24} md={14}>
          {files.length > 0 && (
            <div className="imp-thumbs" style={{ marginTop: 0, marginBottom: 8 }}>
              {files.map((f, i) => (
                <div key={`${f.name}-${i}`} className="imp-thumb">
                  <img src={previews[i]} alt={f.name} />
                  <button className="imp-thumb-x" onClick={() => setFiles((cur) => cur.filter((_, k) => k !== i))} aria-label={t('common.delete')}>
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}
          <Input placeholder={t('imp.titlePh')} value={title} maxLength={64} onChange={(e) => setTitle(e.target.value)} />
          <Input.TextArea style={{ marginTop: 8 }} rows={2} maxLength={2000} placeholder={t('imp.instructionsPh')} value={instructions} onChange={(e) => setInstructions(e.target.value)} />
          <Button type="primary" icon={<RobotOutlined />} block style={{ marginTop: 12 }} disabled={!files.length} loading={!!progress} onClick={start}>
            {progress ?? t('imp.start')}
          </Button>
        </Col>
      </Row>
    </Card>
  );
}

// ------------------------------------------------------------------ bulk edit / rework dialogs

interface BulkValues {
  include?: boolean;
  type?: ImportRow['type'];
  occurredAt?: dayjs.Dayjs;
  accountId?: string;
  cardId?: string | null;
  categoryId?: string | null;
  tagIds?: string[];
  tagMode?: 'add' | 'replace';
  counterparty?: string;
  note?: string;
}

function BulkEditModal({ open, count, onClose, onApply }: { open: boolean; count: number; onClose: () => void; onApply: (v: BulkValues) => void }) {
  const { t } = useTranslation();
  const [form] = Form.useForm<BulkValues>();
  const L = useLookups();
  const accountOptions = useAccountOptions();
  const accountId = Form.useWatch('accountId', form);
  const type = Form.useWatch('type', form);
  const cardOptions = useCardOptions(accountId ? (c) => c.accountId === accountId : undefined);
  const categoryOptions = useMemo(() => categoryOpts(L.categories, type), [L.categories, type]);
  return (
    <Modal
      open={open}
      title={t('imp.bulkTitle', { n: count })}
      onCancel={onClose}
      onOk={() => {
        onApply(form.getFieldsValue());
        form.resetFields();
      }}
      okText={t('imp.apply')}
      destroyOnHidden
    >
      <Typography.Paragraph type="secondary">{t('imp.bulkHint')}</Typography.Paragraph>
      <Form form={form} layout="vertical" initialValues={{ tagMode: 'add' }}>
        <Row gutter={12}>
          <Col span={12}>
            <Form.Item name="type" label={t('common.type')}>
              <Select
                allowClear
                options={IMPORT_ROW_TYPES.map((v) => ({
                  value: v,
                  label: v === 'repay' ? t('imp.repay') : t(`tx.types.${v}`),
                }))}
              />
            </Form.Item>
          </Col>
          <Col span={12}>
            <Form.Item name="occurredAt" label={t('common.date')}>
              <DatePicker style={{ width: '100%' }} />
            </Form.Item>
          </Col>
        </Row>
        <Form.Item name="accountId" label={t('tx.account')}>
          <Select allowClear options={accountOptions} {...searchable} />
        </Form.Item>
        <Form.Item name="cardId" label={t('tx.card')}>
          <Select allowClear options={cardOptions} {...searchable} />
        </Form.Item>
        <Form.Item name="categoryId" label={t('tx.category')} extra={!type ? t('imp.bulkCategoryHint') : undefined}>
          <Select allowClear options={categoryOptions} {...searchable} />
        </Form.Item>
        <Row gutter={12}>
          <Col span={16}>
            <Form.Item name="tagIds" label={t('tx.tags')}>
              <Select mode="multiple" allowClear options={L.tags.map((x) => ({ value: x.id, label: x.name }))} {...searchable} />
            </Form.Item>
          </Col>
          <Col span={8}>
            <Form.Item name="tagMode" label=" ">
              <Radio.Group
                optionType="button"
                options={[
                  { value: 'add', label: t('imp.tagAdd') },
                  { value: 'replace', label: t('imp.tagReplace') },
                ]}
              />
            </Form.Item>
          </Col>
        </Row>
        <Row gutter={12}>
          <Col span={12}>
            <Form.Item name="counterparty" label={t('tx.counterparty')}>
              <Input maxLength={128} />
            </Form.Item>
          </Col>
          <Col span={12}>
            <Form.Item name="note" label={t('common.note')}>
              <Input maxLength={2000} />
            </Form.Item>
          </Col>
        </Row>
        <Form.Item name="include" label={t('imp.include')}>
          <Radio.Group
            options={[
              { value: true, label: t('imp.includeYes') },
              { value: false, label: t('imp.includeNo') },
            ]}
          />
        </Form.Item>
      </Form>
    </Modal>
  );
}

function ReworkModal({
  open,
  selected,
  onClose,
  onSubmit,
  loading,
}: {
  open: boolean;
  selected: number;
  onClose: () => void;
  onSubmit: (v: { feedback: string; scope: 'all' | 'selected' }) => void;
  loading: boolean;
}) {
  const { t } = useTranslation();
  const [feedback, setFeedback] = useState('');
  const [scope, setScope] = useState<'all' | 'selected'>(selected ? 'selected' : 'all');
  useEffect(() => {
    if (open) setScope(selected ? 'selected' : 'all');
  }, [open, selected]);
  return (
    <Modal
      open={open}
      title={
        <span>
          <RedoOutlined /> {t('imp.rework')}
        </span>
      }
      onCancel={onClose}
      confirmLoading={loading}
      okText={t('imp.reworkSend')}
      onOk={() => onSubmit({ feedback: feedback.trim(), scope })}
      destroyOnHidden
    >
      <Radio.Group
        value={scope}
        onChange={(e) => setScope(e.target.value)}
        style={{ marginBottom: 12 }}
        options={[
          {
            value: 'selected',
            label: t('imp.reworkSelected', { n: selected }),
            disabled: !selected,
          },
          { value: 'all', label: t('imp.reworkAll') },
        ]}
      />
      <Input.TextArea rows={4} maxLength={2000} value={feedback} onChange={(e) => setFeedback(e.target.value)} placeholder={t('imp.reworkPh')} autoFocus />
      <Typography.Paragraph type="secondary" style={{ marginTop: 8, marginBottom: 0 }}>
        {scope === 'all' ? t('imp.reworkAllHint') : t('imp.reworkSelectedHint')}
      </Typography.Paragraph>
    </Modal>
  );
}

function categoryOpts(categories: ReturnType<typeof useLookups>['categories'], type: ImportRow['type'] | undefined) {
  const byId = new Map(categories.map((c) => [c.id, c]));
  return categories
    .filter((c) => !c.archived && (!type || isMoveType(type) || c.kind === type))
    .map((c) => {
      const parent = c.parentId ? byId.get(c.parentId) : undefined;
      const label = parent ? `${parent.name} / ${c.name}` : c.name;
      return { value: c.id, label, search: label };
    });
}

// ------------------------------------------------------------------ review

function useRowEditors() {
  const L = useLookups();
  const accountOptions = useAccountOptions();
  const creditOptions = useAccountOptions((a) => a.type === 'credit');
  const allCards = useCardOptions();
  const expenseCats = useMemo(() => categoryOpts(L.categories, 'expense'), [L.categories]);
  const incomeCats = useMemo(() => categoryOpts(L.categories, 'income'), [L.categories]);
  const allCats = useMemo(() => categoryOpts(L.categories, undefined), [L.categories]);
  const tagOptions = useMemo(() => L.tags.map((x) => ({ value: x.id, label: x.name })), [L.tags]);
  return {
    L,
    accountOptions,
    creditOptions,
    allCards,
    expenseCats,
    incomeCats,
    allCats,
    tagOptions,
  };
}

/** A labelled field of a row card. */
function Field({ label, sub, wide, children }: { label: string; sub?: ReactNode; wide?: boolean; children: ReactNode }) {
  return (
    <div className={`imp-field${wide ? ' wide' : ''}`}>
      <span className="imp-field-label">{label}</span>
      {children}
      {sub && <span className="imp-sub">{sub}</span>}
    </div>
  );
}

function BatchView({ id, onDeleted }: { id: string; onDeleted: () => void }) {
  const { t } = useTranslation();
  const { message } = App.useApp();
  const qc = useQueryClient();
  const money = useMoney();
  const { data: batch, isLoading } = useImport(id);
  const E = useRowEditors();
  const { L } = E;
  const [rows, setRows] = useState<ImportRowDto[]>([]);
  const [dirty, setDirty] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [bulkOpen, setBulkOpen] = useState(false);
  const [reworkOpen, setReworkOpen] = useState(false);
  const [working, setWorking] = useState<null | 'save' | 'rework' | 'commit' | 'cancel' | 'uncommit'>(null);
  const [preview, setPreview] = useState<number | null>(null);
  const [shown, setShown] = useState(0);
  const loadedAt = useRef<string>('');
  const { data: statements = [] } = useStatements(rows.some((r) => r.type === 'repay'));

  // Take the server's rows when they change (and we have no unsaved edits).
  useEffect(() => {
    if (!batch) return;
    const key = `${batch.id}|${batch.updatedAt}`;
    if (key === loadedAt.current) return;
    if (dirty && loadedAt.current.startsWith(`${batch.id}|`) && !busy(batch.status)) return;
    loadedAt.current = key;
    setRows(batch.rows);
    setDirty(false);
    setSelected((s) => s.filter((x) => batch.rows.some((r) => r.id === x)));
  }, [batch, dirty]);

  const readOnly = !batch || busy(batch.status);
  const update = (rowId: string, patch: Partial<ImportRow>) => {
    setRows((cur) => cur.map((r) => (r.id === rowId ? { ...r, ...patch } : r)));
    setDirty(true);
    setErrors((e) => {
      if (!e[rowId]) return e;
      const { [rowId]: _, ...rest } = e;
      return rest;
    });
  };
  /** Changing the account clears what belonged to the old one. */
  const setAccount = (r: ImportRow, accountId: string | null) => {
    const acc = accountId ? L.acc.get(accountId) : undefined;
    const card = r.cardId ? L.card.get(r.cardId) : undefined;
    const held = acc?.currencies.map((c) => c.currency) ?? [];
    const defaults = acc?.txDefaults;
    update(r.id, {
      accountId,
      cardId: card && card.accountId === accountId ? r.cardId : null,
      currency: r.currency && held.includes(r.currency) ? r.currency : null,
      categoryId: r.categoryId ?? (!isMoveType(r.type) && defaults?.categoryId && L.cat.get(defaults.categoryId)?.kind === r.type ? defaults.categoryId : null),
      tagIds: r.tagIds.length ? r.tagIds : (defaults?.tagIds ?? []),
    });
  };
  const setType = (r: ImportRow, type: ImportRowType) => {
    const cat = r.categoryId ? L.cat.get(r.categoryId) : undefined;
    const moves = isMoveType(type);
    const patch: Partial<ImportRow> = {
      type,
      categoryId: type === 'repay' || (cat && !moves && cat.kind !== type) ? null : r.categoryId,
      cardId: moves ? null : r.cardId,
      toAccountId: moves ? r.toAccountId : null,
      toAmount: moves ? r.toAmount : null,
      statementId: type === 'repay' ? r.statementId : null,
    };
    if (type === 'repay') {
      // An expense on the credit card read as a payment: the card is what gets paid.
      if (!r.toAccountId && r.accountId && L.acc.get(r.accountId)?.type === 'credit') {
        patch.toAccountId = r.accountId;
        patch.accountId = null;
      } else if (r.toAccountId && L.acc.get(r.toAccountId)?.type !== 'credit') patch.toAccountId = null;
    }
    update(r.id, patch);
  };

  const save = async (quiet = false): Promise<ImportBatchDto | null> => {
    if (!batch) return null;
    const res = await put<ImportBatchDto>(`/imports/${batch.id}/rows`, {
      rows: rows.map(({ duplicateOf: _a, duplicateRow: _b, ...r }) => r),
    });
    loadedAt.current = '';
    setDirty(false);
    qc.setQueryData(['import', batch.id], res);
    await qc.invalidateQueries({ queryKey: ['imports'] });
    if (!quiet) void message.success(t('common.saved'));
    return res;
  };

  const run = async (kind: NonNullable<typeof working>, fn: () => Promise<void>) => {
    setWorking(kind);
    try {
      await fn();
    } catch (e) {
      if (e instanceof ApiError && e.code === 'IMPORT_INVALID' && Array.isArray(e.details)) {
        const map: Record<string, string> = {};
        for (const x of e.details as ImportCommitErrorDto[]) map[x.rowId] = x.code === 'INCOMPLETE' ? t('imp.incomplete') : errorText(new ApiError(x.error, 400, x.code), t);
        setErrors(map);
        void message.error(t('imp.commitBlocked', { n: Object.keys(map).length }));
      } else void message.error(errorText(e, t));
    } finally {
      setWorking(null);
    }
  };

  const commit = () =>
    run('commit', async () => {
      if (dirty) await save(true);
      const r = await post<{ booked: number; batch: ImportBatchDto }>(`/imports/${id}/commit`, selected.length ? { rowIds: selected } : {});
      setErrors({});
      setSelected([]);
      loadedAt.current = '';
      qc.setQueryData(['import', id], r.batch);
      await invalidateLedger(qc);
      await qc.invalidateQueries({ queryKey: ['imports'] });
      if (rows.some((x) => x.type === 'repay')) await qc.invalidateQueries({ queryKey: ['statements'] });
      void message.success(t('imp.booked', { n: r.booked }));
    });

  const rework = (v: { feedback: string; scope: 'all' | 'selected' }) =>
    run('rework', async () => {
      if (dirty) await save(true);
      const res = await post<ImportBatchDto>(`/imports/${id}/submit`, {
        feedback: v.feedback || null,
        rowIds: v.scope === 'selected' ? selected : null,
      });
      qc.setQueryData(['import', id], res);
      await qc.invalidateQueries({ queryKey: ['imports'] });
      setReworkOpen(false);
      setSelected([]);
      void message.success(t('imp.reworkQueued'));
    });

  const uncommit = () =>
    run('uncommit', async () => {
      if (dirty) await save(true);
      const ids = selected.filter((x) => rows.find((r) => r.id === x)?.transactionId);
      const r = await post<{ undone: number; batch: ImportBatchDto }>(`/imports/${id}/uncommit`, ids.length ? { rowIds: ids } : {});
      setErrors({});
      setSelected([]);
      loadedAt.current = '';
      qc.setQueryData(['import', id], r.batch);
      await invalidateLedger(qc);
      await qc.invalidateQueries({ queryKey: ['imports'] });
      await qc.invalidateQueries({ queryKey: ['statements'] });
      void message.success(t('imp.undone', { n: r.undone }));
    });

  const cancel = () =>
    run('cancel', async () => {
      const res = await post<ImportBatchDto>(`/imports/${id}/cancel`, {});
      qc.setQueryData(['import', id], res);
      await qc.invalidateQueries({ queryKey: ['imports'] });
    });

  const applyBulk = (v: BulkValues) => {
    const ids = new Set(selected);
    setRows((cur) =>
      cur.map((r) => {
        if (!ids.has(r.id) || r.transactionId) return r;
        const next: ImportRowDto = { ...r };
        if (v.type) next.type = v.type;
        if (v.occurredAt) next.occurredAt = v.occurredAt.format('YYYY-MM-DD');
        if (v.accountId) {
          next.accountId = v.accountId;
          const acc = L.acc.get(v.accountId);
          if (next.cardId && L.card.get(next.cardId)?.accountId !== v.accountId) next.cardId = null;
          if (next.currency && !acc?.currencies.some((c) => c.currency === next.currency)) next.currency = null;
        }
        if (v.cardId) {
          const card = L.card.get(v.cardId);
          if (card && (!next.accountId || card.accountId === next.accountId)) {
            next.cardId = v.cardId;
            next.accountId = card.accountId;
          }
        }
        if (v.categoryId) {
          const cat = L.cat.get(v.categoryId);
          if (cat && (next.type === 'transfer' || cat.kind === next.type)) next.categoryId = v.categoryId;
        }
        if (v.tagIds?.length) next.tagIds = v.tagMode === 'replace' ? v.tagIds : [...new Set([...next.tagIds, ...v.tagIds])].slice(0, 20);
        if (v.counterparty?.trim()) next.counterparty = v.counterparty.trim();
        if (v.note?.trim()) next.note = v.note.trim();
        if (v.include !== undefined) next.include = v.include;
        if (isMoveType(next.type)) next.cardId = null;
        if (next.type === 'repay') next.categoryId = null;
        else next.statementId = null;
        return next;
      }),
    );
    setErrors((e) => Object.fromEntries(Object.entries(e).filter(([k]) => !ids.has(k))));
    setDirty(true);
    setBulkOpen(false);
  };

  const removeRows = (ids: Set<string>) => {
    setRows((cur) => cur.filter((r) => !ids.has(r.id) || r.transactionId));
    setSelected((s) => s.filter((x) => !ids.has(x)));
    setDirty(true);
  };

  const addRow = () => {
    setRows((cur) => [
      ...cur,
      {
        ...emptyImportRow(rid()),
        occurredAt: dayjs().format('YYYY-MM-DD'),
        duplicateOf: null,
        duplicateRow: null,
      },
    ]);
    setDirty(true);
  };

  if (isLoading || !batch) return <Card loading />;

  const selectable = readOnly ? [] : rows.map((r) => r.id);
  const bookedCount = rows.filter((r) => r.transactionId).length;
  const selectedBooked = rows.filter((r) => r.transactionId && selected.includes(r.id)).length;
  const hasImages = batch.images.length > 0;
  const toCommit = rows.filter((r) => r.include && !r.transactionId && (!selected.length || selected.includes(r.id)));
  const notReady = toCommit.filter((r) => importRowProblems(r).length).length;
  const imgUrl = (i: number) => (batch.images[i] ? `/api/imports/${id}/images/${batch.images[i].id}` : '');
  const issueText = (s: string) => (s.startsWith('@') ? t(`imp.issues.${s.slice(1)}`) : s);
  const typeLabel = (v: ImportRowType) => (v === 'repay' ? t('imp.repay') : t(`tx.types.${v}`));
  const showImage = (i: number) => {
    setShown(i);
    // One column (no side viewer): open the image instead.
    if (window.innerWidth < 1100) setPreview(i);
  };
  const statementLabel = (s: StatementDto) => {
    const card = L.card.get(s.cardId);
    return `${card ? `${cardLabel(card)} · ` : ''}${s.statementDate} · ${money(s.statementAmount, s.currency)}${s.status === 'paid' ? ' ✓' : ''}`;
  };

  const renderRow = (r: ImportRowDto, i: number) => {
    const off = readOnly || !!r.transactionId;
    const problems = r.transactionId ? [] : importRowProblems(r);
    const acc = r.accountId ? L.acc.get(r.accountId) : undefined;
    const currency = r.currency ?? acc?.currency ?? 'USD';
    const held = acc?.currencies.map((c) => c.currency) ?? [];
    const to = r.toAccountId ? L.acc.get(r.toAccountId) : undefined;
    const moves = isMoveType(r.type);
    const isSelected = selected.includes(r.id);
    const own = r.type === 'repay' && to ? statements.filter((s) => L.card.get(s.cardId)?.accountId === to.id) : [];
    const auto = r.occurredAt ? own.find((s) => s.statementDate <= r.occurredAt!) : undefined;
    const cls = [
      'imp-row',
      isSelected ? 'selected' : '',
      r.transactionId ? 'imp-row-booked' : '',
      errors[r.id] ? 'imp-row-error' : '',
      !r.include && !r.transactionId ? 'imp-row-skip' : '',
      r.duplicateOf || r.duplicateRow ? 'imp-row-dup' : '',
    ]
      .filter(Boolean)
      .join(' ');
    return (
      <div key={r.id} className={cls}>
        <div className="imp-row-head">
          <Checkbox checked={isSelected} disabled={readOnly} aria-label={`${i + 1}`} onChange={(e) => setSelected((cur) => (e.target.checked ? [...cur, r.id] : cur.filter((x) => x !== r.id)))} />
          <span className="imp-row-n">{i + 1}</span>
          {r.image !== null && batch.images[r.image] && (
            <Tooltip title={t('imp.fromImage', { n: r.image + 1 })}>
              <Button size="small" type={shown === r.image ? 'link' : 'text'} icon={<PictureOutlined />} onClick={() => showImage(r.image!)}>
                {r.image + 1}
              </Button>
            </Tooltip>
          )}
          <Segmented<ImportRowType>
            size="small"
            value={r.type}
            disabled={off}
            options={IMPORT_ROW_TYPES.map((v) => ({
              value: v,
              label: typeLabel(v),
            }))}
            onChange={(v) => setType(r, v)}
          />
          <span className="imp-row-flags">
            {r.transactionId && (
              <Tag color="success" icon={<CheckOutlined />}>
                {t('imp.bookedRow')}
              </Tag>
            )}
            {r.duplicateOf && !r.transactionId && (
              <Tooltip title={t('imp.dupExistingTip')}>
                <Tag color="warning" icon={<WarningOutlined />}>
                  {t('imp.dupExisting')}
                </Tag>
              </Tooltip>
            )}
            {r.duplicateRow && !r.transactionId && <Tag color="warning">{t('imp.dupRow')}</Tag>}
            {r.confidence === 'low' && !r.transactionId && <Tag color="error">{t('imp.confidence.low')}</Tag>}
            {problems.length > 0 && (
              <Tag color="error">
                {t('imp.missing')} {problems.map((p) => t(`imp.fields.${p}`)).join('、')}
              </Tag>
            )}
          </span>
          <span className="imp-row-end">
            {!r.transactionId && (
              <Checkbox checked={r.include} disabled={off} onChange={(e) => update(r.id, { include: e.target.checked })}>
                {t('imp.include')}
              </Checkbox>
            )}
            {!off && <Button size="small" type="text" danger icon={<DeleteOutlined />} aria-label={t('common.delete')} onClick={() => removeRows(new Set([r.id]))} />}
          </span>
        </div>
        {(errors[r.id] || r.issues.length > 0) && (
          <div className="imp-row-notes">
            {errors[r.id] && <div className="imp-error">{errors[r.id]}</div>}
            {r.issues.map((x, k) => (
              <div key={k} className="imp-issue">
                <ExclamationCircleOutlined /> {issueText(x)}
              </div>
            ))}
          </div>
        )}
        <div className="imp-fields">
          <Field label={t('common.date')}>
            <DatePicker
              value={r.occurredAt ? dayjs(r.occurredAt) : null}
              status={!r.occurredAt && !r.transactionId ? 'error' : undefined}
              disabled={off}
              allowClear={false}
              onChange={(d) => update(r.id, { occurredAt: d ? d.format('YYYY-MM-DD') : null })}
              style={{ width: '100%' }}
            />
          </Field>
          <Field
            label={t('common.amount')}
            sub={
              r.originalCurrency ? (
                <>
                  {t('imp.original')} {money(r.originalAmount ?? 0, r.originalCurrency)}
                  {!off && (
                    <a
                      onClick={() =>
                        update(r.id, {
                          originalAmount: null,
                          originalCurrency: null,
                        })
                      }
                      style={{ marginLeft: 6 }}
                    >
                      ×
                    </a>
                  )}
                </>
              ) : undefined
            }
          >
            <Space.Compact style={{ width: '100%' }}>
              {held.length > 1 && (
                <Select
                  value={currency}
                  disabled={off}
                  style={{ width: 80 }}
                  options={held.map((c) => ({ value: c, label: c }))}
                  onChange={(c) => update(r.id, { currency: c === acc?.currency ? null : c })}
                />
              )}
              <MoneyInput
                currency={currency}
                value={r.amount}
                status={!r.amount && !r.originalCurrency && !r.transactionId ? 'error' : undefined}
                placeholder={r.originalCurrency ? t('imp.autoConvert') : undefined}
                disabled={off}
                onChange={(v) => update(r.id, { amount: v && v > 0 ? v : null })}
                style={{ width: '100%' }}
              />
            </Space.Compact>
          </Field>
          <Field label={r.type === 'repay' ? t('imp.from') : moves ? t('tx.from') : t('tx.account')} sub={r.accountHint ? `${t('imp.hint')}：${r.accountHint}` : undefined}>
            <Select
              value={r.accountId}
              placeholder={r.accountHint ?? undefined}
              status={!r.accountId && !r.transactionId ? 'error' : undefined}
              disabled={off}
              options={E.accountOptions}
              {...searchable}
              allowClear
              style={{ width: '100%' }}
              onChange={(v) => setAccount(r, v ?? null)}
            />
          </Field>
          {moves ? (
            <Field label={r.type === 'repay' ? t('imp.creditAccount') : t('tx.to')}>
              <Select
                value={r.toAccountId}
                status={!r.toAccountId && !r.transactionId ? 'error' : undefined}
                disabled={off}
                options={r.type === 'repay' ? E.creditOptions : E.accountOptions}
                {...searchable}
                allowClear
                style={{ width: '100%' }}
                onChange={(v) =>
                  update(r.id, {
                    toAccountId: v ?? null,
                    toAmount: null,
                    statementId: null,
                  })
                }
              />
            </Field>
          ) : (
            <Field label={t('tx.card')}>
              <Select
                value={r.cardId}
                disabled={off}
                options={r.accountId ? E.allCards.filter((g) => g.options.some((o) => L.card.get(o.value)?.accountId === r.accountId)) : E.allCards}
                {...searchable}
                allowClear
                placeholder={t('common.optional')}
                style={{ width: '100%' }}
                onChange={(v) => {
                  const card = v ? L.card.get(v) : undefined;
                  if (card && card.accountId !== r.accountId) setAccount({ ...r, cardId: card.id }, card.accountId);
                  else update(r.id, { cardId: v ?? null });
                }}
              />
            </Field>
          )}
          {moves && to && to.currency !== currency && (
            <Field label={t('tx.toAmount')}>
              <MoneyInput
                currency={to.currency}
                value={r.toAmount}
                placeholder={t('imp.autoConvert')}
                disabled={off}
                onChange={(v) => update(r.id, { toAmount: v && v > 0 ? v : null })}
                style={{ width: '100%' }}
              />
            </Field>
          )}
          {r.type === 'repay' ? (
            <Field label={t('imp.statement')}>
              <Select
                value={r.statementId}
                disabled={off || !to}
                placeholder={!to ? undefined : auto ? `${t('imp.statementAuto')}：${auto.statementDate}` : t('imp.statementNone')}
                options={own.map((s) => ({
                  value: s.id,
                  label: statementLabel(s),
                }))}
                allowClear
                style={{ width: '100%' }}
                onChange={(v) => update(r.id, { statementId: v ?? null })}
              />
            </Field>
          ) : (
            <Field label={t('tx.category')}>
              <Select
                value={r.categoryId}
                disabled={off}
                options={r.type === 'income' ? E.incomeCats : r.type === 'expense' ? E.expenseCats : E.allCats}
                {...searchable}
                allowClear
                placeholder={t('common.optional')}
                style={{ width: '100%' }}
                onChange={(v) => update(r.id, { categoryId: v ?? null })}
              />
            </Field>
          )}
          <Field label={t('tx.counterparty')}>
            <Input value={r.counterparty ?? ''} maxLength={128} disabled={off} onChange={(e) => update(r.id, { counterparty: e.target.value || null })} />
          </Field>
          <Field label={t('tx.tags')}>
            <Select
              mode="multiple"
              value={r.tagIds}
              disabled={off}
              options={E.tagOptions}
              {...searchable}
              maxTagCount="responsive"
              style={{ width: '100%' }}
              onChange={(v) => update(r.id, { tagIds: v })}
            />
          </Field>
          <Field label={t('common.note')} wide sub={r.externalId ? `#${r.externalId}` : undefined}>
            <Input value={r.note ?? ''} maxLength={2000} disabled={off} onChange={(e) => update(r.id, { note: e.target.value || null })} />
          </Field>
        </div>
      </div>
    );
  };

  return (
    <Card
      className="imp-batch-card"
      title={
        <Space wrap size={8}>
          <span>{batch.title}</span>
          <Tag color={STATUS_COLOR[batch.status]}>{t(`imp.status.${batch.status}`)}</Tag>
          {batch.attempt > 1 && <span className="muted">{t('imp.attempt', { n: batch.attempt })}</span>}
          {dirty && <Tag color="orange">{t('imp.unsaved')}</Tag>}
        </Space>
      }
      extra={
        <Popconfirm title={t('imp.deleteConfirm')} onConfirm={() => del(`/imports/${id}`).then(async () => (await qc.invalidateQueries({ queryKey: ['imports'] }), onDeleted()))}>
          <Button size="small" danger icon={<DeleteOutlined />}>
            {t('common.delete')}
          </Button>
        </Popconfirm>
      }
    >
      {batch.instructions && (
        <Typography.Paragraph type="secondary" style={{ marginBottom: 8 }}>
          {t('imp.instructions')}: {batch.instructions}
        </Typography.Paragraph>
      )}
      {busy(batch.status) && (
        <Alert
          type="info"
          showIcon
          icon={<Spin size="small" />}
          style={{ marginBottom: 12 }}
          title={batch.status === 'queued' ? t('imp.queued') : batch.progress ? t('imp.progress', { done: batch.progress.done, total: batch.progress.total }) : t('imp.working')}
          description={batch.feedback ? `${t('imp.feedback')}: ${batch.feedback}` : undefined}
          action={
            <Button size="small" icon={<StopOutlined />} loading={working === 'cancel'} onClick={cancel}>
              {t('imp.cancel')}
            </Button>
          }
        />
      )}
      {batch.status === 'failed' && batch.error && <Alert type="error" showIcon style={{ marginBottom: 12 }} title={t('imp.failed')} description={batch.error} />}
      {batch.notes && !busy(batch.status) && <Alert type="success" icon={<RobotOutlined />} showIcon style={{ marginBottom: 12 }} title={batch.notes} />}

      <div className={`imp-review${hasImages ? ' has-images' : ''}`}>
        {hasImages && (
          <aside className="imp-viewer">
            <Image.PreviewGroup
              items={batch.images.map((_, i) => imgUrl(i))}
              preview={{
                open: preview !== null,
                current: preview ?? 0,
                onOpenChange: (o) => !o && setPreview(null),
                onChange: (c) => setPreview(c),
              }}
            >
              <div className="imp-viewer-main" onClick={() => setPreview(shown)}>
                <Image src={imgUrl(Math.min(shown, batch.images.length - 1))} preview={false} alt={`${shown + 1}`} />
              </div>
            </Image.PreviewGroup>
            <div className={`imp-thumbs${batch.images.length === 1 ? ' single' : ''}`}>
              {batch.images.map((img, i) => (
                <div key={img.id} className={`imp-thumb${i === shown ? ' active' : ''}`} onClick={() => showImage(i)}>
                  <img src={imgUrl(i)} alt={`${i + 1}`} />
                  <span className="imp-thumb-n">{i + 1}</span>
                </div>
              ))}
            </div>
          </aside>
        )}
        <div className="imp-rows">
          {!hasImages && batch.rows.length > 0 && (
            <Typography.Paragraph type="secondary" style={{ marginBottom: 8 }}>
              {t('imp.imagesRemoved')}
            </Typography.Paragraph>
          )}
          <div className="imp-toolbar">
            <Checkbox
              disabled={!selectable.length}
              checked={selectable.length > 0 && selected.length === selectable.length}
              indeterminate={selected.length > 0 && selected.length < selectable.length}
              onChange={(e) => setSelected(e.target.checked ? selectable : [])}
            >
              {t('imp.selectAll')}
            </Checkbox>
            <Button icon={<EditOutlined />} disabled={readOnly || !selected.length} onClick={() => setBulkOpen(true)}>
              {t('imp.bulk', { n: selected.length })}
            </Button>
            <Popconfirm title={t('imp.removeConfirm', { n: selected.length })} onConfirm={() => removeRows(new Set(selected))} disabled={readOnly || !selected.length}>
              <Button icon={<DeleteOutlined />} disabled={readOnly || !selected.length}>
                {t('imp.removeSelected')}
              </Button>
            </Popconfirm>
            <Button icon={<PlusOutlined />} disabled={readOnly} onClick={addRow}>
              {t('imp.addRow')}
            </Button>
            <span className="imp-toolbar-gap" />
            <Button icon={<SaveOutlined />} disabled={readOnly || !dirty} loading={working === 'save'} onClick={() => run('save', async () => void (await save()))}>
              {t('common.save')}
            </Button>
            {bookedCount > 0 && (
              <Popconfirm title={t('imp.undoConfirm', { n: selectedBooked || bookedCount })} onConfirm={uncommit} disabled={readOnly}>
                <Button icon={<RollbackOutlined />} danger disabled={readOnly} loading={working === 'uncommit'}>
                  {selectedBooked ? t('imp.undoSelected', { n: selectedBooked }) : t('imp.undo')}
                </Button>
              </Popconfirm>
            )}
            <Tooltip title={!hasImages ? t('imp.noImagesRework') : undefined}>
              <Button icon={<RedoOutlined />} disabled={readOnly || !hasImages} onClick={() => setReworkOpen(true)}>
                {t('imp.rework')}
              </Button>
            </Tooltip>
            <Tooltip title={notReady ? t('imp.notReady', { n: notReady }) : undefined}>
              <Button type="primary" icon={<CheckOutlined />} disabled={readOnly || !toCommit.length} loading={working === 'commit'} onClick={commit}>
                {selected.length ? t('imp.commitSelected', { n: toCommit.length }) : t('imp.commit', { n: toCommit.length })}
              </Button>
            </Tooltip>
          </div>
          {rows.length === 0 ? (
            busy(batch.status) ? (
              <div className="imp-empty">
                <Spin /> {t('imp.waiting')}
              </div>
            ) : (
              <Empty description={t('imp.noRows')} />
            )
          ) : (
            <div className="imp-list">{rows.map(renderRow)}</div>
          )}
        </div>
      </div>
      <BulkEditModal open={bulkOpen} count={selected.length} onClose={() => setBulkOpen(false)} onApply={applyBulk} />
      <ReworkModal open={reworkOpen} selected={selected.length} loading={working === 'rework'} onClose={() => setReworkOpen(false)} onSubmit={rework} />
    </Card>
  );
}

// ------------------------------------------------------------------ page

export function ImportPage() {
  const { t } = useTranslation();
  const { data } = useImports();
  const [current, setCurrent] = useState<string | null>(null);
  const [showNew, setShowNew] = useState(false);
  const items = data?.items ?? [];
  useEffect(() => {
    if (!current && items.length) setCurrent(items.find((b) => b.status !== 'done')?.id ?? items[0]!.id);
  }, [current, items]);

  const seen = data?.agentSeenAt ?? null;
  const waiting = items.some((b) => b.status === 'queued');
  const runnerAway = seen === null || Date.now() - seen > 2 * 60_000;
  const newOpen = showNew || (data !== undefined && items.length === 0);

  return (
    <>
      <PageTop
        title={<SectionTabs section="ledger" />}
        extra={
          items.length > 0 && (
            <Button type={newOpen ? 'default' : 'primary'} icon={<PlusOutlined />} onClick={() => setShowNew((v) => !v)}>
              {t('imp.new')}
            </Button>
          )
        }
      />
      {runnerAway && (
        <Alert
          className="imp-runner"
          type={waiting ? 'warning' : 'info'}
          showIcon
          icon={<RobotOutlined />}
          style={{ marginBottom: 16 }}
          title={
            <Typography.Text code copyable>
              npm run codex-import
            </Typography.Text>
          }
        />
      )}
      {/* Kept mounted while hidden, so pasting a screenshot (⌘V) anywhere opens it. */}
      <div style={newOpen ? { marginBottom: 16 } : { display: 'none' }}>
        <NewBatchCard
          onFiles={() => setShowNew(true)}
          onClose={items.length ? () => setShowNew(false) : undefined}
          onCreated={(nid) => {
            setCurrent(nid);
            setShowNew(false);
          }}
        />
      </div>
      {items.length > 0 && (
        <div className="imp-batches" role="list">
          {items.map((b) => (
            <button key={b.id} type="button" role="listitem" className={`imp-batch${b.id === current ? ' active' : ''}`} onClick={() => setCurrent(b.id)}>
              <span className="imp-batch-title">
                {b.title} <Tag color={STATUS_COLOR[b.status]}>{t(`imp.status.${b.status}`)}</Tag>
              </span>
              <span className="imp-batch-sub">
                {t('imp.counts', {
                  images: b.imageCount,
                  rows: b.rowCount,
                  booked: b.bookedCount,
                })}{' '}
                · {dayjs(b.createdAt).format('MM-DD HH:mm')}
              </span>
            </button>
          ))}
        </div>
      )}
      {current ? (
        <BatchView key={current} id={current} onDeleted={() => setCurrent(null)} />
      ) : (
        items.length > 0 && (
          <Card>
            <Empty description={t('imp.pick')} />
          </Card>
        )
      )}
    </>
  );
}
