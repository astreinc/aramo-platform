import { ApiError, Dialog } from '@aramo/fe-foundation';
import {
  CLOUD_EXPORT_FOLDER,
  CLOUD_PROVIDER_LABELS,
  CLOUD_STORAGE_COPY,
  cloudConnectResultOf,
  cloudCopyLine,
  cloudProvidersOf,
  cloudSaveActionLabel,
  cloudSavedMessage,
  type CloudCopyView,
  type CloudProviderId,
} from '@aramo/sign-client';
import { useCallback, useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

import { errorMessage, savedMarksApi, type SignMeSettings } from '../api';
import { cloudApi, navigateTo, type CloudApi, type CloudItem, type CloudProviderRow } from '../cloud-storage-api';
import { Bare, Btn, Check, ErrorBox, Icon, LinkBtn, Loading, TextIn, fmtBytes, fmtDate } from '../ui';
import { useWorkspace } from '../workspace';

// SIGN-FREE-PARITY-1 S6 (FP-R7) — cloud storage on the web: Settings → Connected storage and
// "Save to …" on a completed envelope (adding documents in the wizard: CloudPicker.tsx, A3). Every
// button shows only while the sender context lists a provider (`cloud_storage`, server-decided;
// empty while dark). Connecting is a full-page trip: this page → the provider's sign-in →
// sign-service → back here with ?cloud_storage=connected|cancelled|failed.

/** The connect result in this page's address, shown once and then removed from the address. */
export function useConnectResult(): { status: 'connected' | 'cancelled' | 'failed'; provider: CloudProviderId | null } | null {
  const location = useLocation();
  const navigate = useNavigate();
  const [result] = useState(() => cloudConnectResultOf(location.search));
  useEffect(() => {
    if (result === null) return;
    const p = new URLSearchParams(location.search);
    p.delete('cloud_storage');
    p.delete('provider');
    const rest = p.toString();
    navigate(`${location.pathname}${rest ? `?${rest}` : ''}`, { replace: true });
    // Once, on arrival.
  }, []);
  return result;
}

function connectNotice(r: ReturnType<typeof useConnectResult>): { ok: boolean; text: string } | null {
  if (r === null) return null;
  if (r.status === 'connected' && r.provider !== null) return { ok: true, text: CLOUD_STORAGE_COPY.connected(r.provider) };
  if (r.status === 'cancelled') return { ok: false, text: CLOUD_STORAGE_COPY.cancelled };
  return { ok: false, text: CLOUD_STORAGE_COPY.failed };
}

export async function startConnect(api: CloudApi, provider: CloudProviderId, returnPath: string, go: (url: string) => void): Promise<void> {
  const { authorize_url } = await api.connect(provider, returnPath);
  go(authorize_url);
}

// ── Settings → Connected storage ─────────────────────────────────────────────

/** A6 R-3 — the settings reads/writes the switch goes through (injected in tests). */
export interface SaveBackSettingsApi {
  settings: () => Promise<SignMeSettings>;
  updateSettings: (patch: Partial<SignMeSettings>) => Promise<SignMeSettings>;
}

export function CloudStorageSection({
  api = cloudApi,
  go = navigateTo,
  settingsApi = savedMarksApi,
}: { api?: CloudApi; go?: (url: string) => void; settingsApi?: SaveBackSettingsApi } = {}) {
  const { pathname } = useLocation();
  const [saveBack, setSaveBack] = useState<boolean | null>(null);
  useEffect(() => {
    settingsApi.settings().then(
      (s) => setSaveBack(s.cloud_save_back !== false),
      () => setSaveBack(null),
    );
  }, [settingsApi]);
  const toggleSaveBack = async (on: boolean) => {
    const before = saveBack;
    setSaveBack(on);
    try {
      await settingsApi.updateSettings({ cloud_save_back: on });
    } catch (e) {
      setSaveBack(before);
      setError(errorMessage(e));
    }
  };
  const result = useConnectResult();
  const [rows, setRows] = useState<CloudProviderRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState<CloudProviderId | null>(null);
  const notice = connectNotice(result);

  const load = useCallback(() => {
    api.list().then(setRows, (e: unknown) => setError(errorMessage(e, 'Connected storage couldn’t be loaded. Try again.')));
  }, [api]);
  useEffect(load, [load]);

  const connect = async (p: CloudProviderId) => {
    setBusy(true);
    setError(null);
    try {
      await startConnect(api, p, pathname, go);
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };
  const disconnect = async (p: CloudProviderId) => {
    setBusy(true);
    setError(null);
    try {
      await api.disconnect(p);
      setConfirming(null);
      load();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="sg-card" data-testid="settings-cloud-storage">
      <div className="sg-card__head">{CLOUD_STORAGE_COPY.settings_title}</div>
      <div className="sg-card__body">
        <p className="sg-muted" style={{ marginTop: 0 }}>
          {CLOUD_STORAGE_COPY.settings_intro}
        </p>
        {notice !== null ? (
          <p role="status" className={notice.ok ? 'sg-help' : 'sg-help sg-bad'} data-testid="cloud-connect-notice">
            {notice.text}
          </p>
        ) : null}
        {error !== null ? <ErrorBox>{error}</ErrorBox> : null}
        {rows === null && error === null ? <Loading /> : null}
        {rows !== null ? (
          <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
            {rows.map((r) => (
              <li key={r.provider} data-testid={`cloud-row-${r.provider}`} style={{ padding: '10px 0', borderTop: '1px solid var(--line)' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                  <div style={{ flex: 1, minWidth: 200 }}>
                    <strong>{r.label}</strong>
                    <div className="sg-muted">
                      {r.connected ? `${r.account_label ?? 'Connected'}${r.connected_at ? ` · since ${fmtDate(r.connected_at)}` : ''}` : CLOUD_STORAGE_COPY.not_connected}
                    </div>
                  </div>
                  {r.connected ? (
                    confirming === r.provider ? null : (
                      <Btn size="sm" disabled={busy} onClick={() => setConfirming(r.provider)} aria-label={`Disconnect ${r.label}`}>
                        {CLOUD_STORAGE_COPY.disconnect}
                      </Btn>
                    )
                  ) : (
                    <Btn size="sm" variant="primary" disabled={busy} onClick={() => void connect(r.provider)} aria-label={`Connect ${r.label}`} data-testid={`cloud-connect-${r.provider}`}>
                      {CLOUD_STORAGE_COPY.connect}
                    </Btn>
                  )}
                </div>
                {confirming === r.provider ? (
                  <div role="alertdialog" aria-label={`Disconnect ${r.label}`} style={{ marginTop: 8, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    <span>{CLOUD_STORAGE_COPY.disconnect_confirm}</span>
                    <Btn size="sm" variant="danger" disabled={busy} onClick={() => void disconnect(r.provider)} data-testid="cloud-disconnect-confirm">
                      {CLOUD_STORAGE_COPY.disconnect}
                    </Btn>
                    <Btn size="sm" disabled={busy} onClick={() => setConfirming(null)}>
                      Cancel
                    </Btn>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
        {/* A6 R-3 — save signed copies back to where the document came from (default on). */}
        {rows !== null && rows.length > 0 && saveBack !== null ? (
          <label className="sg-settings-row" data-testid="cloud-save-back" style={{ marginTop: 12 }}>
            <Check checked={saveBack} onChange={(e) => void toggleSaveBack(e.target.checked)} />
            <span>
              {CLOUD_STORAGE_COPY.save_back_label}
              <span className="sg-help" style={{ display: 'block' }}>
                {CLOUD_STORAGE_COPY.save_back_hint}
              </span>
            </span>
          </label>
        ) : null}
      </div>
    </section>
  );
}

// ── the file browser (import) and the folder chooser (export) ─────────────────

function Browser({
  api,
  provider,
  mode,
  onPickFile,
  onPickFolder,
  busy,
}: {
  api: CloudApi;
  provider: CloudProviderId;
  mode: 'file' | 'folder';
  onPickFile?: (f: CloudItem) => void;
  onPickFolder?: (folder: { id: string; name: string }) => void;
  busy: boolean;
}) {
  const [path, setPath] = useState<{ id: string; name: string }[]>([]);
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState<string | null>(null);
  const [items, setItems] = useState<CloudItem[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const folder = path[path.length - 1] ?? null;

  const fetchPage = useCallback(
    (more: string | null) => {
      setError(null);
      if (more === null) setItems(null);
      api.items(provider, { folder_id: search === null ? (folder?.id ?? null) : null, q: search, cursor: more, folders: mode === 'folder' }).then(
        (page) => {
          setItems((prev) => (more === null ? page.items : [...(prev ?? []), ...page.items]));
          setCursor(page.next_cursor);
        },
        (e: unknown) => setError(errorMessage(e)),
      );
    },
    [api, provider, folder, search, mode],
  );
  useEffect(() => fetchPage(null), [fetchPage]);

  return (
    <div data-testid="cloud-browser">
      {mode === 'file' ? (
        <form
          style={{ display: 'flex', gap: 8, marginBottom: 10 }}
          onSubmit={(e) => {
            e.preventDefault();
            setSearch(query.trim() === '' ? null : query.trim());
          }}
        >
          <TextIn aria-label={CLOUD_STORAGE_COPY.search_placeholder} placeholder={CLOUD_STORAGE_COPY.search_placeholder} value={query} maxLength={100} onChange={(e) => setQuery(e.target.value)} style={{ flex: 1 }} />
          <Btn type="submit" size="sm">
            <Icon name="search" size={14} />
          </Btn>
        </form>
      ) : null}
      {search === null && path.length > 0 ? (
        <LinkBtn onClick={() => setPath((p) => p.slice(0, -1))} data-testid="cloud-up">
          <Icon name="back" size={12} /> {CLOUD_STORAGE_COPY.back_to_folder}
        </LinkBtn>
      ) : null}
      {search !== null ? (
        <LinkBtn
          onClick={() => {
            setSearch(null);
            setQuery('');
          }}
        >
          <Icon name="back" size={12} /> {CLOUD_STORAGE_COPY.back_to_folder}
        </LinkBtn>
      ) : null}
      <div className="sg-muted" style={{ margin: '6px 0' }}>
        {search !== null ? `“${search}”` : [CLOUD_PROVIDER_LABELS[provider], ...path.map((p) => p.name)].join(' › ')}
      </div>
      {error !== null ? <ErrorBox>{error}</ErrorBox> : null}
      {items === null && error === null ? <Loading /> : null}
      {items !== null && items.length === 0 ? <p className="sg-muted">{search !== null ? CLOUD_STORAGE_COPY.no_results : CLOUD_STORAGE_COPY.empty_folder}</p> : null}
      {items !== null && items.length > 0 ? (
        <ul style={{ listStyle: 'none', padding: 0, margin: 0, maxHeight: 320, overflowY: 'auto' }}>
          {items.map((i) => (
            <li key={i.id} style={{ borderTop: '1px solid var(--line)' }}>
              <Bare
                type="button"
                className="sg-bare"
                disabled={busy}
                data-testid={`cloud-item-${i.id}`}
                style={{ display: 'flex', gap: 8, alignItems: 'center', width: '100%', padding: '8px 4px', background: 'none', border: 0, textAlign: 'left', cursor: 'pointer' }}
                onClick={() => (i.kind === 'folder' ? setPath((p) => [...p, { id: i.id, name: i.name }]) : onPickFile?.(i))}
              >
                <Icon name={i.kind === 'folder' ? 'grid' : 'doc'} size={14} />
                <span style={{ flex: 1 }}>{i.name}</span>
                {i.kind === 'file' ? <span className="sg-muted">{fmtBytes(i.size)}</span> : null}
              </Bare>
            </li>
          ))}
        </ul>
      ) : null}
      {cursor !== null ? (
        <LinkBtn onClick={() => fetchPage(cursor)} disabled={busy}>
          Show more
        </LinkBtn>
      ) : null}
      {mode === 'folder' && folder !== null ? (
        <div style={{ marginTop: 10 }}>
          <Btn variant="primary" disabled={busy} onClick={() => onPickFolder?.(folder)} data-testid="cloud-save-here">
            Save in “{folder.name}”
          </Btn>
        </div>
      ) : null}
    </div>
  );
}

/** The provider list of the dialogs: connected ones open, the others offer Connect. */
function ProviderChooser({ rows, onOpen, onConnect, busy }: { rows: CloudProviderRow[]; onOpen: (p: CloudProviderId) => void; onConnect: (p: CloudProviderId) => void; busy: boolean }) {
  return (
    <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
      {rows.map((r) => (
        <li key={r.provider} style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '8px 0', borderTop: '1px solid var(--line)' }}>
          <span style={{ flex: 1 }}>
            <strong>{r.label}</strong>
            {r.connected && r.account_label !== null ? <span className="sg-muted"> · {r.account_label}</span> : null}
          </span>
          {r.connected ? (
            <Btn size="sm" variant="primary" disabled={busy} onClick={() => onOpen(r.provider)} data-testid={`cloud-open-${r.provider}`}>
              Open
            </Btn>
          ) : (
            <Btn size="sm" disabled={busy} onClick={() => onConnect(r.provider)} data-testid={`cloud-connect-${r.provider}`}>
              {CLOUD_STORAGE_COPY.connect}
            </Btn>
          )}
        </li>
      ))}
    </ul>
  );
}

// ── Envelope detail: "Save to …" ─────────────────────────────────────────────

export function CloudExportButton({ envelopeId, api = cloudApi, go = navigateTo }: { envelopeId: string; api?: CloudApi; go?: (url: string) => void }) {
  const { ctx, toast } = useWorkspace();
  const { pathname } = useLocation();
  const offered = cloudProvidersOf(ctx);
  const result = useConnectResult();
  const [open, setOpen] = useState(result !== null);
  const [rows, setRows] = useState<CloudProviderRow[] | null>(null);
  const [provider, setProvider] = useState<CloudProviderRow | null>(null);
  const [choosing, setChoosing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(result !== null && result.status !== 'connected' ? connectNotice(result)?.text ?? null : null);
  // A6 R-5 — what was saved already (and any auto-save), per provider.
  const [copies, setCopies] = useState<readonly CloudCopyView[]>([]);
  const loadCopies = useCallback(() => {
    if (offered.length === 0) return;
    api.copies(envelopeId).then(
      (c) => setCopies(c.providers),
      () => setCopies([]),
    );
  }, [api, envelopeId, offered.length]);
  useEffect(loadCopies, [loadCopies]);

  useEffect(() => {
    if (!open) return;
    api.list().then(
      (list) => {
        setRows(list);
        if (result?.status === 'connected') setProvider(list.find((r) => r.provider === result.provider && r.connected) ?? null);
      },
      (e: unknown) => setError(errorMessage(e)),
    );
  }, [open, api]);

  if (offered.length === 0) return null;

  const close = () => {
    setOpen(false);
    setProvider(null);
    setChoosing(false);
    setError(null);
  };
  const save = async (p: CloudProviderId, folder_id?: string) => {
    setBusy(true);
    setError(null);
    try {
      const out = await api.exportExecuted(envelopeId, p, folder_id);
      close();
      toast(cloudSavedMessage(p, out.folder.name, out.saved));
      loadCopies();
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) setProvider(null);
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const connect = async (p: CloudProviderId) => {
    setBusy(true);
    try {
      await startConnect(api, p, pathname, go);
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };

  return (
    <>
      {copies.map((c) => {
        const line = cloudCopyLine(c);
        if (line === null) return null;
        return (
          <span key={c.provider} role="status" data-testid={`cloud-copy-${c.provider}`} className={line.tone === 'error' ? 'sg-help sg-bad' : 'sg-help'}>
            {line.text}
            {line.url !== null ? (
              <>
                {' · '}
                <a href={line.url} target="_blank" rel="noopener noreferrer">
                  {CLOUD_STORAGE_COPY.open}
                </a>
              </>
            ) : null}
          </span>
        );
      })}
      <Btn onClick={() => setOpen(true)} disabled={busy} data-testid="save-to-cloud">
        Save to…
      </Btn>
      <Dialog
        open={open}
        onOpenChange={(o) => (o ? setOpen(true) : close())}
        title={provider === null ? 'Save the signed copy' : cloudSaveActionLabel(provider.provider, copies)}
        size="md"
        footer={
          <>
            {provider !== null ? (
              <Btn
                onClick={() => {
                  setProvider(null);
                  setChoosing(false);
                }}
              >
                Back
              </Btn>
            ) : null}
            <Btn onClick={close}>Cancel</Btn>
          </>
        }
      >
        {error !== null ? <ErrorBox>{error}</ErrorBox> : null}
        {provider === null ? (
          rows === null ? (
            <Loading />
          ) : (
            <ProviderChooser
              rows={rows}
              busy={busy}
              onOpen={(p) => setProvider(rows.find((r) => r.provider === p) ?? null)}
              onConnect={(p) => void connect(p)}
            />
          )
        ) : choosing ? (
          <Browser api={api} provider={provider.provider} mode="folder" busy={busy} onPickFolder={(f) => void save(provider.provider, f.id)} />
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10, alignItems: 'flex-start' }}>
            <p className="sg-muted" style={{ margin: 0 }}>
              {CLOUD_STORAGE_COPY.save_folder_default}
            </p>
            <Btn variant="primary" disabled={busy} onClick={() => void save(provider.provider)} data-testid="cloud-save-default">
              {copies.some((c) => c.provider === provider.provider && c.saved !== null) ? cloudSaveActionLabel(provider.provider, copies) : `Save to “${CLOUD_EXPORT_FOLDER}”`}
            </Btn>
            {provider.folder_choice ? (
              <LinkBtn disabled={busy} onClick={() => setChoosing(true)} data-testid="cloud-choose-folder">
                Choose another folder
              </LinkBtn>
            ) : null}
          </div>
        )}
      </Dialog>
    </>
  );
}
