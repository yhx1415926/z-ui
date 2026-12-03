import {
  CheckOutlined,
  CloudUploadOutlined,
  DeleteOutlined,
  EditOutlined,
  ExclamationCircleOutlined,
  InboxOutlined,
  PictureOutlined,
  PlusOutlined,
  RedoOutlined,
  RobotOutlined,
  SaveOutlined,
  StopOutlined,
  WarningOutlined,
} from '@ant-design/icons';
import { useQueryClient } from '@tanstack/react-query';
import {
  Alert,
  App,
  Badge,
  Button,
  Card,
  Checkbox,
  Col,
  DatePicker,
  Empty,
  Form,
  Image,
  Input,
  Modal,
  Popconfirm,
  Radio,
  Row,
  Select,
  Space,
  Spin,
  Table,
  Tag,
  Tooltip,
  Typography,
  Upload,
} from 'antd';
import type { ColumnsType } from 'antd/es/table';
import dayjs from 'dayjs';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  emptyImportRow,
  IMPORT_IMAGE_MAX_B64,
  IMPORT_MAX_IMAGES,
  importRowProblems,
  type ImportBatchDto,
  type ImportCommitErrorDto,
  type ImportRow,
  type ImportRowDto,
  type ImportStatus,
} from '@z-ui/shared';
import { ApiError, del, post, put } from '../api/client.ts';
import { errorText, invalidateLedger, useImport, useImports } from '../api/hooks.ts';
import { MoneyInput } from '../components/Money.tsx';
import { PageTop } from '../layouts/PanelLayout.tsx';
import { searchable, useAccountOptions, useCardOptions, useLookups, useMoney } from '../lib/format.ts';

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

function NewBatchCard({ onCreated }: { onCreated: (id: string) => void }) {
  const { t } = useTranslation();
  const { message } = App.useApp();
  const qc = useQueryClient();
  const [files, setFiles] = useState<File[]>([]);
  const [instructions, setInstructions] = useState('');
  const [title, setTitle] = useState('');
  const [progress, setProgress] = useState<string | null>(null);
  const previews = useMemo(() => files.map((f) => URL.createObjectURL(f)), [files]);
  useEffect(() => () => previews.forEach((u) => URL.revokeObjectURL(u)), [previews]);

  const add = useCallback((list: File[]) => {
    const images = list.filter((f) => f.type.startsWith('image/'));
    if (images.length) setFiles((cur) => [...cur, ...images].slice(0, IMPORT_MAX_IMAGES));
  }, []);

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
      const b = await post<ImportBatchDto>('/imports', { title: title || null, instructions: instructions || null });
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
    >
      <Upload.Dragger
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
        <p className="ant-upload-text">{t('imp.drop')}</p>
        <p className="ant-upload-hint">{t('imp.dropHint')}</p>
      </Upload.Dragger>
      {files.length > 0 && (
        <div className="imp-thumbs">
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
      <Input style={{ marginTop: 12 }} placeholder={t('imp.titlePh')} value={title} maxLength={64} onChange={(e) => setTitle(e.target.value)} />
      <Input.TextArea
        style={{ marginTop: 8 }}
        rows={2}
        maxLength={2000}
        placeholder={t('imp.instructionsPh')}
        value={instructions}
        onChange={(e) => setInstructions(e.target.value)}
      />
      <Button type="primary" icon={<RobotOutlined />} block style={{ marginTop: 12 }} disabled={!files.length} loading={!!progress} onClick={start}>
        {progress ?? t('imp.start')}
      </Button>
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
              <Select allowClear options={(['expense', 'income', 'transfer'] as const).map((v) => ({ value: v, label: t(`tx.types.${v}`) }))} />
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
          { value: 'selected', label: t('imp.reworkSelected', { n: selected }), disabled: !selected },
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
    .filter((c) => !c.archived && (!type || type === 'transfer' || c.kind === type))
    .map((c) => {
      const parent = c.parentId ? byId.get(c.parentId) : undefined;
      const label = parent ? `${parent.name} / ${c.name}` : c.name;
      return { value: c.id, label, search: label };
    });
}

// ------------------------------------------------------------------ review table

function useRowEditors() {
  const L = useLookups();
  const accountOptions = useAccountOptions();
  const allCards = useCardOptions();
  const expenseCats = useMemo(() => categoryOpts(L.categories, 'expense'), [L.categories]);
  const incomeCats = useMemo(() => categoryOpts(L.categories, 'income'), [L.categories]);
  const allCats = useMemo(() => categoryOpts(L.categories, undefined), [L.categories]);
  const tagOptions = useMemo(() => L.tags.map((x) => ({ value: x.id, label: x.name })), [L.tags]);
  return { L, accountOptions, allCards, expenseCats, incomeCats, allCats, tagOptions };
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
  const [working, setWorking] = useState<null | 'save' | 'rework' | 'commit' | 'cancel'>(null);
  const [preview, setPreview] = useState<number | null>(null);
  const loadedAt = useRef<string>('');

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
      categoryId: r.categoryId ?? (r.type !== 'transfer' && defaults?.categoryId && L.cat.get(defaults.categoryId)?.kind === r.type ? defaults.categoryId : null),
      tagIds: r.tagIds.length ? r.tagIds : (defaults?.tagIds ?? []),
    });
  };

  const save = async (quiet = false): Promise<ImportBatchDto | null> => {
    if (!batch) return null;
    const res = await put<ImportBatchDto>(`/imports/${batch.id}/rows`, { rows: rows.map(({ duplicateOf: _a, duplicateRow: _b, ...r }) => r) });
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
      void message.success(t('imp.booked', { n: r.booked }));
    });

  const rework = (v: { feedback: string; scope: 'all' | 'selected' }) =>
    run('rework', async () => {
      if (dirty) await save(true);
      const res = await post<ImportBatchDto>(`/imports/${id}/submit`, { feedback: v.feedback || null, rowIds: v.scope === 'selected' ? selected : null });
      qc.setQueryData(['import', id], res);
      await qc.invalidateQueries({ queryKey: ['imports'] });
      setReworkOpen(false);
      setSelected([]);
      void message.success(t('imp.reworkQueued'));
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
        if (next.type === 'transfer') next.cardId = null;
        return next;
      }),
    );
    setErrors((e) => Object.fromEntries(Object.entries(e).filter(([k]) => !ids.has(k))));
    setDirty(true);
    setBulkOpen(false);
  };

  const removeSelected = () => {
    const ids = new Set(selected);
    setRows((cur) => cur.filter((r) => !ids.has(r.id) || r.transactionId));
    setSelected([]);
    setDirty(true);
  };

  const addRow = () => {
    setRows((cur) => [...cur, { ...emptyImportRow(rid()), occurredAt: dayjs().format('YYYY-MM-DD'), duplicateOf: null, duplicateRow: null }]);
    setDirty(true);
  };

  const toCommit = rows.filter((r) => r.include && !r.transactionId && (!selected.length || selected.includes(r.id)));
  const notReady = toCommit.filter((r) => importRowProblems(r).length).length;
  const imgUrl = (i: number) => (batch?.images[i] ? `/api/imports/${id}/images/${batch.images[i].id}` : undefined);
  const issueText = (s: string) => (s.startsWith('@') ? t(`imp.issues.${s.slice(1)}`) : s);

  const columns: ColumnsType<ImportRowDto> = [
    {
      key: 'flags',
      width: 92,
      fixed: 'left',
      render: (_, r, i) => {
        const problems = importRowProblems(r);
        return (
          <Space size={4} wrap className="imp-flags">
            <span className="muted">{i + 1}</span>
            {r.image !== null && batch?.images[r.image] && (
              <Tooltip title={t('imp.fromImage', { n: r.image + 1 })}>
                <Button size="small" type="text" icon={<PictureOutlined />} onClick={() => setPreview(r.image)}>
                  {r.image + 1}
                </Button>
              </Tooltip>
            )}
            {r.transactionId && (
              <Tooltip title={t('imp.bookedRow')}>
                <CheckOutlined style={{ color: 'var(--ant-color-success, #52c41a)' }} />
              </Tooltip>
            )}
            {(r.duplicateOf || r.duplicateRow) && (
              <Tooltip title={r.duplicateOf ? t('imp.dupExisting') : t('imp.dupRow')}>
                <WarningOutlined style={{ color: '#faad14' }} />
              </Tooltip>
            )}
            {(r.issues.length > 0 || r.confidence === 'low') && (
              <Tooltip
                title={
                  <div>
                    {r.confidence && <div>{t(`imp.confidence.${r.confidence}`)}</div>}
                    {r.issues.map((s, k) => (
                      <div key={k}>• {issueText(s)}</div>
                    ))}
                  </div>
                }
              >
                <ExclamationCircleOutlined style={{ color: r.confidence === 'low' ? '#ff4d4f' : '#faad14' }} />
              </Tooltip>
            )}
            {!r.transactionId && problems.length > 0 && (
              <Tooltip title={`${t('imp.missing')}: ${problems.map((p) => t(`imp.fields.${p}`)).join('、')}`}>
                <Badge status="error" />
              </Tooltip>
            )}
          </Space>
        );
      },
    },
    {
      key: 'include',
      title: t('imp.include'),
      width: 56,
      render: (_, r) => <Checkbox checked={r.include} disabled={readOnly || !!r.transactionId} onChange={(e) => update(r.id, { include: e.target.checked })} />,
    },
    {
      key: 'date',
      title: t('common.date'),
      width: 138,
      render: (_, r) => (
        <DatePicker
          size="small"
          value={r.occurredAt ? dayjs(r.occurredAt) : null}
          status={!r.occurredAt && !r.transactionId ? 'error' : undefined}
          disabled={readOnly || !!r.transactionId}
          allowClear={false}
          onChange={(d) => update(r.id, { occurredAt: d ? d.format('YYYY-MM-DD') : null })}
          style={{ width: 124 }}
        />
      ),
    },
    {
      key: 'type',
      title: t('common.type'),
      width: 92,
      render: (_, r) => (
        <Select
          size="small"
          value={r.type}
          disabled={readOnly || !!r.transactionId}
          style={{ width: 80 }}
          options={(['expense', 'income', 'transfer'] as const).map((v) => ({ value: v, label: t(`tx.types.${v}`) }))}
          onChange={(type) => {
            const cat = r.categoryId ? L.cat.get(r.categoryId) : undefined;
            update(r.id, {
              type,
              categoryId: cat && type !== 'transfer' && cat.kind !== type ? null : r.categoryId,
              cardId: type === 'transfer' ? null : r.cardId,
              toAccountId: type === 'transfer' ? r.toAccountId : null,
              toAmount: type === 'transfer' ? r.toAmount : null,
            });
          }}
        />
      ),
    },
    {
      key: 'amount',
      title: t('common.amount'),
      width: 190,
      render: (_, r) => {
        const acc = r.accountId ? L.acc.get(r.accountId) : undefined;
        const currency = r.currency ?? acc?.currency ?? 'USD';
        const held = acc?.currencies.map((c) => c.currency) ?? [];
        const foreign = !!r.originalCurrency;
        const off = readOnly || !!r.transactionId;
        return (
          <div className="imp-amount">
            <Space.Compact size="small" style={{ width: '100%' }}>
              {held.length > 1 && (
                <Select size="small" value={currency} disabled={off} style={{ width: 72 }} options={held.map((c) => ({ value: c, label: c }))} onChange={(c) => update(r.id, { currency: c === acc?.currency ? null : c })} />
              )}
              <MoneyInput
                currency={currency}
                value={r.amount}
                placeholder={foreign ? t('imp.autoConvert') : undefined}
                disabled={off}
                onChange={(v) => update(r.id, { amount: v && v > 0 ? v : null })}
                style={{ width: '100%' }}
              />
            </Space.Compact>
            {foreign && (
              <div className="imp-sub">
                {t('imp.original')} {money(r.originalAmount ?? 0, r.originalCurrency!)}
                {!off && (
                  <a onClick={() => update(r.id, { originalAmount: null, originalCurrency: null })} style={{ marginLeft: 6 }}>
                    ×
                  </a>
                )}
              </div>
            )}
            {r.type === 'transfer' && r.toAccountId && L.acc.get(r.toAccountId) && L.acc.get(r.toAccountId)!.currency !== currency && (
              <div className="imp-sub">
                <MoneyInput currency={L.acc.get(r.toAccountId)!.currency} value={r.toAmount} placeholder={t('tx.toAmount')}
                  disabled={off} onChange={(v) => update(r.id, { toAmount: v && v > 0 ? v : null })} />
              </div>
            )}
          </div>
        );
      },
    },
    {
      key: 'account',
      title: t('tx.account'),
      width: 220,
      render: (_, r) => (
        <div>
          <Select
            size="small"
            value={r.accountId}
            placeholder={r.accountHint ?? t('tx.account')}
            status={!r.accountId && !r.transactionId ? 'error' : undefined}
            disabled={readOnly || !!r.transactionId}
            options={E.accountOptions}
            {...searchable}
            allowClear
            style={{ width: 208 }}
            onChange={(v) => setAccount(r, v ?? null)}
          />
          {r.type === 'transfer' && (
            <Select
              size="small"
              value={r.toAccountId}
              placeholder={t('tx.to')}
              status={!r.toAccountId && !r.transactionId ? 'error' : undefined}
              disabled={readOnly || !!r.transactionId}
              options={E.accountOptions}
              {...searchable}
              allowClear
              style={{ width: 208, marginTop: 4 }}
              onChange={(v) => update(r.id, { toAccountId: v ?? null, toAmount: null })}
            />
          )}
          {r.accountHint && <div className="imp-sub" title={r.accountHint}>{r.accountHint}</div>}
        </div>
      ),
    },
    {
      key: 'card',
      title: t('tx.card'),
      width: 170,
      render: (_, r) =>
        r.type === 'transfer' ? null : (
          <Select
            size="small"
            value={r.cardId}
            disabled={readOnly || !!r.transactionId}
            options={r.accountId ? E.allCards.filter((g) => g.options.some((o) => L.card.get(o.value)?.accountId === r.accountId)) : E.allCards}
            {...searchable}
            allowClear
            placeholder={t('common.optional')}
            style={{ width: 158 }}
            onChange={(v) => {
              const card = v ? L.card.get(v) : undefined;
              if (card && card.accountId !== r.accountId) setAccount({ ...r, cardId: card.id }, card.accountId);
              else update(r.id, { cardId: v ?? null });
            }}
          />
        ),
    },
    {
      key: 'category',
      title: t('tx.category'),
      width: 160,
      render: (_, r) => (
        <Select
          size="small"
          value={r.categoryId}
          disabled={readOnly || !!r.transactionId}
          options={r.type === 'income' ? E.incomeCats : r.type === 'expense' ? E.expenseCats : E.allCats}
          {...searchable}
          allowClear
          placeholder={t('common.optional')}
          style={{ width: 148 }}
          onChange={(v) => update(r.id, { categoryId: v ?? null })}
        />
      ),
    },
    {
      key: 'counterparty',
      title: t('tx.counterparty'),
      width: 160,
      render: (_, r) => (
        <Input size="small" value={r.counterparty ?? ''} maxLength={128} disabled={readOnly || !!r.transactionId} onChange={(e) => update(r.id, { counterparty: e.target.value || null })} />
      ),
    },
    {
      key: 'tags',
      title: t('tx.tags'),
      width: 160,
      render: (_, r) => (
        <Select
          size="small"
          mode="multiple"
          value={r.tagIds}
          disabled={readOnly || !!r.transactionId}
          options={E.tagOptions}
          {...searchable}
          maxTagCount="responsive"
          style={{ width: 148 }}
          onChange={(v) => update(r.id, { tagIds: v })}
        />
      ),
    },
    {
      key: 'note',
      title: t('common.note'),
      width: 180,
      render: (_, r) => (
        <div>
          <Input size="small" value={r.note ?? ''} maxLength={2000} disabled={readOnly || !!r.transactionId} onChange={(e) => update(r.id, { note: e.target.value || null })} />
          {r.externalId && <div className="imp-sub">#{r.externalId}</div>}
        </div>
      ),
    },
    {
      key: 'del',
      width: 44,
      fixed: 'right',
      render: (_, r) =>
        !r.transactionId &&
        !readOnly && (
          <Button
            size="small"
            type="text"
            danger
            icon={<DeleteOutlined />}
            aria-label={t('common.delete')}
            onClick={() => {
              setRows((cur) => cur.filter((x) => x.id !== r.id));
              setDirty(true);
            }}
          />
        ),
    },
  ];

  if (isLoading || !batch) return <Card loading />;

  return (
    <Card
      title={
        <Space wrap>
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
          title={batch.status === 'queued' ? t('imp.queued') : t('imp.working')}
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

      <Image.PreviewGroup preview={{ open: preview !== null, current: preview ?? 0, onOpenChange: (o) => !o && setPreview(null), onChange: (c) => setPreview(c) }}>
        <div className="imp-thumbs">
          {batch.images.map((img, i) => (
            <div key={img.id} className="imp-thumb" onClick={() => setPreview(i)}>
              <Image src={imgUrl(i)} preview={false} alt={`${i + 1}`} />
              <span className="imp-thumb-n">{i + 1}</span>
            </div>
          ))}
        </div>
      </Image.PreviewGroup>

      <div className="imp-toolbar">
        <Space wrap>
          <Button icon={<EditOutlined />} disabled={readOnly || !selected.length} onClick={() => setBulkOpen(true)}>
            {t('imp.bulk', { n: selected.length })}
          </Button>
          <Popconfirm title={t('imp.removeConfirm', { n: selected.length })} onConfirm={removeSelected} disabled={readOnly || !selected.length}>
            <Button icon={<DeleteOutlined />} disabled={readOnly || !selected.length}>
              {t('imp.removeSelected')}
            </Button>
          </Popconfirm>
          <Button icon={<PlusOutlined />} disabled={readOnly} onClick={addRow}>
            {t('imp.addRow')}
          </Button>
        </Space>
        <Space wrap>
          <Button icon={<SaveOutlined />} disabled={readOnly || !dirty} loading={working === 'save'} onClick={() => run('save', async () => void (await save()))}>
            {t('common.save')}
          </Button>
          <Button icon={<RedoOutlined />} disabled={readOnly} onClick={() => setReworkOpen(true)}>
            {t('imp.rework')}
          </Button>
          <Tooltip title={notReady ? t('imp.notReady', { n: notReady }) : undefined}>
            <Button type="primary" icon={<CheckOutlined />} disabled={readOnly || !toCommit.length} loading={working === 'commit'} onClick={commit}>
              {selected.length ? t('imp.commitSelected', { n: toCommit.length }) : t('imp.commit', { n: toCommit.length })}
            </Button>
          </Tooltip>
        </Space>
      </div>

      <Table<ImportRowDto>
        size="small"
        rowKey="id"
        dataSource={rows}
        columns={columns}
        pagination={false}
        scroll={{ x: 1700, y: 'calc(100vh - 360px)' }}
        locale={{ emptyText: busy(batch.status) ? t('imp.waiting') : <Empty description={t('imp.noRows')} /> }}
        rowSelection={{
          selectedRowKeys: selected,
          onChange: (keys) => setSelected(keys as string[]),
          getCheckboxProps: (r) => ({ disabled: readOnly || !!r.transactionId }),
        }}
        rowClassName={(r) =>
          [r.transactionId ? 'imp-row-booked' : '', errors[r.id] ? 'imp-row-error' : '', !r.include && !r.transactionId ? 'imp-row-skip' : '', r.duplicateOf || r.duplicateRow ? 'imp-row-dup' : '']
            .filter(Boolean)
            .join(' ')
        }
        expandable={{
          expandedRowKeys: Object.keys(errors),
          expandedRowRender: (r) => errors[r.id] && <span className="imp-error">{errors[r.id]}</span>,
          showExpandColumn: false,
        }}
      />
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
  const items = data?.items ?? [];
  useEffect(() => {
    if (!current && items.length) setCurrent(items.find((b) => b.status !== 'done')?.id ?? items[0]!.id);
  }, [current, items]);

  const seen = data?.agentSeenAt ?? null;
  const waiting = items.some((b) => b.status === 'queued');
  const runnerAway = seen === null || Date.now() - seen > 2 * 60_000;

  return (
    <>
      <PageTop title={t('imp.title')} />
      {runnerAway && (
        <Alert
          type={waiting ? 'warning' : 'info'}
          showIcon
          icon={<RobotOutlined />}
          style={{ marginBottom: 16 }}
          title={seen === null ? t('imp.runnerNever') : t('imp.runnerAway', { ago: dayjs(seen).format('MM-DD HH:mm') })}
          description={
            <span>
              {t('imp.runnerHow')} <Typography.Text code>npm run codex-import</Typography.Text>
            </span>
          }
        />
      )}
      <Row gutter={[16, 16]}>
        <Col xs={24} xl={6}>
          <Space orientation="vertical" size={16} style={{ width: '100%' }}>
            <NewBatchCard onCreated={setCurrent} />
            <Card title={t('imp.batches')} styles={{ body: { padding: 4 } }}>
              {items.length === 0 && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} />}
              {items.map((b) => (
                <div key={b.id} className={`row-item clickable ${b.id === current ? 'active' : ''}`} onClick={() => setCurrent(b.id)}>
                  <div className="row-main">
                    <div className="row-title">
                      {b.title} <Tag color={STATUS_COLOR[b.status]}>{t(`imp.status.${b.status}`)}</Tag>
                    </div>
                    <div className="row-sub">
                      {t('imp.counts', { images: b.imageCount, rows: b.rowCount, booked: b.bookedCount })} · {dayjs(b.createdAt).format('MM-DD HH:mm')}
                    </div>
                  </div>
                </div>
              ))}
            </Card>
          </Space>
        </Col>
        <Col xs={24} xl={18}>
          {current ? <BatchView key={current} id={current} onDeleted={() => setCurrent(null)} /> : <Card><Empty description={t('imp.pick')} /></Card>}
        </Col>
      </Row>
    </>
  );
}
