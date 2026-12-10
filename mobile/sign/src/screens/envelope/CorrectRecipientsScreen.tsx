// SIGN-CORRECT-1 (LOCKED 6cb97ccd) + A1 (LOCKED 6bd04541) — "Correct recipients", opened from the
// sender's EnvelopeDetail when the server's actions.correct allows it. The screen wires the flow
// (features/correct/CorrectionFlow.tsx) to the last-read envelope and its ETag, the source PDFs
// (for the added signers' fields) and POST …/correct. Success: the envelope as corrected is the
// detail; a 412 says the envelope changed and reloads it (never resubmits).
import { CORRECTION_HEARTBEAT_SECONDS, CORRECTION_REFUSAL_COPY, senderActionsOf } from '@aramo/sign-client';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { refusalMessage } from '../../api/refusalMessages';
import { useServices } from '../../app/ServicesContext';
import { useToast } from '../../components/Toast';
import { cancelCorrection, correctEnvelope, heartbeatCorrection, startCorrection } from '../../features/correct/correctApi';
import { CorrectionFlow } from '../../features/correct/CorrectionFlow';
import { readPdfPageSizes } from '../../features/editor/pdfPageSizes';
import { fetchSourcePdf } from '../../features/editor/sourcePdf';
import { putDetail, signKeys, useEnvelopeDetail, useOnline } from '../../features/inbox/queries';
import { EmptyState } from '../../features/inbox/ui';
import type { RootStackParamList } from '../../navigation/types';
import { useTheme } from '../../theme';
import { base64Encode } from '../../util/bytes';

type Props = NativeStackScreenProps<RootStackParamList, 'CorrectRecipients'>;

const CORRECTION_PAUSE_ENDED = refusalMessage({ reason: 'correction_pause_ended', code: 'ENVELOPE_ILLEGAL_TRANSITION' });

export function CorrectRecipientsScreen({ route, navigation }: Props) {
  const { envelopeId } = route.params;
  const t = useTheme();
  const toast = useToast();
  const qc = useQueryClient();
  const insets = useSafeAreaInsets();
  const { workspace, session, env } = useServices();
  const online = useOnline();
  const q = useEnvelopeDetail(envelopeId);

  // SIGN-CORRECT-1 A2 (D-1) — opening the editor pauses signing; the editor starts from the
  // envelope as of that moment. Someone else's pause is refused with who holds it (D-3).
  const [pause, setPause] = useState<{ readonly kind: 'starting' } | { readonly kind: 'held' } | { readonly kind: 'refused'; readonly message: string }>({ kind: 'starting' });
  const saved = useRef(false);
  useEffect(() => {
    let live = true;
    void startCorrection(workspace, envelopeId).then((r) => {
      if (!live) return;
      if (r.kind === 'started') {
        putDetail(qc, r.value);
        setPause({ kind: 'held' });
      } else setPause({ kind: 'refused', message: r.message });
    });
    return () => {
      live = false;
    };
  }, [workspace, envelopeId, qc]);
  // Keep the pause alive while the editor is open; leaving without saving ends it.
  useEffect(() => {
    if (pause.kind !== 'held') return undefined;
    const beat = setInterval(() => {
      void heartbeatCorrection(workspace, envelopeId).then((r) => {
        if (r === 'ended') {
          toast.show(CORRECTION_PAUSE_ENDED);
          navigation.goBack();
        }
      });
    }, CORRECTION_HEARTBEAT_SECONDS * 1000);
    return () => clearInterval(beat);
  }, [pause.kind, workspace, envelopeId, toast, navigation]);
  // Leaving without saving ends the pause (on unmount only, never on a re-render).
  const held = useRef(false);
  const leave = useRef(() => cancelCorrection(workspace, envelopeId));
  useEffect(() => {
    held.current = pause.kind === 'held';
    leave.current = () => cancelCorrection(workspace, envelopeId);
  }, [pause.kind, workspace, envelopeId]);
  useEffect(
    () => () => {
      if (held.current && !saved.current) void leave.current();
    },
    [],
  );

  const loadAsset = useCallback(
    async (documentId: string) => {
      const bytes = await fetchSourcePdf({ baseUrl: env.apiBaseUrl, fetch: (u, i) => fetch(u, i), session }, envelopeId, documentId);
      return { base64: base64Encode(bytes), pages: readPdfPageSizes(bytes) };
    },
    [env.apiBaseUrl, session, envelopeId],
  );

  const current = q.data;
  if (pause.kind === 'refused') {
    return (
      <View style={[styles.center, { backgroundColor: t.color.screen }]}>
        <EmptyState title={pause.message} body="Go back to see where it stands." />
      </View>
    );
  }
  if (!current || pause.kind === 'starting') {
    return (
      <View style={[styles.center, { backgroundColor: t.color.screen }]}>
        {q.isError ? <EmptyState title="Couldn’t load this envelope" body="Go back and try again." /> : <ActivityIndicator color={t.color.accent} />}
      </View>
    );
  }
  if (!senderActionsOf(current.detail).correct) {
    return (
      <View style={[styles.center, { backgroundColor: t.color.screen }]}>
        <EmptyState title={CORRECTION_REFUSAL_COPY.envelope_not_correctable} body="Go back to see where it stands." />
      </View>
    );
  }

  return (
    <View style={{ flex: 1, backgroundColor: t.color.screen }}>
      <CorrectionFlow
        key={current.etag ?? String(current.detail.revision ?? '')}
        detail={current.detail}
        online={online}
        loadAsset={loadAsset}
        bottomInset={insets.bottom}
        onSubmit={(ops) => correctEnvelope(workspace, current, ops)}
        onCorrected={(value) => {
          saved.current = true;
          putDetail(qc, value);
          void qc.invalidateQueries({ queryKey: signKeys.senderList });
          void qc.invalidateQueries({ queryKey: signKeys.events(envelopeId) });
          toast.show('Recipients corrected');
          navigation.goBack();
        }}
        onStale={() => {
          toast.show(refusalMessage({ reason: 'revision_mismatch', code: 'revision_mismatch' }));
          void qc.invalidateQueries({ queryKey: signKeys.senderList });
          void q.refetch();
        }}
        onCancel={() => navigation.goBack()}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
});
