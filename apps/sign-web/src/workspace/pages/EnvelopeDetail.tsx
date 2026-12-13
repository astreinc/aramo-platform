import { useCallback, useEffect, useState } from 'react';
import { Link, Navigate, useNavigate, useParams } from 'react-router-dom';
import { ApiError, Dialog } from '@aramo/fe-foundation';
import {
  AUTO_REMINDER_COPY,
  SIGNABLE_ENVELOPE_STATUSES,
  VOID_REASON_COPY,
  CORRECTION_HEARTBEAT_SECONDS,
  ENVELOPE_CHANGED,
  ENVELOPE_DELETE_COPY,
  PURGE_COPY,
  VOID_REASON_MAX,
  autoReminderStatusLine,
  canSetAutoReminders,
  deleteBlockMessage,
  deleteBlockReason,
  envelopeStatusDisplay,
  isRemovedRecipient,
  nextReminderAt,
  purgeBannerLine,
  purgeConfirmed,
  remindableNow,
  senderActionsOf,
  voidReasonProblem,
  CORRECTION_ENDED_COPY,
  END_CORRECTION_COPY,
  mayEndCorrection,
} from '@aramo/sign-client';

import { PURGE_LEVELS, errorMessage, fetchSourcePdf, isReminderStale, nextSendTime, senderApi, sourceLabel, type EnvelopeDetail as Detail, type Evidence, type LedgerEvent, type PurgeLevel } from '../api';
import { Area, Avatar, Btn, COLORS, ErrorBox, Field, Icon, Loading, RecipientPill, Sel, StatusPill, TextIn, downloadBase64, eventDot, eventLabel, fmtDate, maskEmail, LinkBtn } from '../ui';
import { useWorkspace } from '../workspace';
import { MoveToFolderDialog, type FolderTarget } from '../folder-picker';

import { CloudExportButton } from './CloudStorage';
import { SharePointFiledLine } from './SharePoint';
import { CorrectRecipients } from './CorrectRecipients';

// Envelope detail (read-only). Client Rule Consolidation C3 — every action button shows only
// when the server's `actions` allows it (Send reminder, Void, Download documents and
// certificate, Delete, Purge, Cancel purge, Sign now); the per-signer Remind also needs the
// signer's own `can_remind`. Signing links are never shown — they exist only in each signer's
// email. A DRAFT the caller may edit routes back to the wizard.

/** UAT DEL-09 — why an open envelope has no working Delete (same words in the list). */
export const DELETE_WHEN_FINISHED = ENVELOPE_DELETE_COPY.delete_when_finished;

// W1 — the self-sign refusals: the shared refusal copy (@aramo/sign-client) keys them by reason.
export function selfSignRefusal(e: unknown): string {
  return errorMessage(e);
}

const OPEN: ReadonlySet<string> = new Set(SIGNABLE_ENVELOPE_STATUSES);

export function EnvelopeDetail() {
  const { id = '' } = useParams();
  const { base, ctx, refreshCounts, toast } = useWorkspace();
  const [env, setEnv] = useState<Detail | null>(null);
  const [events, setEvents] = useState<LedgerEvent[]>([]);
  const [evidence, setEvidence] = useState<Evidence | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [voidOpen, setVoidOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [voidError, setVoidError] = useState('');
  const navigate = useNavigate();
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [purgeOpen, setPurgeOpen] = useState(false);
  const [purgeLevel, setPurgeLevel] = useState<PurgeLevel>('DOCUMENTS');
  const [purgeTyped, setPurgeTyped] = useState('');
  const [actionError, setActionError] = useState('');
  // UAT SND-14 — the clock the reminder rule reads; moved on when the soonest cooldown ends.
  const [now, setNow] = useState(() => Date.now());
  // SIGN-FREE-PARITY-1 S7 — "Move to folder" (the user's own folders).
  const [moving, setMoving] = useState<FolderTarget | null>(null);
  // SIGN-CORRECT-1 — the recipient editor in correction mode replaces the page body while open.
  const [correcting, setCorrecting] = useState(false);
  // SIGN-CORRECT-1 A2 (D-1) — opening the editor pauses signing; the editor starts from the
  // envelope as of that moment. Someone else's live pause is refused with who holds it.
  const openCorrection = async () => {
    setActionError('');
    try {
      const d = await senderApi.startCorrection(id);
      setEnv(d);
      setCorrecting(true);
    } catch (e) {
      setActionError(errorMessage(e));
    }
  };
  // D-3 — a Sign admin / owner ends another person's pause.
  const endCorrection = async () => {
    setActionError('');
    try {
      setEnv(await senderApi.endCorrection(id));
      toast(CORRECTION_ENDED_COPY);
    } catch (e) {
      setActionError(errorMessage(e));
    }
  };

  const load = useCallback(() => {
    senderApi
      .detail(id)
      .then((d) => {
        setEnv(d);
        if (d.status === 'COMPLETED') {
          senderApi
            .evidence(id)
            .then(setEvidence)
            .catch(() => setEvidence(null));
        }
      })
      .catch((e: unknown) => setError(errorMessage(e)));
    senderApi
      .events(id)
      .then((r) => setEvents(r.items))
      .catch(() => setEvents([]));
  }, [id]);
  useEffect(load, [load]);
  // SIGN-CORRECT-1 A3-4 — while someone else's pause is shown, read the envelope again every tick so
  // the "until" time stays current and the notice goes away when the pause ends.
  const pauseShown = env !== null && env.correction != null && !correcting;
  useEffect(() => {
    if (!pauseShown) return undefined;
    const t = setInterval(load, CORRECTION_HEARTBEAT_SECONDS * 1000);
    return () => clearInterval(t);
  }, [pauseShown, load]);
  // UAT SND-14 (SND-A) — when a signer's reminder cooldown ends, read the rule again so Send
  // reminder (and that signer's Remind) is enabled at that time without a reload.
  const coolingSigners = env !== null && OPEN.has(env.status) ? env.recipients.filter((r) => remindableNow([r], now).length === 0) : [];
  const wakeAt = nextReminderAt(coolingSigners);
  useEffect(() => {
    if (wakeAt === null) return undefined;
    const t = setTimeout(() => setNow(Date.now()), Math.max(0, Date.parse(wakeAt) - Date.now()) + 250);
    return () => clearTimeout(t);
  }, [wakeAt]);

  if (error !== '' && env === null)
    return (
      <div className="sg-page">
        <ErrorBox>{error}</ErrorBox>
      </div>
    );
  if (env === null) return <Loading />;
  // LIST-STATUS-1 L-6a — the page's status and the SIGN-CORRECT-1 A2 notice: the shared display.
  const statusDisplay = envelopeStatusDisplay(env, (iso) => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }));
  // S-3 — an envelope another application sent (e.g. an ATS RTR) is managed there (the tag).
  const fromOtherApp = sourceLabel(env.source_application);
  // C1 / C3 — what the caller may do: the server's decision, never re-derived here.
  const actions = senderActionsOf(env);
  if (env.status === 'DRAFT' && actions.edit) return <Navigate to={`${base}/envelopes/${env.id}/edit?step=1`} replace />;

  // SIGN-CORRECT-1 — a removed recipient is listed under "Removed", never as someone who signs.
  const recipients = env.recipients.filter((r) => !isRemovedRecipient(r));
  const corrections = env.corrections ?? [];
  const removed = corrections.filter((c) => c.operation === 'REMOVED');
  const signed = recipients.filter((r) => r.status === 'SIGNED').length;
  // Retention and Purge — the backend enforces who may delete, purge or cancel a purge.
  const purge = env.purge ?? null;
  const purged = purge?.state === 'EXECUTED';
  const canDelete = actions.delete;
  // WEB-DELETED-1 A2 (UAT DEL-05 / DEL-09) — why Delete is not offered (the shared rule).
  const deleteBlock = deleteBlockReason(env, actions);
  const live = OPEN.has(env.status);
  // UAT SND-14 (SND-2) — @aramo/sign-client's rule (the app's): a signer can be reminded now only
  // when the server's can_remind is true AND reminder_available_at has passed. can_remind stays
  // true during the cooldown, and actions.remind does not include it (by design).
  const remindable = live ? remindableNow(env.recipients, now) : [];
  const nextReminder = live && remindable.length === 0 ? nextReminderAt(env.recipients) : null;

  const ordered = env.routing_mode === 'SEQUENTIAL';
  const next = ordered ? env.recipients.find((r) => r.id === env.next_signer_id) : undefined;
  // SIGN-FREE-PARITY-1 S4 — automatic reminders: the one status line (@aramo/sign-client), and the
  // switch for whoever may void (the same authority the server checks on PATCH …/reminders).
  const auto = live && env.auto_reminders !== undefined && canSetAutoReminders(env) ? env.auto_reminders : null;
  const autoLine = autoReminderStatusLine(auto, (iso) => fmtDate(iso, true));
  const toggleAutoReminders = async (enabled: boolean) => {
    setBusy(true);
    try {
      setEnv(await senderApi.setAutoReminders(env.id, enabled));
      toast(enabled ? AUTO_REMINDER_COPY.turned_on : AUTO_REMINDER_COPY.turned_off);
    } catch (e) {
      toast(errorMessage(e));
      if (isReminderStale(e)) load();
    } finally {
      setBusy(false);
    }
  };

  // Multi-Signer M-3a — remind one signer, or (no id) everyone who may sign now.
  const remind = async (signer?: { id: string; name: string }) => {
    setBusy(true);
    try {
      setEnv(await senderApi.remind(env.id, signer?.id));
      toast(signer !== undefined ? `Reminder sent to ${signer.name}` : ordered ? 'Reminder sent to the signer whose turn it is' : 'Reminder sent to everyone who hasn’t signed yet');
      load();
    } catch (e) {
      toast(errorMessage(e));
      // UAT SND-23 — changed elsewhere (e.g. voided on the app): show the latest version.
      // UAT SND-14 — a reminder limit (429) means this page missed a reminder sent elsewhere:
      // read the envelope again, so the button and the note follow the new cooldown.
      if (isReminderStale(e) || (e instanceof ApiError && e.status === 429)) load();
    } finally {
      setBusy(false);
    }
  };
  // Web Self-Signing directive W1 (M-A5 §4) — sign as the recipient assigned to the caller.
  // The server re-checks the binding, the verified account email and the turn.
  const signNow = async (signer: { id: string }) => {
    setBusy(true);
    try {
      const s = await senderApi.selfSignSession(env.id, signer.id);
      window.location.assign(`/s/${encodeURIComponent(s.token)}`);
    } catch (e) {
      toast(selfSignRefusal(e));
      setBusy(false);
    }
  };
  const doVoid = async () => {
    setVoidError('');
    const problem = voidReasonProblem(reason);
    if (problem !== null) {
      setVoidError(VOID_REASON_COPY[problem]);
      return;
    }
    setBusy(true);
    try {
      setEnv(await senderApi.void(env.id, reason.trim()));
      setVoidOpen(false);
      setReason('');
      refreshCounts();
      toast('Envelope voided');
      load();
    } catch (e) {
      setVoidError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const download = async () => {
    setBusy(true);
    try {
      const b = await senderApi.executed(env.id);
      for (const d of b.documents) downloadBase64(d.executed_base64, `${d.title} (signed).pdf`);
    } catch (e) {
      toast(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const certificate = async () => {
    setBusy(true);
    try {
      const b = await senderApi.executed(env.id);
      if (b.certificate === null) toast('The certificate is still being produced. Try again shortly.');
      else downloadBase64(b.certificate.certificate_base64, `${env.subject} — certificate.pdf`);
    } catch (e) {
      toast(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const runAction = async (fn: () => Promise<void>, done: string) => {
    setBusy(true);
    setActionError('');
    try {
      await fn();
      toast(done);
    } catch (e) {
      setActionError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const doDelete = () =>
    runAction(async () => {
      await senderApi.deleteEnvelope(env.id);
      setDeleteOpen(false);
      refreshCounts();
      navigate(`${base}/envelopes`);
    }, ENVELOPE_DELETE_COPY.deleted);
  const doPurge = () =>
    runAction(async () => {
      const { purge: queued } = await senderApi.queuePurge(env.id, purgeLevel);
      setEnv({ ...env, purge: queued });
      setPurgeOpen(false);
      setPurgeTyped('');
      load();
    }, PURGE_COPY.queued);
  const cancelPurge = () =>
    runAction(async () => {
      const { purge: dequeued } = await senderApi.dequeuePurge(env.id);
      setEnv({ ...env, purge: dequeued });
      load();
    }, PURGE_COPY.cancelled);
  const preview = async (docId: string) => {
    try {
      const bytes = await fetchSourcePdf(env.id, docId);
      const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
      window.open(url, '_blank', 'noopener');
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (e) {
      toast(errorMessage(e));
    }
  };

  return (
    <div className="sg-page sg-page--wide">
      <Link className="sg-back" to={`${base}/envelopes`}>
        <Icon name="back" size={14} /> Envelopes
      </Link>
      <div className="sg-pagehead" style={{ marginBottom: 4 }}>
        <h1 className="sg-h1">
          {env.subject}
          {fromOtherApp !== null ? (
            <span className="sg-tag sg-tag--blue" style={{ marginLeft: 10, verticalAlign: 'middle' }} data-testid="envelope-source">
              {fromOtherApp}
            </span>
          ) : null}
        </h1>
        <StatusPill status={statusDisplay.status} />
        <div className="sg-pagehead__end">
          {actions.download ? (
            <Btn variant="primary" onClick={() => void download()} disabled={busy} data-testid="download-executed">
              Download documents
            </Btn>
          ) : null}
          {actions.certificate ? (
            <Btn onClick={() => void certificate()} disabled={busy}>
              Download certificate
            </Btn>
          ) : null}
          {/* SIGN-FREE-PARITY-1 S6 — the signed copy to connected cloud storage (same rule as
              Download; shown only while the server offers a provider). */}
          {actions.download ? <CloudExportButton envelopeId={env.id} /> : null}
          {/* Org Microsoft SharePoint Phase 3 R-7 — "Filed in SharePoint · Open" (only when filed). */}
          {actions.download ? <SharePointFiledLine envelopeId={env.id} /> : null}
          {actions.remind ? (
            <Btn onClick={() => void remind()} disabled={busy || remindable.length === 0} data-testid="send-reminder">
              Send reminder
            </Btn>
          ) : null}
          {/* UAT SND-14 — while no signer can be reminded now, say when the next can go (the app's words). */}
          {actions.remind && nextReminder !== null ? (
            <span className="sg-help" role="status" data-testid="remind-cooling" style={{ alignSelf: 'center' }}>
              You can send another reminder at {nextSendTime(nextReminder)}.
            </span>
          ) : null}
          {/* SIGN-CORRECT-1 — shown only when the server's actions.correct allows it. */}
          {actions.correct && !correcting ? (
            <Btn onClick={() => void openCorrection()} disabled={busy} data-testid="correct-recipients-open">
              Correct recipients
            </Btn>
          ) : null}
          {actions.void ? (
            <Btn variant="danger" onClick={() => setVoidOpen(true)} disabled={busy} data-testid="void-envelope">
              Void envelope
            </Btn>
          ) : null}
          {actions.purge ? (
            <Btn variant="danger" onClick={() => setPurgeOpen(true)} disabled={busy} data-testid="purge-envelope">
              Purge…
            </Btn>
          ) : null}
          <Btn onClick={() => setMoving({ kind: 'sender', id: env.id, subject: env.subject, folder_id: env.folder_id ?? null })} disabled={busy} data-testid="move-to-folder">
            <Icon name="folder" size={14} /> Move to folder
          </Btn>
          {canDelete ? (
            <Btn onClick={() => setDeleteOpen(true)} disabled={busy} data-testid="delete-envelope">
              <Icon name="trash" size={14} /> Delete
            </Btn>
          ) : null}
          {/* UAT DEL-09 / DEL-05 — an open envelope, or one another application manages, can't be
              deleted here. Say why instead of hiding the action. */}
          {deleteBlock !== null ? (
            <Btn disabled title={deleteBlockMessage(deleteBlock, env.source_application)} aria-describedby="delete-when-finished" data-testid="delete-envelope-disabled">
              <Icon name="trash" size={14} /> Delete
            </Btn>
          ) : null}
        </div>
      </div>
      {deleteBlock !== null ? (
        <p id="delete-when-finished" className="sg-help" style={{ marginTop: 0, textAlign: 'right' }} data-testid="delete-when-finished">
          {deleteBlockMessage(deleteBlock, env.source_application)}
        </p>
      ) : null}
      {purge !== null && purge.state !== 'DEQUEUED' ? (
        <div className={purged ? 'sg-note' : 'sg-note sg-note--warn'} style={{ marginBottom: 14 }} data-testid="purge-banner" role="status">
          <span>{purgeBannerLine(purge, (iso) => fmtDate(iso, true))}</span>
          {actions.dequeue_purge ? (
            <LinkBtn disabled={busy} onClick={() => void cancelPurge()} data-testid="cancel-purge" style={{ marginLeft: 'auto' }}>
              Cancel purge
            </LinkBtn>
          ) : null}
        </div>
      ) : null}
      {actionError !== '' && !deleteOpen && !purgeOpen ? <ErrorBox>{actionError}</ErrorBox> : null}
      <p className="sg-muted" style={{ marginTop: 0, marginBottom: 18 }} data-testid="envelope-meta">
        <span className="sg-mono">{env.id.slice(0, 8)}</span> · sent by {env.sender.name ?? 'a sender'} · created {fmtDate(env.created_at)}
        {env.sent_at !== null ? ` · sent ${fmtDate(env.sent_at, true)}` : ''}
        {/* Client Rule Consolidation C0-1 — the envelope's own expiry is envelope_expires_at;
            expires_at is only the signing-link lifetime (sent_at + the link window). */}
        {env.envelope_expires_at != null && live ? ` · expires ${fmtDate(env.envelope_expires_at)}` : ''}
        {env.expires_at !== null && live ? ` · Signing link valid until ${fmtDate(env.expires_at)}` : ''}
        {env.completed_at !== null ? ` · completed ${fmtDate(env.completed_at, true)}` : ''}
      </p>
      {auto !== null && autoLine !== null ? (
        <p className="sg-muted" style={{ marginTop: -10, marginBottom: 18, display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }} data-testid="auto-reminders">
          <span role="status">{autoLine}</span>
          {actions.void ? (
            <LinkBtn disabled={busy} onClick={() => void toggleAutoReminders(!auto.enabled)} data-testid="auto-reminders-toggle">
              {auto.enabled ? AUTO_REMINDER_COPY.turn_off : AUTO_REMINDER_COPY.turn_on}
            </LinkBtn>
          ) : null}
        </p>
      ) : null}
      {/* SIGN-CORRECT-1 A2 — while someone is correcting, signing is paused: say who and until when;
          a Sign admin / owner may end it (D-3). */}
      {env.correction != null && !correcting ? (
        <p className="sg-note" role="status" data-testid="correction-paused" style={{ marginTop: -6, marginBottom: 18, display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <span>
            {statusDisplay.correctionNotice}
          </span>
          {mayEndCorrection(env.correction, ctx.permissions.manage_all) ? (
            <LinkBtn disabled={busy} onClick={() => void endCorrection()} data-testid="correction-end">
              {END_CORRECTION_COPY}
            </LinkBtn>
          ) : null}
        </p>
      ) : null}
      {correcting ? (
        <CorrectRecipients
          env={env}
          onCancel={() => {
            // SIGN-CORRECT-1 A2 — leaving without saving ends the pause.
            void senderApi.cancelCorrection(env.id).catch(() => undefined);
            setCorrecting(false);
            load();
          }}
          onPauseEnded={() => {
            setCorrecting(false);
            toast('Your edit pause ended. Start again to keep editing.');
            load();
          }}
          onCorrected={(d) => {
            setEnv(d);
            setCorrecting(false);
            toast('Recipients corrected');
            load();
          }}
          onStale={() => {
            setCorrecting(false);
            toast(ENVELOPE_CHANGED);
            load();
          }}
        />
      ) : (
      <div className="sg-grid sg-grid--main">
        <div className="sg-grid">
          <section className="sg-card">
            <div className="sg-card__head">
              Recipients
              <span className="sg-card__end sg-muted">
                {signed} of {recipients.length} signed
              </span>
            </div>
            {live && next !== undefined ? (
              <div className="sg-row__s" style={{ padding: '8px 16px' }} data-testid="next-signer">
                Signing in order · waiting for <strong>{next.name}</strong>
              </div>
            ) : null}
            {recipients.map((r, i) => (
              <div key={r.id} className="sg-row">
                <Avatar name={r.name} color={COLORS[i % COLORS.length]} />
                <div className="sg-row__main">
                  <div>
                    <strong>{r.name}</strong> <span className="sg-muted">· {r.email ?? 'No email'}</span>
                  </div>
                  <div className="sg-row__s">
                    {ordered ? `Signs ${i + 1} of ${recipients.length} · ` : ''}
                    {ordered && live && r.status !== 'SIGNED' && r.id !== env.next_signer_id ? 'Waiting for earlier signers · ' : ''}Needs to sign · Secure link
                    {r.signed_at !== null ? ` · signed ${fmtDate(r.signed_at, true)}` : ''}
                    {r.declined_at !== null ? ` · declined ${fmtDate(r.declined_at, true)}` : ''}
                  </div>
                  {r.decline_reason !== null ? <div className="sg-row__s">“{r.decline_reason}”</div> : null}
                </div>
                {actions.sign && r.assigned_to_me === true && r.can_remind === true ? (
                  <Btn variant="primary" size="sm" disabled={busy} onClick={() => void signNow(r)} data-testid={`sign-now-${r.id}`}>
                    Sign now
                  </Btn>
                ) : null}
                {actions.remind && r.can_remind === true ? (
                  <LinkBtn disabled={busy || !remindable.includes(r)} onClick={() => void remind(r)} data-testid={`remind-${r.id}`}>
                    Remind
                  </LinkBtn>
                ) : null}
                <RecipientPill status={r.status} />
              </div>
            ))}
            {removed.map((c) => (
              <div key={`removed-${c.signer_id}`} className="sg-row" data-testid={`removed-${c.signer_id}`}>
                <Avatar name={c.from_name ?? '?'} />
                <div className="sg-row__main">
                  <div>
                    <strong style={{ textDecoration: 'line-through' }}>{c.from_name ?? 'Recipient'}</strong> <span className="sg-muted">· {c.from_email ?? 'No email'}</span>
                  </div>
                  <div className="sg-row__s">Removed by the sender · {fmtDate(c.corrected_at, true)}</div>
                </div>
                <RecipientPill status="REMOVED" />
              </div>
            ))}
          </section>
          <section className="sg-card">
            <div className="sg-card__head">Documents</div>
            {env.documents.map((d) => (
              <div key={d.id} className="sg-docrow">
                <span className="sg-docicon" aria-hidden="true" />
                <div className="sg-row__main">
                  <div className="sg-row__t">{d.title}</div>
                  <div className="sg-row__s">
                    {d.field_count} field{d.field_count === 1 ? '' : 's'}
                  </div>
                </div>
                {purged ? (
                  <span className="sg-muted" data-testid="document-purged">
                    Purged
                  </span>
                ) : (
                  <Btn variant="ghost" size="sm" style={{ color: 'var(--accent)' }} onClick={() => void preview(d.id)}>
                    Preview
                  </Btn>
                )}
              </div>
            ))}
          </section>
          {env.status === 'COMPLETED' ? (
            <section className="sg-card sg-cert" data-testid="certificate-card">
              <div className="sg-card__head">
                Certificate of completion
                <span className="sg-card__end sg-mono sg-faint">{env.id.slice(0, 8)}</span>
              </div>
              <div className="sg-card__body">
                <div className="sg-muted" style={{ marginBottom: 10 }}>
                  Completed {fmtDate(env.completed_at, true)} · {env.documents.length} document{env.documents.length === 1 ? '' : 's'} · {recipients.length} signer
                  {recipients.length === 1 ? '' : 's'}
                </div>
                {recipients.map((r) => (
                  <div key={r.id} className="sg-settings-row" style={{ alignItems: 'flex-start' }}>
                    <div style={{ flex: 1 }}>
                      <strong>{r.name}</strong> <span className="sg-muted">{r.email === null ? 'No email' : maskEmail(r.email)}</span>
                      <div className="sg-muted" style={{ fontSize: 12.5 }}>
                        Signed {fmtDate(r.signed_at, true)} · Secure link
                      </div>
                    </div>
                  </div>
                ))}
                {evidence !== null ? (
                  <div className="sg-help" style={{ marginTop: 10 }} data-testid="evidence-chain">
                    {/* UAT CMP-05 — the value printed on the certificate, in full (the chain keeps
                        growing after completion, so its current hash differs). */}
                    Event-chain hash{' '}
                    <span className="sg-mono" style={{ wordBreak: 'break-all' }} data-testid="evidence-chain-hash">
                      {evidence.certificate_event_chain_hash ?? evidence.event_chain_hash}
                    </span>{' '}
                    <LinkBtn
                      onClick={() =>
                        void navigator.clipboard
                          ?.writeText(evidence.certificate_event_chain_hash ?? evidence.event_chain_hash)
                          .then(() => toast('Copied'), () => undefined)
                      }
                      data-testid="evidence-chain-copy"
                    >
                      Copy
                    </LinkBtn>
                    {' · '}signed with {evidence.signature_algorithm}.{' '}
                    {evidence.certificate_event_chain_hash ? 'This is the hash printed on the certificate. ' : null}The full certificate is in the downloadable PDF.
                  </div>
                ) : null}
              </div>
            </section>
          ) : null}
        </div>
        <div className="sg-grid">
          <section className="sg-card">
            <div className="sg-card__body">
              <div style={{ fontWeight: 600, marginBottom: 8 }}>Settings</div>
              <div className="sg-grid" style={{ gridTemplateColumns: '120px 1fr', gap: 6 }}>
                <span className="sg-muted">Signing order</span>
                <span data-testid="routing-mode">{ordered ? 'In order' : 'Any order'}</span>
                <span className="sg-muted">Signing window</span>
                <span>{env.signing_window_days} days</span>
                <span className="sg-muted">Reminders</span>
                <span>Sent from this page</span>
              </div>
            </div>
          </section>
          {corrections.length > 0 ? (
            <section className="sg-card" data-testid="corrections-history">
              <div className="sg-card__head">Recipient changes</div>
              {corrections.map((c, i) => (
                <div key={`${c.signer_id}-${i}`} className="sg-row" style={{ alignItems: 'flex-start' }} data-testid="correction-row">
                  <div className="sg-row__main">
                    <div style={{ fontWeight: 600 }}>
                      {c.operation === 'CHANGED' ? `${c.from_name ?? 'Recipient'} → ${c.to_name ?? 'Recipient'}` : c.operation === 'ADDED' ? `Added ${c.to_name ?? 'a recipient'}` : `Removed ${c.from_name ?? 'a recipient'}`}
                    </div>
                    <div className="sg-row__s">{fmtDate(c.corrected_at, true)}</div>
                  </div>
                </div>
              ))}
            </section>
          ) : null}
          <section className="sg-card">
            <div className="sg-card__head">
              Activity
              <Link className="sg-card__end" to={`${base}/envelopes/${env.id}/activity`}>
                Full timeline
              </Link>
            </div>
            {[...events]
              .reverse()
              .slice(0, 5)
              .map((e) => (
                <div key={e.id} className="sg-row" style={{ alignItems: 'flex-start' }}>
                  <span className="sg-swatch" style={{ background: eventDot(e.event_type), marginTop: 7 }} />
                  <div className="sg-row__main">
                    <div style={{ fontWeight: 600 }}>{eventLabel(e.event_type, e.detail)}</div>
                    <div className="sg-row__s">
                      {e.actor} · {fmtDate(e.occurred_at, true)}
                    </div>
                  </div>
                </div>
              ))}
          </section>
        </div>
      </div>
      )}
      <MoveToFolderDialog target={moving} onClose={() => setMoving(null)} onDone={load} toast={toast} />
      <Dialog
        open={voidOpen}
        onOpenChange={(o) => {
          setVoidOpen(o);
          if (!o) setVoidError('');
        }}
        title="Void this envelope?"
        description="Recipients can no longer sign. This can’t be undone."
        size="sm"
        footer={
          <>
            <Btn onClick={() => setVoidOpen(false)}>Keep envelope</Btn>
            <Btn variant="danger" onClick={() => void doVoid()} disabled={busy} data-testid="confirm-void">
              Void envelope
            </Btn>
          </>
        }
      >
        <Field label="Reason (required)" htmlFor="void-reason">
          <Area id="void-reason" rows={3} value={reason} maxLength={VOID_REASON_MAX} onChange={(e) => setReason(e.target.value)} />
        </Field>
        {voidError !== '' ? <ErrorBox>{voidError}</ErrorBox> : null}
      </Dialog>
      <Dialog
        open={deleteOpen}
        onOpenChange={(o) => {
          setDeleteOpen(o);
          if (!o) setActionError('');
        }}
        title={ENVELOPE_DELETE_COPY.delete_title}
        description={ENVELOPE_DELETE_COPY.delete_body}
        size="sm"
        footer={
          <>
            <Btn onClick={() => setDeleteOpen(false)}>Cancel</Btn>
            <Btn variant="danger" onClick={() => void doDelete()} disabled={busy} data-testid="confirm-delete">
              Delete
            </Btn>
          </>
        }
      >
        {actionError !== '' ? <ErrorBox>{actionError}</ErrorBox> : null}
      </Dialog>
      <Dialog
        open={purgeOpen}
        onOpenChange={(o) => {
          setPurgeOpen(o);
          if (!o) {
            setActionError('');
            setPurgeTyped('');
          }
        }}
        title={PURGE_COPY.title}
        description={PURGE_COPY.body}
        size="sm"
        footer={
          <>
            <Btn onClick={() => setPurgeOpen(false)}>Cancel</Btn>
            <Btn variant="danger" onClick={() => void doPurge()} disabled={busy || !purgeConfirmed(purgeTyped)} data-testid="confirm-purge">
              Queue purge
            </Btn>
          </>
        }
      >
        <div className="sg-grid" style={{ gap: 12 }}>
          <Field label={PURGE_COPY.level_label} htmlFor="purge-level" help={PURGE_LEVELS.find((l) => l.key === purgeLevel)?.help}>
            <Sel id="purge-level" value={purgeLevel} onChange={(e) => setPurgeLevel(e.target.value as PurgeLevel)}>
              {PURGE_LEVELS.map((l) => (
                <option key={l.key} value={l.key}>
                  {l.label}
                </option>
              ))}
            </Sel>
          </Field>
          <Field label={PURGE_COPY.confirm_label} htmlFor="purge-confirm">
            <TextIn id="purge-confirm" value={purgeTyped} autoComplete="off" onChange={(e) => setPurgeTyped(e.target.value)} />
          </Field>
          {actionError !== '' ? <ErrorBox>{actionError}</ErrorBox> : null}
        </div>
      </Dialog>
    </div>
  );
}

export function EnvelopeActivity() {
  const { id = '' } = useParams();
  const { base } = useWorkspace();
  const [env, setEnv] = useState<Detail | null>(null);
  const [events, setEvents] = useState<LedgerEvent[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    senderApi
      .detail(id)
      .then(setEnv)
      .catch((e: unknown) => setError(errorMessage(e)));
    senderApi
      .events(id)
      .then((r) => setEvents(r.items))
      .catch((e: unknown) => setError(errorMessage(e)));
  }, [id]);
  return (
    <div className="sg-page">
      <Link className="sg-back" to={`${base}/envelopes/${id}`}>
        <Icon name="back" size={14} /> {env?.subject ?? 'Envelope'}
      </Link>
      <h1 className="sg-h1" style={{ marginBottom: 14 }}>
        Activity
      </h1>
      {error !== '' ? <ErrorBox>{error}</ErrorBox> : null}
      {events === null && error === '' ? <Loading /> : null}
      {events !== null ? <Timeline events={[...events].reverse()} /> : null}
    </div>
  );
}

export function Timeline({ events, envelopeLinks = false }: { events: LedgerEvent[]; envelopeLinks?: boolean }) {
  const { base } = useWorkspace();
  if (events.length === 0) return <div className="sg-card sg-empty">No activity yet.</div>;
  return (
    <section className="sg-card">
      {events.map((e) => (
        <div key={e.id} className="sg-row" style={{ alignItems: 'flex-start' }} data-testid="ledger-row">
          <span className="sg-mono sg-muted" style={{ width: 150, flex: 'none', fontSize: 12.5 }}>
            {fmtDate(e.occurred_at, true)}
          </span>
          <span className="sg-swatch" style={{ background: eventDot(e.event_type), marginTop: 7 }} />
          <div className="sg-row__main">
            <div style={{ fontWeight: 600 }}>{eventLabel(e.event_type, e.detail)}</div>
            <div className="sg-row__s">
              {e.actor}
              {envelopeLinks && e.envelope_id !== undefined ? (
                <>
                  {' · '}
                  <Link to={`${base}/envelopes/${e.envelope_id}`}>{e.envelope_subject}</Link>
                </>
              ) : null}
            </div>
          </div>
          <span className="sg-mono sg-faint" style={{ fontSize: 11.5 }} title="Ledger hash">
            {e.event_hash.slice(0, 4)}…{e.event_hash.slice(-2)}
          </span>
        </div>
      ))}
    </section>
  );
}
