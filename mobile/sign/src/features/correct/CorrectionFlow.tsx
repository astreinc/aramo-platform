// SIGN-CORRECT-1 (LOCKED 6cb97ccd) §3 "Clients" — App: "Correct recipients" on a sent envelope,
// the same flow as the web with the same shared rule and copy. + A1 (LOCKED 6bd04541).
//   1. Recipients  who has acted is read-only; a recipient who has not acted can get a new name
//                  or email, or be removed; new people are added after everyone already on the
//                  envelope (someone who signs, or someone who receives a copy); no re-ordering.
//   2. Fields      (only when a signer is added, A1-2) the field editor in correction mode: only
//                  the added signers' fields can be placed, every existing field is read-only,
//                  the documents can't change; each added signer needs a signature field (A1-1).
//   3. Confirm     a summary of the changes; "Correct" sends them (If-Match). A refusal shows the
//                  shared words (CORRECTION_REFUSAL_COPY); a 412 says the envelope changed.
// Every check before sending is @aramo/sign-client's planCorrection; the server re-checks it.
import type { CorrectionOperation } from '@aramo/sign-client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { refusalMessage } from '../../api/refusalMessages';
import { Button } from '../../components/Button';
import { Card } from '../../components/Card';
import { FieldEditor, type LoadedAsset, type LockedField } from '../editor/FieldEditor';
import type { EditorField } from '../editor/editorReducer';
import type { PageSize } from '../editor/geometry';
import { copiesOf, orderedRecipients } from '../inbox/envelopeActions';
import type { DetailWithEtag } from '../inbox/queries';
import type { DetailRecipient, SenderEnvelopeDetail } from '../inbox/types';
import { ErrorText, StepTitle, TextField } from '../send/ui';
import { useTheme } from '../../theme';
import type { CorrectOutcome } from './correctApi';
import {
  actedLine,
  addedSigners,
  buildOperations,
  correctionProblem,
  correctionSummary,
  fieldsFor,
  initialCorrectionDraft,
  mayCorrect,
  type AddedKind,
  type CorrectionDraft,
} from './correctionModel';

export const CORRECTION_FLOW_COPY = {
  intro: 'You can change, remove or add people who haven’t signed yet. Anyone who has signed or declined stays as they are.',
  addedNote: 'New people are added after everyone already on this envelope.',
  fieldsIntro: 'Place the fields for each person you added. Fields already on the document can’t be changed.',
  confirmNote: 'People you remove or replace are emailed that they no longer need to sign. New people are invited when it’s their turn.',
} as const;

// UAT correction (2026-12-07, SIGN-CORRECT-1) — these boxes hold OTHER people's names and emails.
// Android autofill offered the sender's saved addresses and, on one tap, filled every email box on
// the screen (an existing signer's too). Autofill is off for them; typing and the keyboard still work.
export const NO_AUTOFILL = { importantForAutofill: 'no', autoComplete: 'off' } as const;

type Step = 'recipients' | 'fields' | 'confirm';

export interface CorrectionFlowProps {
  readonly detail: SenderEnvelopeDetail;
  readonly online: boolean;
  /** The source PDF of one of the envelope's documents (by document id). */
  readonly loadAsset: (documentId: string) => Promise<LoadedAsset>;
  readonly onSubmit: (operations: readonly CorrectionOperation[]) => Promise<CorrectOutcome>;
  readonly onCorrected: (value: DetailWithEtag) => void;
  /** 412: the envelope changed since it was read — the screen reloads it. */
  readonly onStale: () => void;
  readonly onCancel: () => void;
  readonly bottomInset?: number;
  /** SIGN-CORRECT-1 A3 — every change to the draft or step is activity that holds the pause. */
  readonly onActivity?: () => void;
}

export function CorrectionFlow({ detail, online, loadAsset, onSubmit, onCorrected, onStale, onCancel, bottomInset = 0, onActivity }: CorrectionFlowProps) {
  const t = useTheme();
  const [draft, setDraft] = useState<CorrectionDraft>(() => initialCorrectionDraft(detail));
  const [step, setStep] = useState<Step>('recipients');
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const nextKey = useRef(0);
  // SIGN-CORRECT-1 A3 — tell the screen about activity (read through a ref; no timer restarts).
  const activity = useRef(onActivity);
  useEffect(() => {
    activity.current = onActivity;
  });
  useEffect(() => {
    activity.current?.();
  }, [draft, step]);

  // Page sizes for the wire boxes: the detail's, else the loaded PDF's.
  const loadedPages = useRef(new Map<string, readonly PageSize[]>());
  const pagesOf = useCallback(
    (documentId: string): readonly PageSize[] | null =>
      detail.documents.find((d) => d.id === documentId)?.pages ?? loadedPages.current.get(documentId) ?? null,
    [detail.documents],
  );
  const loadAndRemember = useCallback(
    async (documentId: string) => {
      const a = await loadAsset(documentId);
      loadedPages.current.set(documentId, a.pages);
      return a;
    },
    [loadAsset],
  );

  const signers = orderedRecipients(detail);
  const copies = copiesOf(detail);
  const newSigners = addedSigners(draft);

  const text = { color: t.color.text, fontFamily: t.font.family };
  const secondary = { color: t.color.textSecondary, fontFamily: t.font.family, fontSize: 13 };

  const editRow = (id: string, patch: Partial<{ name: string; email: string; removed: boolean }>) => {
    setProblem(null);
    setDraft((d) => {
      const cur = d.edits[id];
      return cur ? { ...d, edits: { ...d.edits, [id]: { ...cur, ...patch } } } : d;
    });
  };
  const addPerson = (kind: AddedKind) => {
    setProblem(null);
    nextKey.current += 1;
    const key = `new-${nextKey.current}`;
    setDraft((d) => ({ ...d, added: [...d.added, { key, name: '', email: '', kind }] }));
  };
  const editAdded = (key: string, patch: Partial<{ name: string; email: string; kind: AddedKind }>) => {
    setProblem(null);
    setDraft((d) => ({
      ...d,
      added: d.added.map((a) => (a.key === key ? { ...a, ...patch } : a)),
      // Someone who only receives a copy has no fields (A1-4).
      fields: patch.kind === 'RECEIVES_COPY' ? d.fields.filter((f) => f.recipientKey !== key) : d.fields,
    }));
  };
  const dropAdded = (key: string) => {
    setProblem(null);
    setDraft((d) => ({ ...d, added: d.added.filter((a) => a.key !== key), fields: d.fields.filter((f) => f.recipientKey !== key) }));
  };

  // The shared rule over the operations; before the fields step an added signer counts as
  // having a signature (the fields step checks that one).
  const check = (assumeSignatures: boolean): { ops: CorrectionOperation[]; problem: string | null } => {
    let ops: CorrectionOperation[];
    try {
      ops = buildOperations(detail, draft, pagesOf);
    } catch {
      return { ops: [], problem: 'The document pages are still loading. Try again in a moment.' };
    }
    const checked = assumeSignatures
      ? ops.map((o) =>
          o.op === 'add' && o.recipient.recipient_kind !== 'RECEIVES_COPY' ? { ...o, recipient: { ...o.recipient, fields: [{ field_type: 'SIGNATURE' }] } } : o,
        )
      : ops;
    return { ops, problem: correctionProblem(detail, checked) };
  };

  const fromRecipients = () => {
    const r = check(true);
    if (r.problem) return setProblem(r.problem);
    setProblem(null);
    setStep(newSigners.length > 0 ? 'fields' : 'confirm');
  };
  const fromFields = () => {
    const r = check(false);
    if (r.problem) return setProblem(r.problem);
    setProblem(null);
    setStep('confirm');
  };
  const send = async () => {
    const r = check(false);
    if (r.problem) return setProblem(r.problem);
    setBusy(true);
    setProblem(null);
    const out = await onSubmit(r.ops);
    setBusy(false);
    if (out.kind === 'corrected') onCorrected(out.value);
    else if (out.kind === 'stale') {
      setProblem(refusalMessage({ reason: 'revision_mismatch', code: 'revision_mismatch' }));
      onStale();
    } else setProblem(out.message);
  };

  const onFieldsChange = useCallback((fields: readonly EditorField[]) => {
    setProblem(null);
    setDraft((d) => ({ ...d, fields }));
  }, []);
  const documents = useMemo(() => [...detail.documents].sort((a, b) => a.ordinal - b.ordinal).map((d) => ({ key: d.id, title: d.title })), [detail.documents]);
  const signerKeys = newSigners.map((a) => `${a.key}:${a.name}`).join('|');
  const editorRecipients = useMemo(
    () => newSigners.map((a) => ({ key: a.key, name: a.name.trim() || 'New signer' })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [signerKeys],
  );
  const lockedFields = useMemo<readonly LockedField[]>(
    () =>
      detail.fields.flatMap((f) =>
        f.width === null || f.height === null
          ? []
          : [{ key: f.id, docKey: f.envelope_document_id, page: f.page_number, type: f.field_type, x: f.x, y: f.y, width: f.width, height: f.height }],
      ),
    [detail.fields],
  );

  function recipientRow(r: DetailRecipient) {
    const edit = draft.edits[r.id];
    if (!edit || !mayCorrect(r)) {
      return (
        <View key={r.id} style={styles.row} testID={`correct-readonly-${r.id}`}>
          <Text style={[text, styles.name]}>{r.name}</Text>
          {r.email ? <Text style={secondary}>{r.email}</Text> : null}
          <Text style={secondary}>{actedLine(r)}</Text>
        </View>
      );
    }
    if (edit.removed) {
      return (
        <View key={r.id} style={styles.row} testID={`correct-row-${r.id}`}>
          <Text style={[text, styles.name, styles.struck]}>{r.name}</Text>
          <Text style={secondary}>Will be removed</Text>
          <Button testID={`correct-undo-${r.id}`} variant="text" title="Keep" onPress={() => editRow(r.id, { removed: false })} />
        </View>
      );
    }
    return (
      <View key={r.id} style={styles.row} testID={`correct-row-${r.id}`}>
        <TextField testID={`correct-name-${r.id}`} label="Name" value={edit.name} autoCapitalize="words" {...NO_AUTOFILL} onChangeText={(v) => editRow(r.id, { name: v })} />
        <TextField
          testID={`correct-email-${r.id}`}
          label="Email"
          value={edit.email}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="email-address"
          {...NO_AUTOFILL}
          onChangeText={(v) => editRow(r.id, { email: v })}
        />
        <Button testID={`correct-remove-${r.id}`} variant="text" title={`Remove ${r.name}`} onPress={() => editRow(r.id, { removed: true })} />
      </View>
    );
  }

  if (step === 'fields') {
    return (
      <View style={styles.fill} testID="correct-fields-step">
        {/* UAT correction (2026-12-03) — kept short so the editor's field tools stay on screen. */}
        <View style={[styles.bar, { borderBottomColor: t.color.separator }]}>
          <Text style={secondary} numberOfLines={2}>{CORRECTION_FLOW_COPY.fieldsIntro}</Text>
          {newSigners.map((a) => {
            const f = fieldsFor(draft, a.key);
            return (
              <Text key={a.key} style={secondary} testID={`correct-fields-count-${a.key}`}>
                {`${a.name.trim() || 'New signer'}: ${f.count} field${f.count === 1 ? '' : 's'}${f.signature ? '' : ' · needs a signature'}`}
              </Text>
            );
          })}
          <ErrorText>{problem}</ErrorText>
          <View style={styles.actions}>
            <Button testID="correct-fields-back" variant="secondary" title="Back" onPress={() => setStep('recipients')} />
            <Button testID="correct-fields-next" title="Continue" onPress={fromFields} />
          </View>
        </View>
        <FieldEditor
          documents={documents}
          recipients={editorRecipients}
          initialFields={draft.fields}
          loadAsset={loadAndRemember}
          onFieldsChange={onFieldsChange}
          lockedFields={lockedFields}
          bottomInset={bottomInset}
        />
      </View>
    );
  }

  if (step === 'confirm') {
    const lines = correctionSummary(detail, draft);
    return (
      <ScrollView contentContainerStyle={[styles.content, { paddingBottom: 40 + bottomInset }]} testID="correct-confirm-step">
        <StepTitle>Confirm the changes</StepTitle>
        <Card style={styles.card}>
          {lines.map((l, i) => (
            <Text key={l} style={text} testID={`correct-summary-${i}`}>
              {l}
            </Text>
          ))}
        </Card>
        <Text style={secondary}>{CORRECTION_FLOW_COPY.confirmNote}</Text>
        <ErrorText>{problem}</ErrorText>
        <Button testID="correct-confirm" title="Correct" busy={busy} disabled={!online || busy} onPress={() => void send()} />
        <Button testID="correct-confirm-back" variant="secondary" title="Back" disabled={busy} onPress={() => setStep(newSigners.length > 0 ? 'fields' : 'recipients')} />
      </ScrollView>
    );
  }

  return (
    <ScrollView contentContainerStyle={[styles.content, { paddingBottom: 40 + bottomInset }]} testID="correct-recipients-step" keyboardShouldPersistTaps="handled">
      <StepTitle>Correct recipients</StepTitle>
      <Text style={secondary}>{CORRECTION_FLOW_COPY.intro}</Text>
      {signers.length > 0 ? <Card style={styles.card}>{signers.map(recipientRow)}</Card> : null}
      {copies.length > 0 ? (
        <View style={{ gap: 8 }}>
          <Text accessibilityRole="header" style={[secondary, { fontWeight: '600' }]}>
            Receives a copy
          </Text>
          <Card style={styles.card}>{copies.map(recipientRow)}</Card>
        </View>
      ) : null}
      {draft.added.length > 0 ? (
        <View style={{ gap: 8 }} testID="correct-added">
          <Text accessibilityRole="header" style={[secondary, { fontWeight: '600' }]}>
            Adding
          </Text>
          <Card style={styles.card}>
            {draft.added.map((a) => (
              <View key={a.key} style={styles.row} testID={`correct-added-${a.key}`}>
                <View style={styles.kinds} accessibilityRole="radiogroup">
                  {(
                    [
                      ['SIGNER', 'Signs'],
                      ['RECEIVES_COPY', 'Copy'],
                    ] as const
                  ).map(([kind, label]) => {
                    const on = a.kind === kind;
                    return (
                      <Pressable
                        key={kind}
                        testID={`correct-added-kind-${a.key}-${kind}`}
                        accessibilityRole="radio"
                        accessibilityState={{ selected: on }}
                        onPress={() => editAdded(a.key, { kind })}
                        style={[styles.kind, { minHeight: t.size.minTouch, borderColor: on ? t.color.accent : t.color.separator }]}
                      >
                        <Text style={text}>{label}</Text>
                      </Pressable>
                    );
                  })}
                </View>
                <TextField testID={`correct-added-name-${a.key}`} label="Name" value={a.name} autoCapitalize="words" {...NO_AUTOFILL} onChangeText={(v) => editAdded(a.key, { name: v })} />
                <TextField
                  testID={`correct-added-email-${a.key}`}
                  label="Email"
                  value={a.email}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="email-address"
                  {...NO_AUTOFILL}
                  onChangeText={(v) => editAdded(a.key, { email: v })}
                />
                <Button testID={`correct-added-drop-${a.key}`} variant="text" title="Don’t add" onPress={() => dropAdded(a.key)} />
              </View>
            ))}
          </Card>
        </View>
      ) : null}
      <Text style={secondary}>{CORRECTION_FLOW_COPY.addedNote}</Text>
      <View style={styles.actions}>
        <Button testID="correct-add-signer" variant="secondary" title="Add a signer" onPress={() => addPerson('SIGNER')} />
        <Button testID="correct-add-copy" variant="secondary" title="Add a copy recipient" onPress={() => addPerson('RECEIVES_COPY')} />
      </View>
      <ErrorText>{problem}</ErrorText>
      <Button testID="correct-next" title="Continue" onPress={fromRecipients} />
      <Button testID="correct-cancel" variant="text" title="Cancel" onPress={onCancel} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  content: { padding: 16, gap: 16 },
  card: { padding: 14, gap: 12 },
  row: { gap: 8 },
  name: { fontSize: 16, fontWeight: '500' },
  struck: { textDecorationLine: 'line-through' },
  bar: { paddingHorizontal: 12, paddingVertical: 8, gap: 4, borderBottomWidth: StyleSheet.hairlineWidth },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  kinds: { flexDirection: 'row', gap: 8 },
  kind: { borderWidth: 1, borderRadius: 8, paddingHorizontal: 12, justifyContent: 'center' },
});
