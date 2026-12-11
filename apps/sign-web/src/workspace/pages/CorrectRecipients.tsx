import { useEffect, useMemo, useRef, useState } from 'react';
import { ApiError } from '@aramo/fe-foundation';
import type { PlacedField } from '@aramo/field-placement-web';
import {
  CORRECTION_HEARTBEAT_SECONDS,
  CORRECTION_IDLE_WARNING_COPY,
  CORRECTION_KEEP_COPY,
  CORRECTION_REFUSAL_COPY,
  correctionHeartbeatDue,
  correctionIdleWarningDue,
  isRemovedRecipient,
  planCorrection,
  recipientMayBeCorrected,
  roleLabel,
  sendFeaturesOf,
  type CorrectionOperation,
  type CorrectionPlan,
  type CorrectionRefusalReason,
} from '@aramo/sign-client';

import { COPY_TIMING_LABEL, envelopeEtag, envelopeFieldToWire, errorMessage, MAX_COPY_RECIPIENTS, MAX_SIGNERS, senderApi, type CopyDelivery, type EnvelopeDetail, type Recipient, type RecipientKind } from '../api';
import { Btn, COLORS, ErrorBox, Field, Icon, LinkBtn, RecipientPill, Sel, TextIn } from '../ui';
import { useWorkspace } from '../workspace';

import { CorrectionFieldEditor } from './CorrectionFieldEditor';
import { toWire } from './PrepareEditor';

// SIGN-CORRECT-1 (LOCKED 6cb97ccd) §3 "Clients" + A1 (LOCKED 6bd04541) — "Correct recipients"
// on a sent envelope. The recipient cards in correction mode:
//   - a recipient who has acted (signed or declined) is read-only;
//   - a recipient who has not acted can get a new name / email, or be removed;
//   - new recipients are added after every existing one (signing or copy); no re-ordering.
// An added signing recipient then gets fields placed with the field editor (A1-2: theirs only,
// at least one signature). A summary of the changes comes before the "Correct" confirmation.
// The checks are @aramo/sign-client's planCorrection (the server runs the same rule under the
// envelope lock and decides); every refusal shows CORRECTION_REFUSAL_COPY.

type Step = 'recipients' | 'fields' | 'review';

interface ExistingRow {
  readonly r: Recipient;
  /** Not acted yet: the server's can_correct and the shared rule both allow it. */
  readonly editable: boolean;
  name: string;
  email: string;
  removed: boolean;
}

interface AddedRow {
  key: string;
  name: string;
  email: string;
  kind: RecipientKind;
  copy: CopyDelivery;
  witnessFor: string | null;
}

const signs = (k: RecipientKind) => k !== 'RECEIVES_COPY';
const sameEmail = (a: string | null, b: string | null) => (a ?? '').trim().toLowerCase() === (b ?? '').trim().toLowerCase();
const clean = (s: string) => s.trim().replace(/\s+/g, ' ');

/** A recipient may be changed or removed: not acted (the shared rule) and the server agrees. */
export function correctable(r: Recipient): boolean {
  return recipientMayBeCorrected(r) && r.can_correct !== false;
}

/** The plain words for a refused correction (the one shared copy). */
export function correctionRefusalText(reason: string | null | undefined, fallback: string): string {
  return reason != null && reason in CORRECTION_REFUSAL_COPY ? CORRECTION_REFUSAL_COPY[reason as CorrectionRefusalReason] : fallback;
}

export function CorrectRecipients({
  env,
  onCorrected,
  onStale,
  onCancel,
  onPauseEnded,
}: {
  env: EnvelopeDetail;
  onCorrected: (d: EnvelopeDetail) => void;
  onStale: () => void;
  onCancel: () => void;
  /** SIGN-CORRECT-1 A2 — the pause ended while editing (timed out or ended by an admin). */
  onPauseEnded?: () => void;
}) {
  // SIGN-CORRECT-1 A2 + A3 (LOCKED eeefb38c) — the pause is held by the sender's ACTIVITY in the
  // editor, not by the tab being open: each tick sends a heartbeat only after activity (the shared
  // rule), so an idle editor lets the pause end 15 minutes after the last activity. At 13 idle
  // minutes the editor warns; "Keep correcting" counts as activity. A pause that has ended closes
  // the editor. The callback is read through a ref so re-renders never restart the timer.
  const pauseEnded = useRef(onPauseEnded);
  pauseEnded.current = onPauseEnded;
  const lastActivity = useRef(Date.now());
  const lastBeat = useRef(Date.now());
  const [idleWarning, setIdleWarning] = useState(false);
  const touch = () => {
    lastActivity.current = Date.now();
    setIdleWarning(false);
  };
  useEffect(() => {
    const beat = window.setInterval(() => {
      const now = Date.now();
      setIdleWarning(correctionIdleWarningDue(lastActivity.current, now));
      if (!correctionHeartbeatDue(lastActivity.current, lastBeat.current)) return;
      lastBeat.current = now;
      senderApi.heartbeatCorrection(env.id).catch((e: unknown) => {
        if (e instanceof ApiError && e.details?.['reason'] === 'correction_pause_ended') pauseEnded.current?.();
      });
    }, CORRECTION_HEARTBEAT_SECONDS * 1000);
    return () => window.clearInterval(beat);
  }, [env.id]);
  const { ctx } = useWorkspace();
  const witnessOn = sendFeaturesOf(ctx).witness;
  const live = env.recipients.filter((r) => !isRemovedRecipient(r));
  const [rows, setRows] = useState<ExistingRow[]>(() => live.map((r) => ({ r, editable: correctable(r), name: r.name, email: r.email ?? '', removed: false })));
  const [added, setAdded] = useState<AddedRow[]>([]);
  const [placed, setPlaced] = useState<readonly PlacedField[]>([]);
  const [step, setStep] = useState<Step>('recipients');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const keyGen = useRef(0);

  const upd = (id: string, patch: Partial<ExistingRow>) => setRows((l) => l.map((x) => (x.r.id === id ? { ...x, ...patch } : x)));
  const updAdded = (key: string, patch: Partial<AddedRow>) => setAdded((l) => l.map((x) => (x.key === key ? { ...x, ...patch } : x)));
  const addRow = (kind: RecipientKind) => {
    setError('');
    setAdded((l) => [...l, { key: `new-${(keyGen.current += 1)}`, name: '', email: '', kind, copy: 'ON_COMPLETION', witnessFor: null }]);
  };
  const removeAdded = (key: string) => {
    setAdded((l) => l.filter((x) => x.key !== key));
    setPlaced((f) => f.filter((x) => x.assignee !== key));
  };

  // Each added signing recipient's fields, in the draft field shape without signer_id (A1).
  const fieldsOf = (key: string) =>
    toWire(
      placed.filter((f) => f.assignee === key),
      new Map(),
    ).map((f) => {
      const wire = envelopeFieldToWire(f);
      delete wire['signer_id'];
      return wire as { field_type: string } & Record<string, unknown>;
    });

  // The operations, in order: changes and removals of existing recipients, then additions.
  // `withFields` false: a signing addition counts as having its signature (the next step places it).
  const operationsOf = (withFields: boolean): CorrectionOperation[] => {
    const ops: CorrectionOperation[] = [];
    for (const x of rows) {
      if (!x.editable) continue;
      if (x.removed) {
        ops.push({ op: 'remove', signer_id: x.r.id });
        continue;
      }
      const name = clean(x.name);
      const email = x.email.trim() === '' ? null : x.email.trim();
      const nameChanged = name !== x.r.name;
      const emailChanged = !sameEmail(email, x.r.email);
      if (nameChanged || emailChanged) ops.push({ op: 'change', signer_id: x.r.id, ...(nameChanged ? { name } : {}), ...(emailChanged ? { email } : {}) });
    }
    for (const a of added) {
      ops.push({
        op: 'add',
        recipient: {
          name: clean(a.name),
          email: a.email.trim() === '' ? null : a.email.trim(),
          recipient_kind: a.kind,
          ...(a.kind === 'RECEIVES_COPY' ? { copy_delivery: a.copy } : {}),
          ...(a.kind === 'WITNESS' ? { witness_for_signer_id: a.witnessFor } : {}),
          ...(signs(a.kind) ? { fields: withFields ? fieldsOf(a.key) : [{ field_type: 'SIGNATURE' }] } : {}),
        },
      });
    }
    return ops;
  };

  const check = (withFields: boolean): CorrectionPlan | null => {
    const result = planCorrection(
      { status: env.status, envelope_mode: env.mode === 'self' ? 'SELF' : null },
      live.map((r) => ({ id: r.id, name: r.name, email: r.email, status: r.status, signing_order: r.signing_order, recipient_kind: r.recipient_kind ?? null, witness_for_signer_id: r.witness_for_signer_id ?? null })),
      operationsOf(withFields),
    );
    if ('refusal' in result) {
      setError(CORRECTION_REFUSAL_COPY[result.refusal.reason]);
      return null;
    }
    setError('');
    return result.plan;
  };

  const signingAdded = added.filter((a) => signs(a.kind));
  const assignees = useMemo(
    () => signingAdded.map((a) => ({ id: a.key, label: clean(a.name) || a.email.trim() || 'New signer', color: COLORS[(live.length + added.indexOf(a)) % COLORS.length] ?? '#2447D8' })),
    // The names shown in the field editor.
    [added, live.length],
  );

  const fromRecipients = () => {
    if (check(false) === null) return;
    setStep(signingAdded.length > 0 ? 'fields' : 'review');
  };
  const fromFields = () => {
    if (check(true) === null) return;
    setStep('review');
  };
  const plan = step === 'review' ? planCorrection(
    { status: env.status, envelope_mode: env.mode === 'self' ? 'SELF' : null },
    live.map((r) => ({ id: r.id, name: r.name, email: r.email, status: r.status, signing_order: r.signing_order, recipient_kind: r.recipient_kind ?? null, witness_for_signer_id: r.witness_for_signer_id ?? null })),
    operationsOf(true),
  ) : null;
  const summary = plan !== null && 'plan' in plan ? plan.plan : null;

  const submit = async () => {
    setBusy(true);
    setError('');
    try {
      onCorrected(await senderApi.correct(env.id, envelopeEtag(env), operationsOf(true)));
    } catch (e) {
      // 412 — the envelope changed since it was read: say so and show the latest version.
      if (e instanceof ApiError && e.status === 412) {
        onStale();
        return;
      }
      const reason = e instanceof ApiError ? e.details?.['reason'] : undefined;
      setError(correctionRefusalText(typeof reason === 'string' ? reason : null, errorMessage(e)));
    } finally {
      setBusy(false);
    }
  };

  const signerCount = rows.filter((x) => !x.removed && signs(x.r.recipient_kind ?? 'SIGNER')).length + signingAdded.length;
  const copyCount = rows.filter((x) => !x.removed && !signs(x.r.recipient_kind ?? 'SIGNER')).length + (added.length - signingAdded.length);
  // An added witness attests for a remaining signer on the envelope (planCorrection re-checks it).
  const witnessTargets = rows.filter((x) => !x.removed && (x.r.recipient_kind ?? 'SIGNER') === 'SIGNER');
  const nameOf = (id: string) => live.find((r) => r.id === id)?.name ?? '';
  const stepLabels: Array<[Step, string]> = [
    ['recipients', 'Recipients'],
    ...(signingAdded.length > 0 ? ([['fields', 'Fields for new signers']] as Array<[Step, string]>) : []),
    ['review', 'Review'],
  ];

  return (
    <section data-testid="correct-recipients" onKeyDown={touch} onPointerDown={touch} onInput={touch} onScroll={touch}>
      {idleWarning ? (
        <p className="sg-note" role="status" data-testid="correction-idle-warning" style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <span>{CORRECTION_IDLE_WARNING_COPY}</span>
          <LinkBtn onClick={touch} data-testid="correction-keep">
            {CORRECTION_KEEP_COPY}
          </LinkBtn>
        </p>
      ) : null}
      <div className="sg-pagehead" style={{ marginBottom: 4 }}>
        <h2 className="sg-h1" style={{ fontSize: 20 }}>
          Correct recipients
        </h2>
      </div>
      <p className="sg-muted" style={{ marginTop: 0 }}>
        Change who signs before they act. People who have signed or declined stay as they are. Documents and existing fields don’t change.
      </p>
      <nav className="sg-steps" aria-label="Correct recipients steps">
        {stepLabels.map(([s, label], i) => (
          <span key={s} className={s === step ? 'sg-step sg-step--on' : 'sg-step'} aria-current={s === step ? 'step' : undefined}>
            <span className="sg-step__n">{i + 1}</span>
            {label}
          </span>
        ))}
      </nav>

      {step === 'recipients' ? (
        <div>
          {rows.map((x, i) => (
            <section key={x.r.id} className="sg-card sg-recipient" style={{ borderLeftColor: COLORS[i % COLORS.length], marginBottom: 12 }} data-testid={`correct-row-${x.r.id}`}>
              <div className="sg-card__body sg-grid" style={{ gap: 12 }}>
                {x.editable && !x.removed ? (
                  <div className="sg-grid" style={{ gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' }}>
                    <Field label="Name" htmlFor={`cn-${x.r.id}`}>
                      <TextIn id={`cn-${x.r.id}`} value={x.name} maxLength={200} onChange={(e) => upd(x.r.id, { name: e.target.value })} data-testid={`correct-name-${x.r.id}`} />
                    </Field>
                    <Field label="Email" htmlFor={`ce-${x.r.id}`}>
                      <TextIn id={`ce-${x.r.id}`} type="email" value={x.email} maxLength={254} onChange={(e) => upd(x.r.id, { email: e.target.value })} data-testid={`correct-email-${x.r.id}`} />
                    </Field>
                    <Field label="Role" htmlFor={`cr-${x.r.id}`}>
                      <TextIn id={`cr-${x.r.id}`} value={roleLabel(x.r.recipient_kind)} readOnly aria-readonly />
                    </Field>
                  </div>
                ) : (
                  <div className="sg-row" style={{ padding: 0 }} data-testid={`correct-readonly-${x.r.id}`}>
                    <div className="sg-row__main">
                      <div>
                        <strong style={x.removed ? { textDecoration: 'line-through' } : undefined}>{x.r.name}</strong> <span className="sg-muted">· {x.r.email ?? 'No email'}</span>
                      </div>
                      <div className="sg-row__s">
                        {roleLabel(x.r.recipient_kind)}
                        {x.removed ? ' · Will be removed' : x.editable ? '' : ` · ${CORRECTION_REFUSAL_COPY.recipient_has_acted}`}
                      </div>
                    </div>
                    <RecipientPill status={x.r.status} />
                  </div>
                )}
                {x.editable ? (
                  <div style={{ display: 'flex', gap: 12 }}>
                    {x.removed ? (
                      <LinkBtn onClick={() => upd(x.r.id, { removed: false })} data-testid={`correct-undo-${x.r.id}`}>
                        Keep this recipient
                      </LinkBtn>
                    ) : (
                      <LinkBtn bad onClick={() => upd(x.r.id, { removed: true })} data-testid={`correct-remove-${x.r.id}`}>
                        Remove
                      </LinkBtn>
                    )}
                  </div>
                ) : null}
              </div>
            </section>
          ))}
          {added.map((a, i) => (
            <section key={a.key} className="sg-card sg-recipient" style={{ borderLeftColor: COLORS[(rows.length + i) % COLORS.length], marginBottom: 12 }} data-testid="correct-added">
              <div className="sg-card__body sg-grid" style={{ gap: 12 }}>
                <div className="sg-grid" style={{ gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' }}>
                  <Field label="Name" htmlFor={`an-${a.key}`}>
                    <TextIn id={`an-${a.key}`} value={a.name} maxLength={200} onChange={(e) => updAdded(a.key, { name: e.target.value })} data-testid="added-name" />
                  </Field>
                  <Field label="Email" htmlFor={`ae-${a.key}`}>
                    <TextIn id={`ae-${a.key}`} type="email" value={a.email} maxLength={254} onChange={(e) => updAdded(a.key, { email: e.target.value })} data-testid="added-email" />
                  </Field>
                  <Field label="Role" htmlFor={`ar-${a.key}`}>
                    <Sel
                      id={`ar-${a.key}`}
                      value={a.kind}
                      onChange={(e) => {
                        const kind = e.target.value as RecipientKind;
                        updAdded(a.key, { kind, witnessFor: kind === 'WITNESS' ? (a.witnessFor ?? witnessTargets[0]?.r.id ?? null) : null });
                        if (!signs(kind)) setPlaced((f) => f.filter((x) => x.assignee !== a.key));
                      }}
                      data-testid="added-role"
                    >
                      <option value="SIGNER">{roleLabel('SIGNER')}</option>
                      <option value="RECEIVES_COPY">{roleLabel('RECEIVES_COPY')}</option>
                      {witnessOn || a.kind === 'WITNESS' ? <option value="WITNESS">{roleLabel('WITNESS')}</option> : null}
                    </Sel>
                  </Field>
                </div>
                {a.kind === 'WITNESS' ? (
                  <Field label="Witnesses" htmlFor={`aw-${a.key}`}>
                    <Sel id={`aw-${a.key}`} value={a.witnessFor ?? ''} onChange={(e) => updAdded(a.key, { witnessFor: e.target.value === '' ? null : e.target.value })}>
                      <option value="">Choose a signer</option>
                      {witnessTargets.map((x) => (
                        <option key={x.r.id} value={x.r.id}>
                          {x.r.name}
                        </option>
                      ))}
                    </Sel>
                  </Field>
                ) : null}
                {a.kind === 'RECEIVES_COPY' ? (
                  <Field label="Send the copy" htmlFor={`ac-${a.key}`}>
                    <Sel id={`ac-${a.key}`} value={a.copy} onChange={(e) => updAdded(a.key, { copy: e.target.value as CopyDelivery })}>
                      {(Object.keys(COPY_TIMING_LABEL) as CopyDelivery[]).map((k) => (
                        <option key={k} value={k}>
                          {COPY_TIMING_LABEL[k]}
                        </option>
                      ))}
                    </Sel>
                  </Field>
                ) : null}
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
                  <LinkBtn bad onClick={() => removeAdded(a.key)}>
                    Remove
                  </LinkBtn>
                  <span className="sg-faint" style={{ fontSize: 12.5 }}>
                    {signs(a.kind) ? 'New · signs after everyone already on the envelope · place their fields next' : 'New · receives a copy · no fields'}
                  </span>
                </div>
              </div>
            </section>
          ))}
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <Btn onClick={() => addRow('SIGNER')} disabled={signerCount >= MAX_SIGNERS} data-testid="correct-add-signer">
              + Add signer
            </Btn>
            <Btn onClick={() => addRow('RECEIVES_COPY')} disabled={copyCount >= MAX_COPY_RECIPIENTS} data-testid="correct-add-copy">
              + Add someone who receives a copy
            </Btn>
          </div>
        </div>
      ) : null}

      {step === 'fields' ? (
        <>
          <p className="sg-muted" data-testid="correction-fields-help">
            Place fields for each new signer, including at least one signature. Fields already on the envelope can’t be changed.
          </p>
          <CorrectionFieldEditor env={env} assignees={assignees} value={placed} onChange={setPlaced} />
        </>
      ) : null}

      {step === 'review' && summary !== null ? (
        <section className="sg-card" data-testid="correction-summary">
          <div className="sg-card__head">Review your changes</div>
          <div className="sg-card__body sg-grid" style={{ gap: 8 }}>
            {summary.changed.map((c) => {
              const was = live.find((r) => r.id === c.signer_id);
              return (
                <div key={c.signer_id} data-testid="summary-changed">
                  Change <strong>{was?.name}</strong> ({was?.email ?? 'no email'}) to <strong>{c.name}</strong> ({c.email ?? 'no email'})
                </div>
              );
            })}
            {summary.removed.map((id) => (
              <div key={id} data-testid="summary-removed">
                Remove <strong>{nameOf(id)}</strong>
              </div>
            ))}
            {summary.added.map((a, i) => (
              <div key={`${a.name}-${i}`} data-testid="summary-added">
                Add <strong>{a.name}</strong> ({a.email ?? 'no email'}) · {roleLabel(a.recipient_kind)}
                {signs(a.recipient_kind) ? ` · ${(a.fields ?? []).length} field${(a.fields ?? []).length === 1 ? '' : 's'}` : ''}
              </div>
            ))}
            <p className="sg-help" style={{ margin: '6px 0 0' }}>
              People you remove or replace are emailed that they no longer need to act. New people are invited when it’s their turn.
            </p>
          </div>
        </section>
      ) : null}

      {error !== '' ? <ErrorBox>{error}</ErrorBox> : null}

      <div className="sg-wizfoot">
        {step === 'recipients' ? (
          <Btn onClick={onCancel} disabled={busy} data-testid="correct-cancel">
            Cancel
          </Btn>
        ) : (
          <Btn
            onClick={() => {
              setError('');
              setStep(step === 'review' && signingAdded.length > 0 ? 'fields' : 'recipients');
            }}
            disabled={busy}
          >
            <Icon name="back" size={14} /> Back
          </Btn>
        )}
        {step === 'recipients' ? (
          <Btn variant="primary" onClick={fromRecipients} data-testid="correct-continue">
            Continue <Icon name="next" size={14} />
          </Btn>
        ) : null}
        {step === 'fields' ? (
          <Btn variant="primary" onClick={fromFields} data-testid="correct-fields-continue">
            Review <Icon name="next" size={14} />
          </Btn>
        ) : null}
        {step === 'review' ? (
          <Btn variant="primary" onClick={() => void submit()} disabled={busy || summary === null} data-testid="confirm-correct">
            {busy ? 'Correcting…' : 'Correct'}
          </Btn>
        ) : null}
      </div>
    </section>
  );
}
