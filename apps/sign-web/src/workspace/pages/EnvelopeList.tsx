import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Dialog } from '@aramo/fe-foundation';
import { DELETED_GROUPS_COPY, ENVELOPE_DELETE_COPY, SIGNABLE_ENVELOPE_STATUSES, deleteBlockMessage, deleteBlockReason, listSignRoute, senderActionsOf } from '@aramo/sign-client';

import { errorMessage, inboxApi, isInboxItemNotFound, senderApi, sourceLabel, type EnvelopeList as EnvelopeListData, type EnvelopeRow, type EnvelopeStatus } from '../api';
import { Btn, Check, ErrorBox, Icon, LinkBtn, Loading, PurgeTag, Sel, StatusPill, TextIn, fmtDate, rel } from '../ui';
import { useWorkspace } from '../workspace';
import { MoveToFolderDialog, type FolderTarget } from '../folder-picker';

import { ReceivedDeleted } from './ReceivedDeleted';

// Retention and Purge (DocuSign parity) — Delete moves a finished envelope to this
// organization's Deleted folder only (other parties keep theirs); Restore brings it back until
// a purge has run. Client Rule Consolidation C3 — every row action (Sign, Delete, Restore,
// Delete draft, open in the editor) shows only when the server's row `actions` allows it.
// A draft (never sent) is deleted outright with its documents, as on mobile; there is no
// Deleted folder copy to restore.
type PendingAction = 'delete' | 'restore' | 'delete-draft';

// Envelopes — tabs All / Drafts / Waiting for others / Completed / Declined /
// Voided / Expired (prototype), with a subject/recipient filter, a date range and
// a sort. Draft rows open the wizard; everything else opens the read-only detail.
//
// W2 (A3.5, Docusign semantics) — when the only step anyone can take now is the
// signed-in sender's own signature, the server sets `awaiting_you`; the row then reads
// "Waiting for you" (not "Waiting for others") and offers Sign. Sign opens the server's
// `my_inbox_item_id` through inbox signing; without one, the W1 "Sign now" for a
// recipient assigned to the sender, otherwise the "Waiting for me" inbox. The page
// derives no policy: Sign shows when the server's `actions.sign` is true.

const TABS: { key: string; label: string; statuses: EnvelopeStatus[] | null }[] = [
  { key: 'all', label: 'All', statuses: null },
  { key: 'drafts', label: 'Drafts', statuses: ['DRAFT'] },
  // C3 (audit row 1) — the open set from @aramo/sign-client's envelope lifecycle.
  { key: 'waiting', label: 'Waiting for others', statuses: [...SIGNABLE_ENVELOPE_STATUSES] as EnvelopeStatus[] },
  { key: 'completed', label: 'Completed', statuses: ['COMPLETED'] },
  { key: 'declined', label: 'Declined', statuses: ['DECLINED'] },
  { key: 'voided', label: 'Voided', statuses: ['VOIDED'] },
  { key: 'expired', label: 'Expired', statuses: ['EXPIRED'] },
  // M-A13 #13 — the dashboard's "Declined or expired" card.
  { key: 'follow_up', label: 'Declined or expired', statuses: ['DECLINED', 'EXPIRED'] },
];

// SIGN-FREE-PARITY-1 S7 — `folder` is 'deleted' (the Deleted folder) or one of the user's own
// folder ids; a user folder shows `title` and `headActions` (its rename / delete) and no tabs.
export function EnvelopeList({ folder, title, headActions }: { folder?: string; title?: string; headActions?: ReactNode } = {}) {
  const { ctx, base, toast, refreshCounts } = useWorkspace();
  const navigate = useNavigate();
  const deleted = folder === 'deleted';
  const userFolder = folder !== undefined && !deleted ? folder : undefined;
  const [moving, setMoving] = useState<FolderTarget | null>(null);
  const [params, setParams] = useSearchParams();
  const tab = !deleted && userFolder === undefined && TABS.some((t) => t.key === params.get('tab')) ? (params.get('tab') as string) : 'all';
  const [pending, setPending] = useState<{ row: EnvelopeRow; action: PendingAction } | null>(null);
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const [q, setQ] = useState(params.get('q') ?? '');
  const [days, setDays] = useState<number | undefined>(undefined);
  const [sort, setSort] = useState<'recent' | 'subject' | 'status'>('recent');
  const [data, setData] = useState<EnvelopeListData | null>(null);
  const [error, setError] = useState('');
  const [sel, setSel] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setQ(params.get('q') ?? '');
  }, [params]);

  useEffect(() => {
    let live = true;
    const t = setTimeout(() => {
      senderApi
        .list({ tab, q, ...(days !== undefined ? { days } : {}), ...(folder !== undefined ? { folder } : {}) })
        .then((d) => {
          if (live) {
            setData(d);
            setError('');
          }
        })
        .catch((e: unknown) => {
          if (live) setError(errorMessage(e));
        });
    }, 200);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [tab, q, days, folder, reload]);

  const act = useCallback(async () => {
    if (pending === null) return;
    setBusy(true);
    setActionError('');
    try {
      if (pending.action === 'delete') await senderApi.deleteEnvelope(pending.row.id);
      else if (pending.action === 'delete-draft') await senderApi.deleteDraft(pending.row.id);
      else await senderApi.restoreEnvelope(pending.row.id);
      toast(pending.action === 'delete' ? ENVELOPE_DELETE_COPY.deleted : pending.action === 'delete-draft' ? 'Draft deleted' : ENVELOPE_DELETE_COPY.restored);
      setPending(null);
      setReload((n) => n + 1);
      refreshCounts();
    } catch (e) {
      setActionError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }, [pending, toast, refreshCounts]);

  // WEB-DELETED-1 A1-1 (UAT DEL-03, web = app) — Restore acts at once (no prompt): it is undone by
  // deleting again. Delete keeps its prompt.
  const restoreNow = async (row: EnvelopeRow) => {
    setBusy(true);
    try {
      await senderApi.restoreEnvelope(row.id);
      toast(ENVELOPE_DELETE_COPY.restored);
      setReload((n) => n + 1);
      refreshCounts();
    } catch (e) {
      toast(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  // W2 — Sign from an envelope that is waiting for the sender. The server re-checks
  // everything (assignment, verified email, turn) when the session is issued.
  const signFromList = useCallback(
    async (row: EnvelopeRow) => {
      setBusy(true);
      try {
        // LIST-SELF-SIGN-1 — the shared rule (same as the app): a self-sign session first when the
        // server reports can_self_sign_now (an envelope from "Sign a document" has no live emailed
        // link, so the inbox path is refused there), else the user's inbox item.
        if (listSignRoute(row) === 'inbox' && row.my_inbox_item_id != null) {
          window.location.assign((await inboxApi.sign(row.my_inbox_item_id)).signing_url);
          return;
        }
        // A self-sign session; the server picks the recipient bound to the caller. Also the
        // fallback when the server's `actions.sign` named neither (it re-checks everything).
        const s = await senderApi.selfSignSession(row.id);
        window.location.assign(`/s/${encodeURIComponent(s.token)}`);
        return;
      } catch (e) {
        toast(errorMessage(e));
        // A changed or expired item: the inbox lists the latest ones.
        if (isInboxItemNotFound(e)) navigate(`${base}/inbox`);
        // Field-test batch 1 A2 SGN-3 — reload, so the row's actions are the server's current
        // answer (a Sign the server refused does not stay on screen).
        else setReload((n) => n + 1);
      } finally {
        setBusy(false);
      }
    },
    [base, navigate, toast],
  );

  const rows = useMemo(() => {
    const items = [...(data?.items ?? [])];
    if (sort === 'subject') items.sort((a, b) => a.subject.localeCompare(b.subject));
    if (sort === 'status') items.sort((a, b) => a.status.localeCompare(b.status));
    return items;
  }, [data, sort]);

  const count = (statuses: EnvelopeStatus[] | null): number => {
    const c = data?.counts ?? {};
    if (statuses === null) return Object.values(c).reduce((a, b) => a + (b ?? 0), 0);
    return statuses.reduce((a, s) => a + (c[s] ?? 0), 0);
  };
  const selected = Object.values(sel).filter(Boolean).length;

  return (
    <div className="sg-page sg-page--wide">
      <div className="sg-pagehead">
        <h1 className="sg-h1">{deleted ? 'Deleted' : (title ?? 'Envelopes')}</h1>
        {userFolder !== undefined ? <div className="sg-pagehead__end">{headActions}</div> : null}
        {ctx.can_send && !deleted && userFolder === undefined ? (
          <div className="sg-pagehead__end">
            <Link className="sg-btn sg-btn--primary" to={`${base}/envelopes/new`}>
              + New envelope
            </Link>
          </div>
        ) : null}
      </div>
      {deleted ? (
        <>
          {/* WEB-DELETED-1 WD-1 — two groups, as in the app: Sent by me, then Received. */}
          <h2 style={{ fontSize: 15, fontWeight: 600, margin: '0 0 6px' }} data-testid="deleted-sent-heading">
            {DELETED_GROUPS_COPY.sent_heading}
          </h2>
          <p className="sg-muted" style={{ marginTop: 0 }} data-testid="deleted-help">
            {ENVELOPE_DELETE_COPY.deleted_help}
          </p>
        </>
      ) : null}
      {userFolder !== undefined ? (
        <h2 style={{ fontSize: 15, fontWeight: 600, margin: '0 0 10px' }}>
          Sent
        </h2>
      ) : null}
      {/* UAT 2026-12-09 — Deleted and a user folder have no status tabs. They were only marked
          hidden, and .sg-tabs { display: flex } overrode that, so the tabs showed and led to the
          Envelopes page (an old ?tab= that maps to Completed). Not rendered at all now. */}
      {deleted || userFolder !== undefined ? null : (
      <nav className="sg-tabs" aria-label="Envelope status">
        {TABS.map((t) => (
          <Link
            key={t.key}
            className={t.key === tab ? 'sg-tab sg-tab--on' : 'sg-tab'}
            aria-current={t.key === tab ? 'page' : undefined}
            to={`${base}/envelopes${t.key === 'all' ? '' : `?tab=${t.key}`}`}
            onClick={() => setSel({})}
          >
            {t.label}
            <span className="sg-tab__n">{data === null ? '' : count(t.statuses)}</span>
          </Link>
        ))}
      </nav>
      )}
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 14 }}>
        <TextIn
          aria-label="Filter by subject or recipient"
          placeholder="Filter by subject or recipient"
          style={{ maxWidth: 260 }}
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            const next = new URLSearchParams(params);
            if (e.target.value === '') next.delete('q');
            else next.set('q', e.target.value);
            setParams(next, { replace: true });
          }}
        />
        <Sel aria-label="Date range" style={{ maxWidth: 140 }} value={days === undefined ? 'all' : String(days)} onChange={(e) => setDays(e.target.value === 'all' ? undefined : Number(e.target.value))}>
          <option value="all">Any date</option>
          <option value="7">Last 7 days</option>
          <option value="30">Last 30 days</option>
          <option value="90">Last 90 days</option>
        </Sel>
        <Sel aria-label="Sort" style={{ maxWidth: 160 }} value={sort} onChange={(e) => setSort(e.target.value as typeof sort)}>
          <option value="recent">Most recent</option>
          <option value="subject">Subject A–Z</option>
          <option value="status">Status</option>
        </Sel>
        {selected > 0 ? <span className="sg-muted" style={{ alignSelf: 'center' }}>{selected} selected</span> : null}
      </div>
      {error !== '' ? <ErrorBox>{error}</ErrorBox> : null}
      {data === null && error === '' ? <Loading /> : null}
      {data !== null ? (
        <section className="sg-card">
          <div className="sg-tablewrap">
            <table className="sg-table">
              <thead>
                <tr>
                  <th style={{ width: 36 }} aria-label="Select" />
                  <th>Subject</th>
                  <th>Recipients</th>
                  <th>Status</th>
                  <th>Last activity</th>
                  <th>Sent</th>
                  <th aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {rows.length === 0 ? (
                  <tr>
                    <td colSpan={7}>
                      <div className="sg-empty">
                        <div className="sg-empty__t">{deleted ? ENVELOPE_DELETE_COPY.deleted_empty : userFolder !== undefined ? 'No sent envelopes in this folder' : 'No envelopes here'}</div>
                        {q !== '' ? 'Try a different filter.' : null}
                      </div>
                    </td>
                  </tr>
                ) : null}
                {rows.map((e) => {
                  const actions = senderActionsOf(e);
                  return (
                  <tr key={e.id} data-testid={`envelope-row-${e.id}`}>
                    <td>
                      <Check aria-label={`Select ${e.subject}`} checked={sel[e.id] === true} onChange={(ev) => setSel((s) => ({ ...s, [e.id]: ev.target.checked }))} />
                    </td>
                    <td>
                      <Link
                        to={`${base}/envelopes/${e.id}${e.status === 'DRAFT' && actions.edit ? '/edit?step=1' : ''}`}
                        style={{ color: 'var(--ink)', fontWeight: 600 }}
                      >
                        {e.subject}
                      </Link>
                      {sourceLabel(e.source_application) !== null ? (
                        <span className="sg-tag sg-tag--blue" style={{ marginLeft: 8 }}>
                          {sourceLabel(e.source_application)}
                        </span>
                      ) : null}
                      <div className="sg-mono sg-faint" style={{ fontSize: 11.5 }}>
                        {e.id.slice(0, 8)}
                      </div>
                    </td>
                    <td className="sg-muted">{e.recipients.map((r) => r.name).join(', ') || '—'}</td>
                    <td>
                      {e.awaiting_you === true && !deleted ? (
                        <span className="sg-pill" style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }} data-testid={`awaiting-you-${e.id}`}>
                          Waiting for you
                        </span>
                      ) : (
                        <StatusPill status={e.status} />
                      )}{' '}
                      <PurgeTag purge={e.purge} />
                    </td>
                    <td className="sg-muted">{rel(e.last_activity_at)}</td>
                    <td className="sg-muted">{e.sent_at === null ? '—' : fmtDate(e.sent_at)}</td>
                    <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                      {/* Field-test batch 1 A2 SGN-1 — the row's actions sit in one row with a gap;
                          they never wrap under (or overlap) each other. */}
                      <div data-testid={`row-actions-${e.id}`} style={{ display: 'inline-flex', flexWrap: 'nowrap', alignItems: 'center', justifyContent: 'flex-end', gap: 8 }}>
                      {actions.sign && !deleted ? (
                        <Btn variant="primary" size="sm" disabled={busy} onClick={() => void signFromList(e)} data-testid={`sign-${e.id}`}>
                          Sign
                        </Btn>
                      ) : null}
                      {deleted && actions.restore ? (
                        <LinkBtn disabled={busy} onClick={() => void restoreNow(e)} data-testid={`restore-${e.id}`}>
                          Restore
                        </LinkBtn>
                      ) : null}
                      {/* SIGN-FREE-PARITY-1 S7 — into / out of one of the user's own folders. */}
                      {!deleted ? (
                        <LinkBtn
                          aria-label={`Move ${e.subject} to a folder`}
                          title="Move to folder"
                          onClick={() => setMoving({ kind: 'sender', id: e.id, subject: e.subject, folder_id: e.folder_id ?? null })}
                          data-testid={`move-to-folder-${e.id}`}
                        >
                          <Icon name="folder" />
                        </LinkBtn>
                      ) : null}
                      {!deleted && actions.delete ? (
                        <LinkBtn bad aria-label={`Delete ${e.subject}`} title="Delete" onClick={() => setPending({ row: e, action: 'delete' })} data-testid={`delete-${e.id}`}>
                          <Icon name="trash" />
                        </LinkBtn>
                      ) : null}
                      {!deleted && deleteBlockReason(e, actions) !== null ? (
                        // UAT DEL-09 / DEL-05 (WEB-DELETED-1 A2) — shown disabled with the reason, instead of hidden.
                        <LinkBtn disabled aria-label={`Delete ${e.subject}: ${deleteBlockMessage(deleteBlockReason(e, actions)!, e.source_application)}`} title={deleteBlockMessage(deleteBlockReason(e, actions)!, e.source_application)} data-testid={`delete-disabled-${e.id}`} style={{ opacity: 0.4, cursor: 'not-allowed' }}>
                          <Icon name="trash" />
                        </LinkBtn>
                      ) : null}
                      {!deleted && actions.delete_draft ? (
                        <LinkBtn bad aria-label={`Delete draft ${e.subject}`} title="Delete draft" onClick={() => setPending({ row: e, action: 'delete-draft' })} data-testid={`delete-draft-${e.id}`}>
                          <Icon name="trash" />
                        </LinkBtn>
                      ) : null}
                      </div>
                    </td>
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="sg-table__foot">
            <span>
              {/* WEB-DELETED-1 A1-2 — Deleted and user folders count what they show (the status counts
                  are the user's whole list, not the folder's). */}
              {deleted || userFolder !== undefined ? `${rows.length} envelope${rows.length === 1 ? '' : 's'}` : `${rows.length} of ${count(TABS.find((t) => t.key === tab)?.statuses ?? null)} envelopes`}
            </span>
            <span>Page 1 of 1</span>
          </div>
        </section>
      ) : null}
      {deleted ? <ReceivedDeleted toast={toast} /> : null}
      <MoveToFolderDialog target={moving} onClose={() => setMoving(null)} onDone={() => setReload((n) => n + 1)} toast={toast} />
      <Dialog
        open={pending !== null}
        onOpenChange={(o) => {
          if (!o) {
            setPending(null);
            setActionError('');
          }
        }}
        title={pending?.action === 'restore' ? ENVELOPE_DELETE_COPY.restore_title : pending?.action === 'delete-draft' ? 'Delete this draft?' : ENVELOPE_DELETE_COPY.delete_title}
        description={
          pending?.action === 'restore'
            ? ENVELOPE_DELETE_COPY.restore_body
            : pending?.action === 'delete-draft'
              ? 'The draft and its documents are removed permanently. It was never sent, so no one else has a copy.'
              : ENVELOPE_DELETE_COPY.delete_body
        }
        size="sm"
        footer={
          <>
            <Btn onClick={() => setPending(null)}>Cancel</Btn>
            <Btn variant={pending?.action === 'restore' ? 'primary' : 'danger'} disabled={busy} onClick={() => void act()} data-testid="confirm-envelope-action">
              {pending?.action === 'restore' ? 'Restore' : 'Delete'}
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
