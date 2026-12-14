// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-7 — "Filed in SharePoint · Open" on a
// completed agreement (Business; only when the organization's filed copy exists). The words and the
// rule are @aramo/sign-client's sharePointFiledLine (the web says the same).
import { sharePointFiledLine } from '@aramo/sign-client';
import { useQuery } from '@tanstack/react-query';
import { Linking, Text } from 'react-native';

import { useServices } from '../../app/ServicesContext';
import { useTheme } from '../../theme';
import { useSenderContext } from '../inbox/queries';

import { loadSharePointCopy, sharePointKeys } from './sharePoint';

export function SharePointFiledLine({ envelopeId, online }: { readonly envelopeId: string; readonly online: boolean }) {
  const t = useTheme();
  const { workspace } = useServices();
  const business = useSenderContext().data?.tenant?.kind === 'BUSINESS';
  const copy = useQuery({ queryKey: sharePointKeys.copy(envelopeId), queryFn: () => loadSharePointCopy(workspace, envelopeId), enabled: business && online, retry: false });
  const line = sharePointFiledLine(copy.data ?? null);
  if (line === null) return null;
  const url = line.url;
  return (
    <Text
      testID="sharepoint-filed"
      accessibilityRole={url !== null ? 'link' : 'text'}
      onPress={url !== null ? () => void Linking.openURL(url) : undefined}
      style={{ color: t.color.textSecondary, fontSize: 14, fontFamily: t.font.family }}
    >
      {line.text}
      {url !== null ? <Text style={{ color: t.color.accent, fontWeight: '600' }}>{` · ${line.open}`}</Text> : null}
    </Text>
  );
}
