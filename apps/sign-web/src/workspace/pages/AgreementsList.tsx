import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Dialog, Input } from '@aramo/fe-foundation';
import {
  AGREEMENTS_TITLE,
  DATE_LABEL,
  DATE_RANGES,
  DELETED_GROUPS_COPY,
  ENVELOPE_DELETE_COPY,
  FILTER_PANEL_COPY,
  LIST_COLUMNS,
  LIST_COLUMN_LABEL,
  LIST_EMPTY,
  PAGE_SIZES,
  QUICK_LABEL,
  QUICK_VIEWS,
  STATUS_LABEL,
  VIEW_LABEL,
  activeFilterChips,
  agreementsQueryParams,
  clearFilters,
  decodeListCursor,
  deleteBlockMessage,
  deleteBlockReason,
  agreementRowDisplay,
  encodeListCursor,
  inboxActionsOf,
  listSignRoute,
  pageRangeLabel,
  parseAgreementsQuery,
  partyLine,
  rowsFromAgreementsPage,
  senderActionsOf,
  statusesForView,
  type AgreementRow,
  type AgreementStatus,
  type AgreementsQuery,
  type ListColumn,
  type PageSize,
  type QuickView,
} from '@aramo/sign-client';

import { INBOX_ITEM_CHANGED, errorMessage, inboxApi, isInboxItemNotFound, senderApi, sourceLabel, type AgreementsPage, type EnvelopeRow, type InboxItem } from '../api';
import { Bare, Btn, Check, ErrorBox, Icon, LinkBtn, Loading, PurgeTag, Sel, StatusPill, TextIn, downloadBase64, rel } from '../ui';
import { useWorkspace } from '../workspace';
import { MoveToFolderDialog, useFolders, type FolderTarget } from '../folder-picker';

// LIST-MODEL-1 (Directive v1.0 LOCKED 2026-12-10) LM-3 — the ONE web Agreements list. The menu
// picks the view (Agreements, Drafts, In progress, Completed, Deleted) or a folder; the filter bar
// adds Status (several), Quick views (one), Date, Sender (Business, read-all) and Folders, and the
// Filters panel holds them all. Every filter shows as a removable chip with "Clear all", and the
// URL holds the whole state (the shared model's parameters). The server merges sent and received,
// filters, sorts and pages (GET /v1/sign/sender/agreements); this page only displays. Row actions
// show only when the server's row `actions` allow them (Client Rule Consolidation C3).
// Replaces the WEB-AGREEMENTS-1 chip row and the second list page (EnvelopeList); Deleted keeps
// its two groups, Sent by me and Received (WEB-DELETED-1).

type Row = AgreementRow<EnvelopeRow, InboxItem>;
type Pending = { action: 'delete' | 'delete-draft'; row: EnvelopeRow } | { action: 'bulk-delete'; rows: Row[] };

const COLUMNS_KEY = 'aramo.sign.agreements.columns';

function readColumns(): Set<ListColumn> {
  try {
    const raw = window.localStorage.getItem(COLUMNS_KEY);
    if (raw !== null) {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) return new Set(LIST_COLUMNS.filter((c) => parsed.includes(c)));
    }
  } catch {
    // Private window or blocked storage: the default columns.
  }
  return new Set(LIST_COLUMNS);
}

function saveColumns(cols: Set<ListColumn>): void {
  try {
    window.localStorage.setItem(COLUMNS_KEY, JSON.stringify([...cols]));
  } catch {
    // Not remembered; the page still works.
  }
}

/** A small anchored panel that closes on an outside click or Escape. */
function Pop({ label, on, testId, width = 260, align = 'left', children }: { label: ReactNode; on: boolean; testId: string; width?: number; align?: 'left' | 'right'; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return undefined;
    const onDoc = (e: MouseEvent) => {
      if (ref.current !== null && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  return (
    <div className="sg-anchor" ref={ref}>
      <Btn size="sm" variant={on ? 'primary' : 'default'} aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen((o) => !o)} data-testid={testId}>
        {label} <span aria-hidden="true">▾</span>
      </Btn>
      {open ? (
        <div className="sg-pop" role="dialog" aria-label={typeof label === 'string' ? label : undefined} style={{ top: 38, width, ...(align === 'left' ? { left: 0, right: 'auto' } : {}) }} data-testid={`${testId}-panel`}>
          {children(() => setOpen(false))}
        </div>
      ) : null}
    </div>
  );
}

function PopFoot({ onApply, onCancel, testId }: { onApply: () => void; onCancel: () => void; testId: string }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, padding: '10px 14px', borderTop: '1px solid var(--line)' }}>
      <Btn size="sm" onClick={onCancel}>
        {FILTER_PANEL_COPY.cancel}
      </Btn>
      <Btn size="sm" variant="primary" onClick={onApply} data-testid={`${testId}-apply`}>
        {FILTER_PANEL_COPY.apply}
      </Btn>
    </div>
  );
}

const optionRow = { display: 'flex', gap: 10, alignItems: 'center', padding: '6px 14px', cursor: 'pointer' } as const;

/** The filter choices (used by each bar control and, all together, by the Filters panel). */
function StatusChoices({ view, value, onChange }: { view: AgreementsQuery['view']; value: readonly AgreementStatus[]; onChange: (v: AgreementStatus[]) => void }) {
  return (
    <fieldset style={{ border: 0, margin: 0, padding: '6px 0' }}>
      <legend className="sg-muted" style={{ padding: '0 14px', fontSize: 12 }}>
        {FILTER_PANEL_COPY.statusHelp}
      </legend>
      {statusesForView(view).map((s) => (
        <label key={s} style={optionRow}>
          <Check checked={value.includes(s)} onChange={(e) => onChange(e.target.checked ? [...value, s] : value.filter((x) => x !== s))} data-testid={`status-option-${s}`} />
          {STATUS_LABEL[s]}
        </label>
      ))}
    </fieldset>
  );
}

function QuickChoices({ value, onChange }: { value: QuickView | null; onChange: (v: QuickView | null) => void }) {
  return (
    <fieldset style={{ border: 0, margin: 0, padding: '6px 0' }}>
      <legend className="sg-muted" style={{ padding: '0 14px', fontSize: 12 }}>
        {FILTER_PANEL_COPY.quickHelp}
      </legend>
      {QUICK_VIEWS.map((v) => (
        <label key={v} style={optionRow}>
          <Input unstyled type="radio" name="quick-view" checked={value === v} onChange={() => onChange(v)} data-testid={`quick-option-${v}`} />
          {QUICK_LABEL[v]}
        </label>
      ))}
      {value !== null ? (
        <div style={{ padding: '4px 14px' }}>
          <LinkBtn onClick={() => onChange(null)}>None</LinkBtn>
        </div>
      ) : null}
    </fieldset>
  );
}

function DateChoices({ value, basis, onChange }: { value: AgreementsQuery['date']; basis: AgreementsQuery['dateBasis']; onChange: (v: Pick<AgreementsQuery, 'date' | 'dateBasis'>) => void }) {
  return (
    <fieldset style={{ border: 0, margin: 0, padding: '6px 0' }}>
      {DATE_RANGES.map((d) => (
        <label key={d} style={optionRow}>
          <Input unstyled type="radio" name="date-range" checked={value === d} onChange={() => onChange({ date: d, dateBasis: basis })} data-testid={`date-option-${d}`} />
          {DATE_LABEL[d]}
        </label>
      ))}
      <div className="sg-muted" style={{ padding: '6px 14px 0', fontSize: 12 }}>
        Based on
      </div>
      {(['activity', 'sent'] as const).map((b) => (
        <label key={b} style={optionRow}>
          <Input unstyled type="radio" name="date-basis" checked={basis === b} onChange={() => onChange({ date: value, dateBasis: b })} data-testid={`date-basis-${b}`} />
          {FILTER_PANEL_COPY.dateBasis[b]}
        </label>
      ))}
    </fieldset>
  );
}

function SenderChoices({ value, senders, onChange }: { value: string; senders: ReadonlyArray<{ id: string; name: string }>; onChange: (v: string) => void }) {
  const options: Array<[string, string]> = [['any', FILTER_PANEL_COPY.senderAny], ['me', FILTER_PANEL_COPY.senderMe], ...senders.map((s) => [s.id, s.name] as [string, string])];
  return (
    <fieldset style={{ border: 0, margin: 0, padding: '6px 0', maxHeight: 260, overflowY: 'auto' }}>
      {options.map(([id, name]) => (
        <label key={id} style={optionRow}>
          <Input unstyled type="radio" name="sender" checked={value === id} onChange={() => onChange(id)} data-testid={`sender-option-${id}`} />
          {name}
        </label>
      ))}
    </fieldset>
  );
}

export function AgreementsList({ folder, headActions }: { folder?: { id: string; name: string }; headActions?: ReactNode } = {}) {
  const { ctx, base, toast, refreshCounts } = useWorkspace();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const { folders } = useFolders();
  const query: AgreementsQuery = useMemo(() => {
    const q = parseAgreementsQuery(params);
    return folder !== undefined ? { ...q, folder: folder.id, view: 'all' } : q;
  }, [params, folder]);
  const apiParams = useMemo(() => agreementsQueryParams(query), [query]);
  const apiKey = JSON.stringify(apiParams);

  const [page, setPage] = useState<AgreementsPage | null>(null);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState(query.q);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [moving, setMoving] = useState<FolderTarget | FolderTarget[] | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [actionError, setActionError] = useState('');
  const [panel, setPanel] = useState<AgreementsQuery | null>(null);
  const [columns, setColumns] = useState<Set<ListColumn>>(readColumns);
  const [senders, setSenders] = useState<ReadonlyArray<{ id: string; name: string }>>([]);

  const deletedView = query.view === 'deleted' && folder === undefined;
  const showSender = ctx.workspace === 'sign' && ctx.permissions?.read_all === true;

  useEffect(() => setText(query.q), [query.q]);

  useEffect(() => {
    let live = true;
    senderApi
      .agreements(JSON.parse(apiKey) as Array<[string, string]>)
      .then((p) => {
        if (!live) return;
        setPage(p);
        setError('');
        setSelected(new Set());
        // The Sender list only grows while the page is open (a Sender filter narrows the read).
        if (p.senders !== undefined && p.senders.length > 0) setSenders((prev) => {
          const byId = new Map(prev.map((s) => [s.id, s.name]));
          for (const s of p.senders ?? []) byId.set(s.id, s.name);
          return [...byId].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
        });
      })
      .catch((e: unknown) => {
        if (live) setError(errorMessage(e));
      });
    return () => {
      live = false;
    };
  }, [apiKey, reload]);

  /** A new list state in the URL (any change but paging goes back to the first page). */
  const go = useCallback(
    (next: AgreementsQuery, keepCursor = false) => {
      const q = { ...next, cursor: keepCursor ? next.cursor : null, ...(folder !== undefined ? { folder: null, view: 'all' as const } : {}) };
      setParams(new URLSearchParams(agreementsQueryParams(q)), { replace: false });
    },
    [folder, setParams],
  );

  // Search: the URL follows the box after a short pause.
  useEffect(() => {
    if (text === query.q) return undefined;
    const t = setTimeout(() => go({ ...query, q: text }), 300);
    return () => clearTimeout(t);
  }, [text, query, go]);

  const rows: Row[] = useMemo(() => (page === null ? [] : rowsFromAgreementsPage<EnvelopeRow, InboxItem>(page.items as never)), [page]);
  const after = () => {
    setReload((n) => n + 1);
    refreshCounts();
  };

  const folderName = (id: string | null | undefined) => (id == null ? null : (folders?.items.find((f) => f.id === id)?.name ?? null));
  const senderName = showSender && query.sender !== 'any' && query.sender !== 'me' ? (senders.find((s) => s.id === query.sender)?.name ?? null) : null;
  const chips = [
    ...activeFilterChips(query, { senderName }),
    ...(folder === undefined && query.folder !== null ? [{ key: 'folder', label: `Folder: ${folderName(query.folder) ?? '…'}`, clear: { folder: null } as Partial<AgreementsQuery> }] : []),
  ];
  const filtered = query.statuses.length > 0 || query.quick !== null || query.q.trim() !== '' || query.sender !== 'any';

  // ── row actions ────────────────────────────────────────────────────────────
  const signSent = async (row: EnvelopeRow) => {
    setBusy(true);
    try {
      // LIST-SELF-SIGN-1 — the shared rule (same as the app): a self-sign session first, else the
      // user's own inbox item. The server re-checks everything when the session is issued.
      if (listSignRoute(row) === 'inbox' && row.my_inbox_item_id != null) {
        window.location.assign((await inboxApi.sign(row.my_inbox_item_id)).signing_url);
        return;
      }
      const s = await senderApi.selfSignSession(row.id);
      window.location.assign(`/s/${encodeURIComponent(s.token)}`);
    } catch (e) {
      toast(errorMessage(e));
      if (isInboxItemNotFound(e)) navigate(`${base}/envelopes?quick=action_required`);
      else setReload((n) => n + 1);
    } finally {
      setBusy(false);
    }
  };
  const signReceived = async (i: InboxItem) => {
    try {
      window.location.assign((await inboxApi.sign(i.id)).signing_url);
    } catch (e) {
      toast(isInboxItemNotFound(e) ? INBOX_ITEM_CHANGED : errorMessage(e));
      if (isInboxItemNotFound(e)) after();
    }
  };
  const downloadSent = async (e: EnvelopeRow) => {
    const b = await senderApi.executed(e.id);
    for (const d of b.documents) downloadBase64(d.executed_base64, `${d.title} (signed).pdf`);
  };
  const signedCopy = async (i: InboxItem) => {
    window.open((await inboxApi.signedCopy(i.id)).download_url, '_blank', 'noopener,noreferrer');
  };
  const removeReceived = async (i: InboxItem) => {
    try {
      await inboxApi.removeFromInbox(i.id);
      toast('Moved to Deleted. The sender’s envelope isn’t affected.');
      after();
    } catch (e) {
      toast(isInboxItemNotFound(e) ? INBOX_ITEM_CHANGED : errorMessage(e));
      if (isInboxItemNotFound(e)) after();
    }
  };
  // WEB-DELETED-1 A1-1 — Restore acts at once (no prompt): it is undone by deleting again.
  const restore = async (row: Row) => {
    if (row.kind === 'local-draft') return;
    setBusy(true);
    try {
      if (row.kind === 'sent') {
        await senderApi.restoreEnvelope(row.item.id);
        toast(ENVELOPE_DELETE_COPY.restored);
      } else {
        await inboxApi.returnToInbox(row.item.id);
        toast(DELETED_GROUPS_COPY.restored);
      }
      after();
    } catch (e) {
      toast(row.kind === 'received' ? (isInboxItemNotFound(e) ? DELETED_GROUPS_COPY.gone : DELETED_GROUPS_COPY.failed) : errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const tryDownload = async (row: Row) => {
    try {
      if (row.kind === 'sent') await downloadSent(row.item);
      else if (row.kind === 'received') await signedCopy(row.item);
    } catch (e) {
      toast(errorMessage(e));
    }
  };

  const confirm = useCallback(async () => {
    if (pending === null) return;
    setBusy(true);
    setActionError('');
    try {
      if (pending.action === 'delete') {
        await senderApi.deleteEnvelope(pending.row.id);
        toast(ENVELOPE_DELETE_COPY.deleted);
      } else if (pending.action === 'delete-draft') {
        await senderApi.deleteDraft(pending.row.id);
        toast('Draft deleted');
      } else if (pending.action === 'bulk-delete') {
        for (const r of pending.rows) {
          if (r.kind === 'sent') {
            const a = senderActionsOf(r.item);
            if (a.delete) await senderApi.deleteEnvelope(r.item.id);
            else if (a.delete_draft) await senderApi.deleteDraft(r.item.id);
          } else if (r.kind === 'received') await inboxApi.removeFromInbox(r.item.id);
        }
        toast(ENVELOPE_DELETE_COPY.deleted);
      }
      setPending(null);
      after();
    } catch (e) {
      setActionError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }, [pending, toast]);

  const canDelete = (r: Row) => (r.kind === 'sent' ? senderActionsOf(r.item).delete || senderActionsOf(r.item).delete_draft : r.kind === 'received' && inboxActionsOf(r.item).delete);
  const canDownload = (r: Row) => (r.kind === 'sent' ? senderActionsOf(r.item).download : r.kind === 'received' && inboxActionsOf(r.item).download);
  const canRestore = (r: Row) => (r.kind === 'sent' ? senderActionsOf(r.item).restore : r.kind === 'received' && inboxActionsOf(r.item).restore);
  const targetOf = (r: Row): FolderTarget | null =>
    r.kind === 'sent' ? { kind: 'sender', id: r.item.id, subject: r.subject, folder_id: r.item.folder_id ?? null } : r.kind === 'received' ? { kind: 'inbox', id: r.item.id, subject: r.subject, folder_id: r.item.folder_id ?? null } : null;

  const primaryFor = (row: Row): ReactNode => {
    if (row.kind === 'sent') {
      const e = row.item;
      const a = senderActionsOf(e);
      if (deletedView) {
        return a.restore ? (
          <LinkBtn disabled={busy} onClick={() => void restore(row)} data-testid={`restore-${e.id}`}>
            Restore
          </LinkBtn>
        ) : null;
      }
      if (a.sign) {
        return (
          <Btn variant="primary" size="sm" disabled={busy} onClick={() => void signSent(e)} data-testid={`sign-${e.id}`}>
            Sign
          </Btn>
        );
      }
      return a.download ? (
        <Btn size="sm" onClick={() => void tryDownload(row)} data-testid={`download-${e.id}`}>
          Download
        </Btn>
      ) : null;
    }
    if (row.kind !== 'received') return null;
    const i = row.item;
    const a = inboxActionsOf(i);
    if (deletedView) {
      return a.restore ? (
        <Btn size="sm" disabled={busy} onClick={() => void restore(row)} data-testid={`deleted-received-restore-${i.id}`}>
          Restore
        </Btn>
      ) : null;
    }
    if (a.sign) {
      return (
        <Btn variant="primary" size="sm" onClick={() => void signReceived(i)} data-testid={`received-sign-${i.id}`}>
          Sign
        </Btn>
      );
    }
    return a.download ? (
      <Btn size="sm" onClick={() => void tryDownload(row)} data-testid={`received-copy-${i.id}`}>
        Signed copy
      </Btn>
    ) : null;
  };

  const menuFor = (row: Row): ReactNode => {
    if (row.kind === 'local-draft' || deletedView) return null;
    const items: ReactNode[] = [];
    const target = targetOf(row);
    if (target !== null) {
      items.push(
        <Bare key="move" className="sg-pop__row" role="menuitem" onClick={() => setMoving(target)} data-testid={row.kind === 'sent' ? `move-to-folder-${row.item.id}` : `received-move-${row.item.id}`}>
          <Icon name="folder" /> Move to folder
        </Bare>,
      );
    }
    if (row.kind === 'sent') {
      const e = row.item;
      const a = senderActionsOf(e);
      if (a.delete) {
        items.push(
          <Bare key="delete" className="sg-pop__row" role="menuitem" style={{ color: 'var(--bad)' }} onClick={() => setPending({ action: 'delete', row: e })} data-testid={`delete-${e.id}`}>
            <Icon name="trash" /> Delete
          </Bare>,
        );
      }
      const blocked = deleteBlockReason(e, a);
      if (blocked !== null) {
        // UAT DEL-09 / DEL-05 (WEB-DELETED-1 A2) — shown disabled with the reason, instead of hidden.
        items.push(
          <Bare key="delete-off" className="sg-pop__row sg-pop__row--off" role="menuitem" aria-disabled="true" disabled title={deleteBlockMessage(blocked, e.source_application)} data-testid={`delete-disabled-${e.id}`}>
            <Icon name="trash" /> Delete · {deleteBlockMessage(blocked, e.source_application)}
          </Bare>,
        );
      }
      if (a.delete_draft) {
        items.push(
          <Bare key="delete-draft" className="sg-pop__row" role="menuitem" style={{ color: 'var(--bad)' }} onClick={() => setPending({ action: 'delete-draft', row: e })} data-testid={`delete-draft-${e.id}`}>
            <Icon name="trash" /> Delete draft
          </Bare>,
        );
      }
    } else if (inboxActionsOf(row.item).delete) {
      const i = row.item;
      items.push(
        <Bare key="delete" className="sg-pop__row" role="menuitem" style={{ color: 'var(--bad)' }} onClick={() => void removeReceived(i)} data-testid={`received-delete-${i.id}`}>
          <Icon name="trash" /> Delete from my inbox
        </Bare>,
      );
    }
    if (items.length === 0) return null;
    return <RowMenu label={row.subject} testId={`row-menu-${row.key}`} items={items} />;
  };

  // LIST-STATUS-1 L-2 — the row's label and line are the shared display; no branch or copy here.
  const pill = (row: Row) => {
    const d = agreementRowDisplay(row);
    return <StatusPill status={d.status} emphasis={d.needsYou} testId={`row-status-${row.key}`} />;
  };

  const offset = decodeListCursor(query.cursor);
  const allOnPage = rows.length > 0 && rows.every((r) => selected.has(r.key));
  const picked = rows.filter((r) => selected.has(r.key));
  const toggle = (key: string, on: boolean) =>
    setSelected((s) => {
      const n = new Set(s);
      if (on) n.add(key);
      else n.delete(key);
      return n;
    });
  const colCount = 3 + [...columns].length;
  const title = folder !== undefined ? folder.name : query.view === 'all' ? AGREEMENTS_TITLE : VIEW_LABEL[query.view];
  const empty = filtered ? LIST_EMPTY.filtered : LIST_EMPTY[query.view];

  const renderRow = (row: Row) => (
    <tr key={row.key} data-testid={`agreement-row-${row.key}`}>
      <td>
        <Check aria-label={`Select ${row.subject}`} checked={selected.has(row.key)} onChange={(ev) => toggle(row.key, ev.target.checked)} data-testid={`select-${row.key}`} />
      </td>
      <td>
        {row.kind === 'sent' && !deletedView ? (
          <Link to={`${base}/envelopes/${row.item.id}${row.item.status === 'DRAFT' && senderActionsOf(row.item).edit ? '/edit?step=1' : ''}`} style={{ color: 'var(--ink)', fontWeight: 600 }}>
            {row.subject}
          </Link>
        ) : (
          <strong>{row.subject}</strong>
        )}
        {row.kind === 'received' ? (
          <span className="sg-tag sg-tag--grey" style={{ marginLeft: 8 }} data-testid={`received-tag-${row.key}`}>
            Received
          </span>
        ) : row.kind === 'sent' && row.item.via_form ? (
          // FORMS-1 R-4 — an envelope a form's respondent started.
          <span className="sg-tag sg-tag--blue" style={{ marginLeft: 8 }} data-testid={`via-form-${row.key}`}>
            via form: {row.item.via_form.name}
          </span>
        ) : row.kind === 'sent' && sourceLabel(row.item.source_application) !== null ? (
          <span className="sg-tag sg-tag--blue" style={{ marginLeft: 8 }}>
            {sourceLabel(row.item.source_application)}
          </span>
        ) : null}
        <div className="sg-muted" style={{ fontSize: 13 }} data-testid={`agreement-party-${row.key}`}>
          {partyLine(row)}
        </div>
      </td>
      {columns.has('status') ? (
        <td>
          {pill(row)} {row.kind === 'sent' ? <PurgeTag purge={row.item.purge} /> : null}
          <div className="sg-muted" style={{ fontSize: 12.5 }} data-testid={`agreement-line-${row.key}`}>
            {agreementRowDisplay(row).detail}
          </div>
        </td>
      ) : null}
      {columns.has('last_change') ? <td className="sg-muted">{rel(row.activityAt)}</td> : null}
      {columns.has('folder') ? <td className="sg-muted">{row.kind === 'local-draft' ? '—' : (folderName(row.item.folder_id) ?? '—')}</td> : null}
      <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
        {/* Field-test batch 1 A2 SGN-1 — one no-wrap row with a gap. */}
        <div data-testid={`row-actions-${row.key}`} style={{ display: 'inline-flex', flexWrap: 'nowrap', alignItems: 'center', justifyContent: 'flex-end', gap: 8 }}>
          {primaryFor(row)}
          {menuFor(row)}
        </div>
      </td>
    </tr>
  );

  const groupRow = (heading: string, help: string, testId: string) => (
    <tr key={testId} data-testid={testId}>
      <td colSpan={colCount} style={{ background: 'var(--bg)' }}>
        <strong>{heading}</strong>
        <div className="sg-muted" style={{ fontSize: 12.5 }}>
          {help}
        </div>
      </td>
    </tr>
  );

  const body = (): ReactNode => {
    if (rows.length === 0) {
      return (
        <tr>
          <td colSpan={colCount}>
            <div className="sg-empty" data-testid="agreements-empty">
              <div className="sg-empty__t">{empty.title}</div>
              {empty.body}
            </div>
          </td>
        </tr>
      );
    }
    if (!deletedView) return rows.map(renderRow);
    // WEB-DELETED-1 WD-1 — two groups, as in the app: Sent by me, then Received.
    const sentRows = rows.filter((r) => r.kind === 'sent');
    const recvRows = rows.filter((r) => r.kind === 'received');
    return [
      ...(sentRows.length > 0 ? [groupRow(DELETED_GROUPS_COPY.sent_heading, ENVELOPE_DELETE_COPY.deleted_help, 'deleted-sent-heading'), ...sentRows.map(renderRow)] : []),
      ...(recvRows.length > 0 ? [groupRow(DELETED_GROUPS_COPY.received_heading, DELETED_GROUPS_COPY.received_help, 'deleted-received'), ...recvRows.map(renderRow)] : []),
    ];
  };

  return (
    <div className="sg-page sg-page--wide" data-testid="agreements">
      <div className="sg-pagehead">
        <h1 className="sg-h1" data-testid="agreements-title">
          {title}
        </h1>
        <div className="sg-pagehead__end" style={{ display: 'flex', gap: 8 }}>
          {headActions}
          {ctx.can_send && folder === undefined && !deletedView ? (
            <Link className="sg-btn sg-btn--primary" to={`${base}/envelopes/new`}>
              + New envelope
            </Link>
          ) : null}
        </div>
      </div>

      {/* Layer 4 search, then the filter bar (§3.2–3.4). */}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 10 }} data-testid="agreements-filterbar">
        <TextIn aria-label={FILTER_PANEL_COPY.search} placeholder={FILTER_PANEL_COPY.search} style={{ maxWidth: 280 }} value={text} onChange={(e) => setText(e.target.value)} data-testid="agreements-search" />
        <Pop label={FILTER_PANEL_COPY.status} on={query.statuses.length > 0} testId="filter-status">
          {(close) => <StatusPop query={query} onApply={(statuses) => (go({ ...query, statuses }), close())} onCancel={close} />}
        </Pop>
        <Pop label={FILTER_PANEL_COPY.quick} on={query.quick !== null} testId="filter-quick">
          {(close) => <QuickPop query={query} onApply={(quick) => (go({ ...query, quick }), close())} onCancel={close} />}
        </Pop>
        <Pop label={`${FILTER_PANEL_COPY.date}: ${DATE_LABEL[query.date]}`} on={query.date !== 'all'} testId="filter-date">
          {(close) => <DatePop query={query} onApply={(d) => (go({ ...query, ...d }), close())} onCancel={close} />}
        </Pop>
        {showSender ? (
          <Pop label={FILTER_PANEL_COPY.sender} on={query.sender !== 'any'} testId="filter-sender">
            {(close) => <SenderPop query={query} senders={senders} onApply={(sender) => (go({ ...query, sender }), close())} onCancel={close} />}
          </Pop>
        ) : null}
        {folder === undefined ? (
          <Pop label={FILTER_PANEL_COPY.folders} on={query.folder !== null} testId="filter-folder">
            {(close) => (
              <div role="menu">
                {(folders?.items ?? []).length === 0 ? <div className="sg-pop__foot">You have no folders yet.</div> : null}
                {(folders?.items ?? []).map((f) => (
                  <Bare
                    key={f.id}
                    role="menuitemradio"
                    aria-checked={query.folder === f.id}
                    className="sg-pop__row"
                    onClick={() => {
                      go({ ...query, folder: f.id, view: query.view === 'deleted' ? 'all' : query.view });
                      close();
                    }}
                    data-testid={`folder-option-${f.id}`}
                  >
                    <Icon name="folder" /> {f.name}
                  </Bare>
                ))}
              </div>
            )}
          </Pop>
        ) : null}
        <Btn size="sm" onClick={() => setPanel(query)} data-testid="filter-panel-open">
          <Icon name="settings" /> {FILTER_PANEL_COPY.filters}
        </Btn>
        <span style={{ flex: 1 }} />
        <Pop label={<Icon name="settings" />} on={false} testId="column-picker" width={200} align="right">
          {() => (
            <div style={{ padding: '6px 0' }}>
              <div className="sg-muted" style={{ padding: '4px 14px', fontSize: 12 }}>
                Columns
              </div>
              {LIST_COLUMNS.map((c) => (
                <label key={c} style={optionRow}>
                  <Check
                    checked={columns.has(c)}
                    onChange={(e) => {
                      const n = new Set(columns);
                      if (e.target.checked) n.add(c);
                      else n.delete(c);
                      setColumns(n);
                      saveColumns(n);
                    }}
                    data-testid={`column-option-${c}`}
                  />
                  {LIST_COLUMN_LABEL[c]}
                </label>
              ))}
            </div>
          )}
        </Pop>
      </div>

      {/* §3.5 — every active filter as a removable chip, and Clear all. */}
      {chips.length > 0 ? (
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', marginBottom: 12 }} data-testid="agreements-chips">
          {chips.map((c) => (
            <span key={c.key} className="sg-tag sg-tag--grey" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }} data-testid={`chip-${c.key}`}>
              {c.label}
              <Bare aria-label={`Remove ${c.label}`} onClick={() => go({ ...query, ...c.clear })} data-testid={`chip-remove-${c.key}`}>
                ×
              </Bare>
            </span>
          ))}
          <LinkBtn onClick={() => go(clearFilters(query))} data-testid="chips-clear-all">
            {FILTER_PANEL_COPY.clearAll}
          </LinkBtn>
        </div>
      ) : null}

      {/* §3.7 header actions — always shown above a non-empty list (PO 2026-12-12), greyed out
          until a row is selected, so the bulk actions are found without ticking a row first. */}
      {rows.length > 0 ? (
        <div className="sg-card" style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '8px 12px', marginBottom: 10, flexWrap: 'wrap' }} data-testid="bulk-bar">
          {picked.length > 0 ? <strong>{picked.length} selected</strong> : <span className="sg-muted">{BULK_HINT}</span>}
          {deletedView ? (
            <Btn size="sm" disabled={busy || picked.length === 0 || !picked.some(canRestore)} onClick={() => void Promise.all(picked.filter(canRestore).map(restore))} data-testid="bulk-restore">
              Restore
            </Btn>
          ) : (
            <>
              <Btn size="sm" disabled={busy || picked.length === 0} onClick={() => setMoving(picked.map(targetOf).filter((t): t is FolderTarget => t !== null))} data-testid="bulk-move">
                <Icon name="folder" /> Move
              </Btn>
              <Btn size="sm" disabled={busy || !picked.some(canDelete)} onClick={() => setPending({ action: 'bulk-delete', rows: picked.filter(canDelete) })} data-testid="bulk-delete">
                <Icon name="trash" /> Delete
              </Btn>
              <Btn size="sm" disabled={busy || !picked.some(canDownload)} onClick={() => void Promise.all(picked.filter(canDownload).map(tryDownload))} data-testid="bulk-download">
                Download
              </Btn>
            </>
          )}
          {picked.length > 0 ? <LinkBtn onClick={() => setSelected(new Set())}>Clear selection</LinkBtn> : null}
        </div>
      ) : null}

      {error !== '' ? <ErrorBox>{error}</ErrorBox> : null}
      {page === null && error === '' ? <Loading /> : null}
      {page !== null ? (
        <section className="sg-card">
          <div className="sg-tablewrap">
            <table className="sg-table">
              <thead>
                <tr>
                  <th style={{ width: 36 }}>
                    <Check aria-label="Select all on this page" checked={allOnPage} onChange={(e) => setSelected(e.target.checked ? new Set(rows.map((r) => r.key)) : new Set())} data-testid="select-all" />
                  </th>
                  <th>Name</th>
                  {columns.has('status') ? <th>{LIST_COLUMN_LABEL.status}</th> : null}
                  {columns.has('last_change') ? <th>{LIST_COLUMN_LABEL.last_change}</th> : null}
                  {columns.has('folder') ? <th>{LIST_COLUMN_LABEL.folder}</th> : null}
                  <th aria-label="Actions" />
                </tr>
              </thead>
              <tbody>{body()}</tbody>
            </table>
          </div>
          <div className="sg-table__foot" style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
            <span data-testid="agreements-count">{pageRangeLabel(offset, rows.length, page.total)}</span>
            <span style={{ flex: 1 }} />
            <label className="sg-muted" style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
              <Sel aria-label="Rows per page" style={{ width: 'auto' }} value={query.pageSize} onChange={(e) => go({ ...query, pageSize: Number(e.target.value) as PageSize })} data-testid="page-size">
                {PAGE_SIZES.map((n) => (
                  <option key={n} value={n}>
                    {FILTER_PANEL_COPY.perPage(n)}
                  </option>
                ))}
              </Sel>
            </label>
            <Btn size="sm" disabled={offset === 0} onClick={() => go({ ...query, cursor: offset - query.pageSize <= 0 ? null : encodeListCursor(offset - query.pageSize) }, true)} data-testid="page-prev">
              Previous
            </Btn>
            <Btn size="sm" disabled={page.next_cursor === null} onClick={() => go({ ...query, cursor: page.next_cursor }, true)} data-testid="page-next">
              Next
            </Btn>
          </div>
        </section>
      ) : null}

      {/* The Filters panel: every control together, Apply / Clear all (§3.4). */}
      <Dialog
        open={panel !== null}
        onOpenChange={(o) => {
          if (!o) setPanel(null);
        }}
        title={FILTER_PANEL_COPY.filters}
        size="sm"
        footer={
          <>
            <Btn onClick={() => panel !== null && setPanel(clearFilters(panel))} data-testid="filter-panel-clear">
              {FILTER_PANEL_COPY.clearAll}
            </Btn>
            <Btn onClick={() => setPanel(null)}>{FILTER_PANEL_COPY.cancel}</Btn>
            <Btn
              variant="primary"
              onClick={() => {
                if (panel !== null) go(panel);
                setPanel(null);
              }}
              data-testid="filter-panel-apply"
            >
              {FILTER_PANEL_COPY.apply}
            </Btn>
          </>
        }
      >
        {panel !== null ? (
          <div data-testid="filter-panel">
            <h3 style={{ fontSize: 14, margin: '4px 0' }}>{FILTER_PANEL_COPY.status}</h3>
            <StatusChoices view={panel.view} value={panel.statuses} onChange={(statuses) => setPanel({ ...panel, statuses })} />
            <h3 style={{ fontSize: 14, margin: '8px 0 4px' }}>{FILTER_PANEL_COPY.quick}</h3>
            <QuickChoices value={panel.quick} onChange={(quick) => setPanel({ ...panel, quick })} />
            <h3 style={{ fontSize: 14, margin: '8px 0 4px' }}>{FILTER_PANEL_COPY.date}</h3>
            <DateChoices value={panel.date} basis={panel.dateBasis} onChange={(d) => setPanel({ ...panel, ...d })} />
            {showSender ? (
              <>
                <h3 style={{ fontSize: 14, margin: '8px 0 4px' }}>{FILTER_PANEL_COPY.sender}</h3>
                <SenderChoices value={panel.sender} senders={senders} onChange={(sender) => setPanel({ ...panel, sender })} />
              </>
            ) : null}
          </div>
        ) : null}
      </Dialog>

      <MoveToFolderDialog target={moving} onClose={() => setMoving(null)} onDone={() => after()} toast={toast} />
      <Dialog
        open={pending !== null}
        onOpenChange={(o) => {
          if (!o) {
            setPending(null);
            setActionError('');
          }
        }}
        title={pending?.action === 'delete-draft' ? 'Delete this draft?' : pending?.action === 'bulk-delete' ? `Delete ${pending.rows.length} ${pending.rows.length === 1 ? 'agreement' : 'agreements'}?` : ENVELOPE_DELETE_COPY.delete_title}
        description={pending?.action === 'delete-draft' ? 'The draft and its documents are removed permanently. It was never sent, so no one else has a copy.' : ENVELOPE_DELETE_COPY.delete_body}
        size="sm"
        footer={
          <>
            <Btn onClick={() => setPending(null)}>Cancel</Btn>
            <Btn variant="danger" disabled={busy} onClick={() => void confirm()} data-testid="confirm-envelope-action">
              Delete
            </Btn>
          </>
        }
      >
        {pending !== null && pending.action !== 'bulk-delete' ? <strong>{pending.row.subject}</strong> : null}
        {pending?.action === 'bulk-delete' && picked.length > pending.rows.length ? (
          <p className="sg-muted" data-testid="bulk-delete-skipped">
            {picked.length - pending.rows.length} of the selected can’t be deleted and stay where they are.
          </p>
        ) : null}
        {actionError !== '' ? <ErrorBox>{actionError}</ErrorBox> : null}
      </Dialog>
    </div>
  );
}

function StatusPop({ query, onApply, onCancel }: { query: AgreementsQuery; onApply: (s: AgreementStatus[]) => void; onCancel: () => void }) {
  const [v, setV] = useState<AgreementStatus[]>([...query.statuses]);
  return (
    <>
      <StatusChoices view={query.view} value={v} onChange={setV} />
      <PopFoot testId="filter-status" onApply={() => onApply(v)} onCancel={onCancel} />
    </>
  );
}

function QuickPop({ query, onApply, onCancel }: { query: AgreementsQuery; onApply: (q: QuickView | null) => void; onCancel: () => void }) {
  const [v, setV] = useState<QuickView | null>(query.quick);
  return (
    <>
      <QuickChoices value={v} onChange={setV} />
      <PopFoot testId="filter-quick" onApply={() => onApply(v)} onCancel={onCancel} />
    </>
  );
}

function DatePop({ query, onApply, onCancel }: { query: AgreementsQuery; onApply: (d: Pick<AgreementsQuery, 'date' | 'dateBasis'>) => void; onCancel: () => void }) {
  const [v, setV] = useState<Pick<AgreementsQuery, 'date' | 'dateBasis'>>({ date: query.date, dateBasis: query.dateBasis });
  return (
    <>
      <DateChoices value={v.date} basis={v.dateBasis} onChange={setV} />
      <PopFoot testId="filter-date" onApply={() => onApply(v)} onCancel={onCancel} />
    </>
  );
}

function SenderPop({ query, senders, onApply, onCancel }: { query: AgreementsQuery; senders: ReadonlyArray<{ id: string; name: string }>; onApply: (s: string) => void; onCancel: () => void }) {
  const [v, setV] = useState(query.sender);
  return (
    <>
      <SenderChoices value={v} senders={senders} onChange={setV} />
      <PopFoot testId="filter-sender" onApply={() => onApply(v)} onCancel={onCancel} />
    </>
  );
}

/** The words in the header-actions bar while nothing is selected. */
export const BULK_HINT = 'Select agreements to move, delete or download them.';

const MENU_GAP = 4;

/**
 * The row "⋮" menu. Drawn in a layer over the page (a portal with fixed position), so the
 * table's scroll frame never clips it; it opens upward when there is no room below
 * (UAT 2026-12-12: "Delete draft" was cut off under a one-row list).
 */
function RowMenu({ label, testId, items }: { label: string; testId: string; items: ReactNode[] }) {
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<CSSProperties | null>(null);
  const anchor = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!open || anchor.current === null) return;
    const r = anchor.current.getBoundingClientRect();
    const h = menu.current?.offsetHeight ?? 0;
    const below = window.innerHeight - r.bottom;
    const up = below < h + MENU_GAP * 2 && r.top > below;
    setPlace({
      position: 'fixed',
      right: Math.max(8, window.innerWidth - r.right),
      ...(up ? { bottom: window.innerHeight - r.top + MENU_GAP } : { top: r.bottom + MENU_GAP }),
    });
  }, [open]);
  useEffect(() => {
    if (!open) return undefined;
    const onDoc = (e: MouseEvent) => {
      const t = e.target as Node;
      if (anchor.current?.contains(t) || menu.current?.contains(t)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    // The menu stays put while the page moves: close it instead of leaving it behind.
    const onMove = () => setOpen(false);
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', onMove);
    window.addEventListener('scroll', onMove, true);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onMove);
      window.removeEventListener('scroll', onMove, true);
    };
  }, [open]);
  useEffect(() => {
    if (!open) setPlace(null);
  }, [open]);
  return (
    <div className="sg-anchor" ref={anchor}>
      <LinkBtn aria-label={`More actions for ${label}`} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)} data-testid={testId}>
        ⋮
      </LinkBtn>
      {open
        ? createPortal(
            <div
              ref={menu}
              className="sg-pop"
              role="menu"
              // Measured hidden first, then placed (no flash in the wrong spot).
              style={{ width: 240, textAlign: 'left', zIndex: 1000, ...(place ?? { position: 'fixed', top: 0, right: 0, visibility: 'hidden' }) }}
              onClick={() => setOpen(false)}
            >
              {items}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
