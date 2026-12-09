import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Dialog } from '@aramo/fe-foundation';
import {
  CHIP_FILTERS,
  DEFAULT_RANGE,
  EMPTY_STATE,
  ENVELOPE_DELETE_COPY,
  FILTER_LABEL,
  RANGES,
  RANGE_LABEL,
  SORTS,
  SORT_LABEL,
  asListRange,
  deleteBlockMessage,
  deleteBlockReason,
  filterAgreements,
  filterFromLegacyTab,
  inboxActionsOf,
  listSignRoute,
  mergeAgreements,
  pillFor,
  secondaryLine,
  senderActionsOf,
  sortAgreements,
  type AgreementRow,
  type ListFilter,
  type ListRange,
  type ListSort,
} from '@aramo/sign-client';

import { INBOX_ITEM_CHANGED, errorMessage, inboxApi, isInboxItemNotFound, senderApi, sourceLabel, type EnvelopeRow, type InboxItem } from '../api';
import { Btn, ErrorBox, Icon, LinkBtn, Loading, PurgeTag, Sel, StatusPill, TextIn, rel } from '../ui';
import { useWorkspace } from '../workspace';
import { MoveToFolderDialog, type FolderTarget } from '../folder-picker';

// WEB-AGREEMENTS-1 (Aramo-Sign-Web-Agreements-1-Directive-v1_0-LOCKED) WA-3 — the web Envelopes
// list follows the app's Agreements model, by the ONE shared rule (@aramo/sign-client
// agreements.ts): the envelopes the user sent AND the documents they received, in one list with
// the filters All · Needs me · Upcoming · Waiting for others · Drafts · Completed (= every
// finished envelope: completed, declined, voided, expired) and Voided/Canceled, a last-activity
// range (default "Last 6 months", as the app), a sort and a search (subject and recipients).
// Every row action shows only when the server's row `actions` allow it (Client Rule
// Consolidation C3): a sent row Sign / Move / Delete / Delete draft; a received row Sign /
// Signed copy / Move / Delete from my inbox. Old `?tab=` links map to the shared filters.
// Deleted and the user's own folders keep their lists (EnvelopeList, WEB-DELETED-1).

type Row = AgreementRow<EnvelopeRow, InboxItem>;
type Inbox = { waiting: InboxItem[]; completed: InboxItem[]; other: InboxItem[] };

const TABS: readonly ListFilter[] = [...CHIP_FILTERS, 'voided', 'declined_expired'];

export function AgreementsList() {
  const { ctx, base, toast, refreshCounts } = useWorkspace();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const filter = filterFromLegacyTab(params.get('tab'));
  const range: ListRange = asListRange(params.get('range')) ?? DEFAULT_RANGE;
  const [q, setQ] = useState(params.get('q') ?? '');
  const [sort, setSort] = useState<ListSort>('newest');
  const [sent, setSent] = useState<EnvelopeRow[] | null>(null);
  const [inbox, setInbox] = useState<Inbox | null>(null);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const [busy, setBusy] = useState(false);
  const [moving, setMoving] = useState<FolderTarget | null>(null);
  const [pending, setPending] = useState<{ row: EnvelopeRow; action: 'delete' | 'delete-draft' } | null>(null);
  const [actionError, setActionError] = useState('');

  useEffect(() => {
    setQ(params.get('q') ?? '');
  }, [params]);

  useEffect(() => {
    let live = true;
    Promise.all([senderApi.list({ tab: 'all', q: '' }), inboxApi.list()])
      .then(([s, i]) => {
        if (!live) return;
        setSent(s.items);
        setInbox(i);
        setError('');
      })
      .catch((e: unknown) => {
        if (live) setError(errorMessage(e));
      });
    return () => {
      live = false;
    };
  }, [reload]);

  const rows: Row[] = useMemo(() => (sent === null || inbox === null ? [] : mergeAgreements<EnvelopeRow, InboxItem>(sent, inbox)), [sent, inbox]);
  const shown = useMemo(() => sortAgreements(filterAgreements(rows, filter, q, range), sort), [rows, filter, q, range, sort]);
  const countOf = (f: ListFilter) => filterAgreements(rows, f, q, range).length;
  const loaded = sent !== null && inbox !== null;

  const setParam = (key: string, value: string | null) => {
    const next = new URLSearchParams(params);
    if (value === null) next.delete(key);
    else next.set(key, value);
    setParams(next, { replace: true });
  };
  const after = () => {
    setReload((n) => n + 1);
    refreshCounts();
  };

  // ── sent rows ──────────────────────────────────────────────────────────────
  const act = useCallback(async () => {
    if (pending === null) return;
    setBusy(true);
    setActionError('');
    try {
      if (pending.action === 'delete') await senderApi.deleteEnvelope(pending.row.id);
      else await senderApi.deleteDraft(pending.row.id);
      toast(pending.action === 'delete' ? ENVELOPE_DELETE_COPY.deleted : 'Draft deleted');
      setPending(null);
      setReload((n) => n + 1);
      refreshCounts();
    } catch (e) {
      setActionError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }, [pending, toast, refreshCounts]);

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
      if (isInboxItemNotFound(e)) navigate(`${base}/inbox`);
      else setReload((n) => n + 1);
    } finally {
      setBusy(false);
    }
  };

  // ── received rows (the inbox actions, as Waiting for me) ───────────────────
  const signReceived = async (i: InboxItem) => {
    try {
      window.location.assign((await inboxApi.sign(i.id)).signing_url);
    } catch (e) {
      if (isInboxItemNotFound(e)) {
        toast(INBOX_ITEM_CHANGED);
        after();
        return;
      }
      toast(errorMessage(e));
    }
  };
  const signedCopy = async (i: InboxItem) => {
    try {
      window.open((await inboxApi.signedCopy(i.id)).download_url, '_blank', 'noopener,noreferrer');
    } catch (e) {
      toast(errorMessage(e));
    }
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

  const pill = (row: Row) =>
    pillFor(row) === 'NEEDS_ME' ? (
      <span className="sg-pill" style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }} data-testid={`needs-you-${row.key}`}>
        {row.kind === 'received' ? 'Needs your signature' : 'Waiting for you'}
      </span>
    ) : (
      <StatusPill status={row.status} />
    );

  const actionsFor = (row: Row) => {
    if (row.kind === 'sent') {
      const e = row.item;
      const a = senderActionsOf(e);
      return (
        <>
          {a.sign ? (
            <Btn variant="primary" size="sm" disabled={busy} onClick={() => void signSent(e)} data-testid={`sign-${e.id}`}>
              Sign
            </Btn>
          ) : null}
          <LinkBtn aria-label={`Move ${e.subject} to a folder`} title="Move to folder" onClick={() => setMoving({ kind: 'sender', id: e.id, subject: e.subject, folder_id: e.folder_id ?? null })} data-testid={`move-to-folder-${e.id}`}>
            <Icon name="folder" />
          </LinkBtn>
          {a.delete ? (
            <LinkBtn bad aria-label={`Delete ${e.subject}`} title="Delete" onClick={() => setPending({ row: e, action: 'delete' })} data-testid={`delete-${e.id}`}>
              <Icon name="trash" />
            </LinkBtn>
          ) : null}
          {deleteBlockReason(e, a) !== null ? (
            // UAT DEL-09 / DEL-05 (WEB-DELETED-1 A2) — shown disabled with the reason, instead of hidden.
            <LinkBtn disabled aria-label={`Delete ${e.subject}: ${deleteBlockMessage(deleteBlockReason(e, a)!, e.source_application)}`} title={deleteBlockMessage(deleteBlockReason(e, a)!, e.source_application)} data-testid={`delete-disabled-${e.id}`} style={{ opacity: 0.4, cursor: 'not-allowed' }}>
              <Icon name="trash" />
            </LinkBtn>
          ) : null}
          {a.delete_draft ? (
            <LinkBtn bad aria-label={`Delete draft ${e.subject}`} title="Delete draft" onClick={() => setPending({ row: e, action: 'delete-draft' })} data-testid={`delete-draft-${e.id}`}>
              <Icon name="trash" />
            </LinkBtn>
          ) : null}
        </>
      );
    }
    if (row.kind !== 'received') return null;
    const i = row.item;
    const a = inboxActionsOf(i);
    return (
      <>
        {a.sign ? (
          <Btn variant="primary" size="sm" onClick={() => void signReceived(i)} data-testid={`received-sign-${i.id}`}>
            Sign
          </Btn>
        ) : null}
        {a.download ? (
          <Btn size="sm" onClick={() => void signedCopy(i)} data-testid={`received-copy-${i.id}`}>
            Signed copy
          </Btn>
        ) : null}
        <LinkBtn aria-label={`Move ${i.subject} to a folder`} title="Move to folder" onClick={() => setMoving({ kind: 'inbox', id: i.id, subject: i.subject, folder_id: i.folder_id ?? null })} data-testid={`received-move-${i.id}`}>
          <Icon name="folder" />
        </LinkBtn>
        {a.delete ? (
          <LinkBtn bad aria-label={`Delete ${i.subject} from your inbox`} title="Delete from my inbox" onClick={() => void removeReceived(i)} data-testid={`received-delete-${i.id}`}>
            <Icon name="trash" />
          </LinkBtn>
        ) : null}
      </>
    );
  };

  const empty = q.trim() !== '' ? EMPTY_STATE.search : rows.length > 0 && filterAgreements(rows, filter, '', 'all').length > 0 ? EMPTY_STATE.range : EMPTY_STATE[filter];

  return (
    <div className="sg-page sg-page--wide" data-testid="agreements">
      <div className="sg-pagehead">
        <h1 className="sg-h1">Envelopes</h1>
        {ctx.can_send ? (
          <div className="sg-pagehead__end">
            <Link className="sg-btn sg-btn--primary" to={`${base}/envelopes/new`}>
              + New envelope
            </Link>
          </div>
        ) : null}
      </div>
      <nav className="sg-tabs" aria-label="Envelope status">
        {TABS.map((f) => (
          <Link
            key={f}
            className={f === filter ? 'sg-tab sg-tab--on' : 'sg-tab'}
            aria-current={f === filter ? 'page' : undefined}
            to={`${base}/envelopes${f === 'all' ? '' : `?tab=${f}`}`}
            data-testid={`agreements-tab-${f}`}
          >
            {FILTER_LABEL[f]}
            <span className="sg-tab__n">{loaded ? countOf(f) : ''}</span>
          </Link>
        ))}
      </nav>
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 14 }}>
        <TextIn
          aria-label="Search by subject or recipient"
          placeholder="Search by subject or recipient"
          style={{ maxWidth: 260 }}
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setParam('q', e.target.value === '' ? null : e.target.value);
          }}
        />
        <Sel aria-label="Date range" style={{ maxWidth: 170 }} value={range} onChange={(e) => setParam('range', e.target.value === DEFAULT_RANGE ? null : e.target.value)} data-testid="agreements-range">
          {RANGES.map((r) => (
            <option key={r} value={r}>
              {RANGE_LABEL[r]}
            </option>
          ))}
        </Sel>
        <Sel aria-label="Sort" style={{ maxWidth: 160 }} value={sort} onChange={(e) => setSort(e.target.value as ListSort)}>
          {SORTS.map((s) => (
            <option key={s} value={s}>
              {SORT_LABEL[s]}
            </option>
          ))}
        </Sel>
      </div>
      {error !== '' ? <ErrorBox>{error}</ErrorBox> : null}
      {!loaded && error === '' ? <Loading /> : null}
      {loaded ? (
        <section className="sg-card">
          <div className="sg-tablewrap">
            <table className="sg-table">
              <thead>
                <tr>
                  <th>Subject</th>
                  <th>Status</th>
                  <th>Last activity</th>
                  <th aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {shown.length === 0 ? (
                  <tr>
                    <td colSpan={4}>
                      <div className="sg-empty" data-testid="agreements-empty">
                        <div className="sg-empty__t">{empty.title}</div>
                        {empty.body}
                      </div>
                    </td>
                  </tr>
                ) : null}
                {shown.map((row) => (
                  <tr key={row.key} data-testid={`agreement-row-${row.key}`}>
                    <td>
                      {row.kind === 'sent' ? (
                        <Link
                          to={`${base}/envelopes/${row.item.id}${row.item.status === 'DRAFT' && senderActionsOf(row.item).edit ? '/edit?step=1' : ''}`}
                          style={{ color: 'var(--ink)', fontWeight: 600 }}
                        >
                          {row.subject}
                        </Link>
                      ) : (
                        <strong>{row.subject}</strong>
                      )}
                      {row.kind === 'received' ? (
                        <span className="sg-tag sg-tag--grey" style={{ marginLeft: 8 }} data-testid={`received-tag-${row.key}`}>
                          Received
                        </span>
                      ) : row.kind === 'sent' && sourceLabel(row.item.source_application) !== null ? (
                        <span className="sg-tag sg-tag--blue" style={{ marginLeft: 8 }}>
                          {sourceLabel(row.item.source_application)}
                        </span>
                      ) : null}
                      <div className="sg-muted" style={{ fontSize: 13 }} data-testid={`agreement-line-${row.key}`}>
                        {secondaryLine(row)}
                      </div>
                    </td>
                    <td>
                      {pill(row)} {row.kind === 'sent' ? <PurgeTag purge={row.item.purge} /> : null}
                    </td>
                    <td className="sg-muted">{rel(row.activityAt)}</td>
                    <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                      <div data-testid={`row-actions-${row.key}`} style={{ display: 'inline-flex', flexWrap: 'nowrap', alignItems: 'center', justifyContent: 'flex-end', gap: 8 }}>
                        {actionsFor(row)}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="sg-table__foot">
            <span data-testid="agreements-count">
              {shown.length} {shown.length === 1 ? 'agreement' : 'agreements'}
            </span>
          </div>
        </section>
      ) : null}
      <MoveToFolderDialog target={moving} onClose={() => setMoving(null)} onDone={() => setReload((n) => n + 1)} toast={toast} />
      <Dialog
        open={pending !== null}
        onOpenChange={(o) => {
          if (!o) {
            setPending(null);
            setActionError('');
          }
        }}
        title={pending?.action === 'delete-draft' ? 'Delete this draft?' : ENVELOPE_DELETE_COPY.delete_title}
        description={pending?.action === 'delete-draft' ? 'The draft and its documents are removed permanently. It was never sent, so no one else has a copy.' : ENVELOPE_DELETE_COPY.delete_body}
        size="sm"
        footer={
          <>
            <Btn onClick={() => setPending(null)}>Cancel</Btn>
            <Btn variant="danger" disabled={busy} onClick={() => void act()} data-testid="confirm-envelope-action">
              Delete
            </Btn>
          </>
        }
      >
        {pending !== null ? <strong>{pending.row.subject}</strong> : null}
        {actionError !== '' ? <ErrorBox>{actionError}</ErrorBox> : null}
      </Dialog>
    </div>
  );
}
