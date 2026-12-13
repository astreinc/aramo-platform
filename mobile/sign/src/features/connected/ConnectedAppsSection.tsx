import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Text, View } from 'react-native';
import { CONNECTED_APPS_COPY, connectedAppMeta, scopeLines } from '@aramo/sign-client';

import { isApiError } from '../../api/errors';
import type { components } from '../../api/generated/sign';
import { refusalMessage } from '../../api/refusalMessages';
import type { WorkspaceClient } from '../../api/workspaceClient';
import { useServices } from '../../app/ServicesContext';
import { Button } from '../../components/Button';
import { Card } from '../../components/Card';
import { Sheet } from '../../components/Sheet';
import { useToast } from '../../components/Toast';
import { useTheme } from '../../theme';
import { SectionTitle, SettingRow } from '../inbox/ui';

// Aramo-Sign-Public-API-Phase-1-Directive-v1_0-LOCKED R-11 — Account → Connected apps: the apps the
// user allowed to use Aramo Sign as them, with Disconnect (the grant ends at once). Business
// and (MCP Phase 2 R-10) Personal accounts; shown only while at least one app is connected. The words are the web's
// (@aramo/sign-client); the server decides.

export type ConnectedApp = components['schemas']['SignConnectedAppList']['items'][number];

export const connectedKeys = { all: ['connected-apps'] as const };

export async function loadConnectedApps(workspace: WorkspaceClient): Promise<ConnectedApp[]> {
  const r = await workspace.request<components['schemas']['SignConnectedAppList']>({ method: 'GET', path: '/v1/sign/me/connected-apps' });
  return Array.isArray(r.data?.items) ? r.data.items : [];
}

export async function disconnectConnectedApp(workspace: WorkspaceClient, id: string): Promise<void> {
  await workspace.request({ method: 'POST', path: `/v1/sign/me/connected-apps/${encodeURIComponent(id)}/disconnect`, body: {} });
}

export function ConnectedAppsSection({ online, enabled }: { readonly online: boolean; readonly enabled: boolean }) {
  const t = useTheme();
  const qc = useQueryClient();
  const toast = useToast();
  const { workspace } = useServices();
  const apps = useQuery({ queryKey: connectedKeys.all, queryFn: () => loadConnectedApps(workspace), enabled });
  const [target, setTarget] = useState<ConnectedApp | null>(null);
  const [busy, setBusy] = useState(false);
  const rows = apps.data ?? [];
  if (!enabled || rows.length === 0) return null;

  async function disconnect(app: ConnectedApp): Promise<void> {
    setBusy(true);
    try {
      await disconnectConnectedApp(workspace, app.id);
      toast.show(CONNECTED_APPS_COPY.disconnected(app.application.name));
      setTarget(null);
      void qc.invalidateQueries({ queryKey: connectedKeys.all });
    } catch (e) {
      setTarget(null);
      toast.show(isApiError(e) ? refusalMessage(e) : 'Something went wrong. Try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <View testID="connected-apps-section">
      <SectionTitle>{CONNECTED_APPS_COPY.title}</SectionTitle>
      <Card style={{ marginHorizontal: 16 }}>
        {rows.map((app, i) => (
          <SettingRow
            key={app.id}
            testID={`connected-app-${app.id}`}
            title={app.application.name}
            subtitle={`${connectedAppMeta(app)}\n${scopeLines(app.scopes).join(' · ')}`}
            trailing={
              <Button
                testID={`connected-app-disconnect-${app.id}`}
                title={CONNECTED_APPS_COPY.disconnect}
                variant="text"
                disabled={!online || busy}
                accessibilityLabel={`${CONNECTED_APPS_COPY.disconnect} ${app.application.name}`}
                onPress={() => setTarget(app)}
              />
            }
            last={i === rows.length - 1}
          />
        ))}
      </Card>
      <Text style={{ color: t.color.textSecondary, fontSize: 13, marginHorizontal: 20, marginTop: 6 }}>{CONNECTED_APPS_COPY.intro}</Text>
      <Sheet visible={target !== null} onClose={() => setTarget(null)} title={CONNECTED_APPS_COPY.disconnect}>
        <Text style={{ color: t.color.textSecondary, fontSize: 15, lineHeight: 21 }}>{target !== null ? CONNECTED_APPS_COPY.confirm(target.application.name) : ''}</Text>
        <Button testID="connected-app-disconnect-confirm" title={CONNECTED_APPS_COPY.disconnect} variant="destructive" busy={busy} onPress={() => target && void disconnect(target)} />
        <Button title="Cancel" variant="text" onPress={() => setTarget(null)} />
      </Sheet>
    </View>
  );
}
