// "Filter agreements" sheet — LIST-MODEL-1 (Directive v1.0 LOCKED 2026-12-10) LM-4 (§3.8): the
// same layers as Sign web, one sheet: Views (incl. Deleted) · Status (pick several, only those
// possible in the view) · Quick views (pick one) · Date and its basis · Sender (Business, for
// people who may read the whole organization). Choices are a draft until Apply; Cancel drops them;
// Clear all resets every filter, keeps the view, applies and closes (LIST-STATUS-1 L-4). Labels are the shared model's (@aramo/sign-client).
import {
  AGREEMENT_VIEWS,
  DATE_LABEL,
  DATE_RANGES,
  FILTER_PANEL_COPY,
  QUICK_LABEL,
  QUICK_VIEWS,
  STATUS_LABEL,
  VIEW_LABEL,
  clearFilters,
  statusesForView,
  type AgreementStatus,
  type AgreementsQuery,
} from '@aramo/sign-client';
import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { Button } from '../../components/Button';
import { Sheet } from '../../components/Sheet';
import { useTheme } from '../../theme';

function OptionList<K extends string>({
  title,
  options,
  isOn,
  onPress,
  testIDPrefix,
  multi = false,
}: {
  readonly title: string;
  readonly options: readonly { readonly key: K; readonly label: string }[];
  readonly isOn: (k: K) => boolean;
  readonly onPress: (k: K) => void;
  readonly testIDPrefix: string;
  readonly multi?: boolean;
}) {
  const t = useTheme();
  return (
    <View style={{ gap: 6 }}>
      <Text accessibilityRole="header" style={[styles.section, { color: t.color.textSecondary, fontFamily: t.font.family, textTransform: 'uppercase' }]}>
        {title}
      </Text>
      <View
        accessibilityRole={multi ? undefined : 'radiogroup'}
        style={[
          styles.group,
          {
            backgroundColor: t.color.surface,
            borderRadius: t.platform === 'ios' ? 12 : 16,
            borderWidth: t.platform === 'ios' ? 0 : 1,
            borderColor: t.color.separator,
          },
        ]}
      >
        {options.map((o, i) => {
          const on = isOn(o.key);
          return (
            <Pressable
              key={o.key}
              testID={`${testIDPrefix}-${o.key}`}
              onPress={() => onPress(o.key)}
              accessibilityRole={multi ? 'checkbox' : 'radio'}
              accessibilityState={{ checked: on }}
              accessibilityLabel={o.label}
              style={[
                styles.option,
                { minHeight: t.size.minTouch },
                i < options.length - 1 ? { borderBottomWidth: t.size.separatorWidth, borderBottomColor: t.color.separator } : null,
              ]}
            >
              <Text style={{ flex: 1, color: t.color.text, fontSize: 16, fontFamily: t.font.family }}>{o.label}</Text>
              <Text style={{ color: t.color.accent, fontSize: 17, fontWeight: '600' }}>{on ? '✓' : ''}</Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

export function FilterSheet({
  visible,
  query,
  senders,
  showSender,
  onApply,
  onClose,
}: {
  readonly visible: boolean;
  readonly query: AgreementsQuery;
  /** The people the server named for the Sender filter (Business, read-all). */
  readonly senders: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  readonly showSender: boolean;
  readonly onApply: (q: AgreementsQuery) => void;
  readonly onClose: () => void;
}) {
  const [draft, setDraft] = useState(query);
  // Each opening starts from the list's current state.
  const [wasVisible, setWasVisible] = useState(visible);
  if (visible !== wasVisible) {
    setWasVisible(visible);
    if (visible) setDraft(query);
  }
  const statuses = statusesForView(draft.view);
  const toggleStatus = (s: AgreementStatus) =>
    setDraft((d) => ({ ...d, statuses: d.statuses.includes(s) ? d.statuses.filter((x) => x !== s) : [...d.statuses, s] }));

  return (
    <Sheet visible={visible} onClose={onClose} title="Filter agreements">
      <OptionList
        title="Views"
        options={AGREEMENT_VIEWS.map((k) => ({ key: k, label: VIEW_LABEL[k] }))}
        isOn={(k) => draft.view === k}
        // A status the new view cannot have is dropped (§3.2).
        onPress={(view) => setDraft((d) => ({ ...d, view, statuses: d.statuses.filter((s) => statusesForView(view).includes(s)) }))}
        testIDPrefix="filter-view"
      />
      <OptionList
        title={FILTER_PANEL_COPY.status}
        multi
        options={statuses.map((k) => ({ key: k, label: STATUS_LABEL[k] }))}
        isOn={(k) => draft.statuses.includes(k)}
        onPress={toggleStatus}
        testIDPrefix="filter-status"
      />
      <OptionList
        title={FILTER_PANEL_COPY.quick}
        options={[{ key: 'none' as const, label: 'None' }, ...QUICK_VIEWS.map((k) => ({ key: k, label: QUICK_LABEL[k] }))]}
        isOn={(k) => (k === 'none' ? draft.quick === null : draft.quick === k)}
        onPress={(k) => setDraft((d) => ({ ...d, quick: k === 'none' ? null : k }))}
        testIDPrefix="filter-quick"
      />
      <OptionList
        title={FILTER_PANEL_COPY.date}
        options={DATE_RANGES.map((k) => ({ key: k, label: DATE_LABEL[k] }))}
        isOn={(k) => draft.date === k}
        onPress={(date) => setDraft((d) => ({ ...d, date }))}
        testIDPrefix="filter-date"
      />
      <OptionList
        title="Date based on"
        options={(['activity', 'sent'] as const).map((k) => ({ key: k, label: FILTER_PANEL_COPY.dateBasis[k] }))}
        isOn={(k) => draft.dateBasis === k}
        onPress={(dateBasis) => setDraft((d) => ({ ...d, dateBasis }))}
        testIDPrefix="filter-basis"
      />
      {showSender ? (
        <OptionList
          title={FILTER_PANEL_COPY.sender}
          options={[
            { key: 'any', label: FILTER_PANEL_COPY.senderAny },
            { key: 'me', label: FILTER_PANEL_COPY.senderMe },
            ...senders.map((s) => ({ key: s.id, label: s.name })),
          ]}
          isOn={(k) => draft.sender === k}
          onPress={(sender) => setDraft((d) => ({ ...d, sender }))}
          testIDPrefix="filter-sender"
        />
      ) : null}
      <Button
        testID="filter-apply"
        title={FILTER_PANEL_COPY.apply}
        onPress={() => {
          onApply({ ...draft, cursor: null });
          onClose();
        }}
      />
      {/* LIST-STATUS-1 L-4 — as web: Cancel drops the unapplied choices; Clear all clears every
          filter (keeping the view), applies and closes. */}
      <Button testID="filter-cancel" title={FILTER_PANEL_COPY.cancel} variant="secondary" onPress={onClose} />
      <Button
        testID="filter-clear"
        title={FILTER_PANEL_COPY.clearAll}
        variant="text"
        onPress={() => {
          onApply({ ...clearFilters(draft), cursor: null });
          onClose();
        }}
      />
    </Sheet>
  );
}

const styles = StyleSheet.create({
  section: { fontSize: 13, fontWeight: '500', marginHorizontal: 4 },
  group: { overflow: 'hidden' },
  option: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, gap: 12 },
});
