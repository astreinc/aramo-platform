import { Dialog, Input } from '@aramo/fe-foundation';
import {
  CLOUD_PICKER_COPY,
  CLOUD_PROVIDER_LABELS,
  cloudItemState,
  isCloudWordFile,
  cloudPickerFirstView,
  cloudProviderHasView,
  cloudProvidersOf,
  cloudSizeLabel,
  nextCloudSort,
  sortCloudItems,
  splitPickedFiles,
  toggleAllCloudPicks,
  toggleCloudPick,
  type CloudPick,
  type CloudProviderId,
  type PickedCloudFile,
  type CloudSort,
  type CloudSortKey,
  type CloudView,
  wordUploadEnabled,
} from '@aramo/sign-client';
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { useLocation } from 'react-router-dom';

import { pickFromGoogleDrive, type GooglePickerSettings } from '../../google-picker';
import { errorMessage, refusalReason, type UploadedDocument } from '../api';
import { cloudApi, navigateTo, type CloudApi, type CloudItem, type CloudProviderRow } from '../cloud-storage-api';
import { Bare, Btn, Check, ErrorBox, Icon, Loading, fmtDate } from '../ui';
import { useWorkspace } from '../workspace';

import { startConnect, useConnectResult } from './CloudStorage';

// SIGN-FREE-PARITY-1 A3 §4 — adding documents from cloud storage in the envelope wizard: one
// button per offered provider on the Add documents card (no provider step), and a wide picker
// with Recent / the top folder / Shared with me, search, a sortable table and multi-select
// across folders. The rules (what can be picked, order, the 10-file cap, the copy) are the
// shared ones in @aramo/sign-client; the server decides which providers are offered and checks
// every import again. A4 (LOCKED 1029237b): Google Drive opens Google's own picker instead
// (drive.file); this dialog serves OneDrive, Dropbox and Box.

type Place = { view: CloudView | 'folder'; path: { id: string; name: string }[] };

const REAUTH = new Set(['cloud_reconnect_required', 'cloud_not_connected']);

/** Where the picker was left for a provider, in this browser session (a convenience only). */
function lastPlace(provider: CloudProviderId): Place | null {
  try {
    const raw = window.sessionStorage.getItem(`aramo.sign.cloudPicker.${provider}`);
    if (raw === null) return null;
    const p = JSON.parse(raw) as Place;
    if ((p.view === 'folder' || cloudProviderHasView(provider, p.view)) && Array.isArray(p.path)) return p;
  } catch {
    // Storage blocked or a stale value: start fresh.
  }
  return null;
}
function rememberPlace(provider: CloudProviderId, place: Place): void {
  try {
    window.sessionStorage.setItem(`aramo.sign.cloudPicker.${provider}`, JSON.stringify(place));
  } catch {
    // Not kept: the picker opens on its first view next time.
  }
}

/** One cloud import in the wizard's document list: adding, or failed with the server's reason. */
export interface CloudImportRow {
  key: string;
  name: string;
  provider: CloudProviderId;
  status: 'adding' | 'failed';
  error: string | null;
}

/** A3 §4.8 — import the picked files one call each, in order; one failure never stops the others. */
export function useCloudImports({
  envelopeId,
  onImported,
  api = cloudApi,
}: {
  envelopeId: string | (() => Promise<string>);
  onImported: (uploaded: UploadedDocument, name: string) => void | Promise<void>;
  api?: CloudApi;
}) {
  const [rows, setRows] = useState<CloudImportRow[]>([]);
  const [origin, setOrigin] = useState<Record<string, { provider: CloudProviderId; size: number | null; word: boolean }>>({});
  const seq = useRef(0);

  const run = useCallback(
    async (provider: CloudProviderId, picks: readonly CloudPick[]) => {
      const batch = picks.map((p) => ({ key: `ci-${++seq.current}`, pick: p }));
      setRows((r) => [...r.filter((x) => x.status !== 'failed'), ...batch.map((b) => ({ key: b.key, name: b.pick.name, provider, status: 'adding' as const, error: null }))]);
      for (const b of batch) {
        try {
          const id = typeof envelopeId === 'string' ? envelopeId : await envelopeId();
          const uploaded = await api.importFile(id, provider, b.pick.id);
          setOrigin((o) => ({ ...o, [uploaded.id]: { provider, size: b.pick.size, word: isCloudWordFile({ kind: 'file', name: b.pick.name }) } }));
          setRows((r) => r.filter((x) => x.key !== b.key));
          await onImported(uploaded, b.pick.name);
        } catch (e) {
          setRows((r) => r.map((x) => (x.key === b.key ? { ...x, status: 'failed', error: errorMessage(e) } : x)));
        }
      }
    },
    [api, envelopeId, onImported],
  );

  /** A4 G-D4 — files that can't be added (over the limit, past the cap): a failure row each. */
  const fail = useCallback((provider: CloudProviderId, refused: readonly { name: string; reason: string }[]) => {
    if (refused.length === 0) return;
    setRows((r) => [...r, ...refused.map((x) => ({ key: `ci-${++seq.current}`, name: x.name, provider, status: 'failed' as const, error: x.reason }))]);
  }, []);
  const dismiss = (key: string) => setRows((r) => r.filter((x) => x.key !== key));
  /** "From Google Drive · 1.2 MB · Converted from Word" for a document this page imported, else null. */
  const originOf = (documentId: string): string | null => {
    const o = origin[documentId];
    return o === undefined ? null : CLOUD_PICKER_COPY.added_meta(o.provider, o.size, o.word);
  };
  return { rows, run, fail, dismiss, originOf, adding: rows.some((r) => r.status === 'adding') };
}

/** The wizard's pending / failed cloud imports (rendered in the Documents card). */
export function CloudImportRows({ rows, onDismiss }: { rows: CloudImportRow[]; onDismiss: (key: string) => void }) {
  return (
    <>
      {rows.map((r) => (
        <div key={r.key} className="sg-docrow" data-testid={`cloud-import-${r.status}`}>
          <span className="sg-docicon" aria-hidden="true" />
          <span style={{ flex: 1, minWidth: 0 }}>
            <span style={{ display: 'block', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.name}</span>
            {r.status === 'adding' ? (
              <>
                <span className="sg-muted" role="status" style={{ display: 'block', fontSize: 12.5 }}>
                  {CLOUD_PICKER_COPY.adding(r.provider)}
                </span>
                <span className="sg-cpick__bar" aria-hidden="true">
                  <i />
                </span>
              </>
            ) : (
              <span className="sg-bad" role="alert" style={{ display: 'block', fontSize: 12.5 }}>
                {r.error}
              </span>
            )}
          </span>
          {r.status === 'failed' ? (
            <Btn size="sm" onClick={() => onDismiss(r.key)} aria-label={`${CLOUD_PICKER_COPY.remove} ${r.name}`}>
              {CLOUD_PICKER_COPY.remove}
            </Btn>
          ) : null}
        </div>
      ))}
    </>
  );
}

/**
 * A3 §4.1 — "Or add from: [Google Drive] [OneDrive] …": one button per offered provider. A
 * connected provider opens the picker; one not connected starts the connect, which comes back
 * to this page with the picker open.
 */
export function CloudSourceButtons({
  onAdd,
  onRefused,
  disabled,
  api = cloudApi,
  go = navigateTo,
  pickGoogle = pickFromGoogleDrive,
}: {
  onAdd: (provider: CloudProviderId, picks: CloudPick[]) => void;
  /** A4 — picked files that can't be added (shown as failure rows). */
  onRefused?: (provider: CloudProviderId, refused: { name: string; reason: string }[]) => void;
  disabled?: boolean;
  api?: CloudApi;
  go?: (url: string) => void;
  /** A4 — Google's picker (replaced in tests). */
  pickGoogle?: (settings: GooglePickerSettings) => Promise<PickedCloudFile[] | null>;
}) {
  const { ctx } = useWorkspace();
  const { pathname } = useLocation();
  const offered = cloudProvidersOf(ctx);
  const result = useConnectResult();
  const [rows, setRows] = useState<CloudProviderRow[] | null>(null);
  const [open, setOpen] = useState<CloudProviderId | null>(result?.status === 'connected' && result.provider !== 'google_drive' ? result.provider : null);
  const [error, setError] = useState<string | null>(result !== null && result.status !== 'connected' ? (result.status === 'cancelled' ? 'Connecting was cancelled.' : 'The account couldn’t be connected. Try again.') : null);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(() => {
    api.list().then(setRows, (e: unknown) => setError(errorMessage(e)));
  }, [api]);
  useEffect(() => {
    if (offered.length > 0) reload();
    // The offered list comes from the sender context; reload when it changes.
  }, [offered.join(','), reload]);

  /** A4 G-3 — Google Drive: Google's own picker, then the same per-file import. */
  const openGoogle = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const settings = await api.pickerSession('google_drive');
      const files = await pickGoogle(settings);
      if (files !== null && files.length > 0) {
        const { picks, refused } = splitPickedFiles(files);
        if (picks.length > 0) onAdd('google_drive', picks);
        if (refused.length > 0) onRefused?.('google_drive', refused);
      }
    } catch (e) {
      // A grant that must be renewed (or the old wider one, A4 G-1): the button turns to Connect.
      if (REAUTH.has(refusalReason(e) ?? '')) reload();
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }, [api, pickGoogle, onAdd, onRefused, reload]);

  // Back from connecting Google Drive: open Google's picker straight away (A4 G-3).
  const backFromGoogle = useRef(result?.status === 'connected' && result.provider === 'google_drive');
  useEffect(() => {
    if (backFromGoogle.current && rows !== null && rows.some((r) => r.provider === 'google_drive' && r.connected)) {
      backFromGoogle.current = false;
      void openGoogle();
    }
  }, [rows, openGoogle]);

  if (offered.length === 0) return null;

  const rowOf = (p: CloudProviderId) => rows?.find((r) => r.provider === p) ?? null;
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

  return (
    <>
      <span className="sg-muted" style={{ alignSelf: 'center' }}>
        {CLOUD_PICKER_COPY.or_add_from}
      </span>
      {offered.map((p) => {
        const row = rowOf(p);
        const notConnected = row !== null && !row.connected;
        return (
          <Btn
            key={p}
            disabled={disabled === true || busy || rows === null}
            onClick={() => (notConnected ? void connect(p) : p === 'google_drive' ? void openGoogle() : setOpen(p))}
            aria-label={notConnected ? `${CLOUD_PICKER_COPY.connect} ${CLOUD_PROVIDER_LABELS[p]}` : `Add from ${CLOUD_PROVIDER_LABELS[p]}`}
            data-testid={`cloud-source-${p}`}
          >
            <ProviderMark provider={p} /> {CLOUD_PROVIDER_LABELS[p]}
            {notConnected ? <span className="sg-cpick__status">{CLOUD_PICKER_COPY.connect}</span> : null}
          </Btn>
        );
      })}
      {error !== null ? (
        <div style={{ flexBasis: '100%' }}>
          <ErrorBox>{error}</ErrorBox>
        </div>
      ) : null}
      {open !== null && rows !== null ? (
        <CloudPickerDialog
          api={api}
          provider={open}
          rows={rows.filter((r) => offered.includes(r.provider))}
          onClose={() => setOpen(null)}
          onSwitch={(p) => {
            if (p !== 'google_drive') return setOpen(p);
            setOpen(null);
            void openGoogle();
          }}
          onConnect={(p) => void connect(p)}
          onAdd={(p, picks) => {
            setOpen(null);
            onAdd(p, picks);
          }}
        />
      ) : null}
    </>
  );
}

function ProviderMark({ provider }: { provider: CloudProviderId }) {
  if (provider === 'google_drive') {
    return (
      <svg width="16" height="14" viewBox="0 0 87 78" aria-hidden="true" style={{ verticalAlign: '-2px' }}>
        <path d="M6.6 66.85l3.85 6.65c.8 1.4 1.95 2.5 3.3 3.3L27.5 53H0c0 1.55.4 3.1 1.2 4.5z" fill="#0066da" />
        <path d="M43.65 25L29.9 1.2c-1.35.8-2.5 1.9-3.3 3.3L1.2 48.5C.4 49.9 0 51.45 0 53h27.5z" fill="#00ac47" />
        <path d="M73.55 76.8c1.35-.8 2.5-1.9 3.3-3.3l1.6-2.75 7.65-13.25c.8-1.4 1.2-2.95 1.2-4.5H59.8l5.85 11.5z" fill="#ea4335" />
        <path d="M43.65 25L57.4 1.2C56.05.4 54.5 0 52.9 0H34.4c-1.6 0-3.15.45-4.5 1.2z" fill="#00832d" />
        <path d="M59.8 53H27.5L13.75 76.8c1.35.8 2.9 1.2 4.5 1.2h50.8c1.6 0 3.15-.45 4.5-1.2z" fill="#2684fc" />
        <path d="M73.4 26.5L60.7 4.5c-.8-1.4-1.95-2.5-3.3-3.3L43.65 25 59.8 53h27.45c0-1.55-.4-3.1-1.2-4.5z" fill="#ffba00" />
      </svg>
    );
  }
  if (provider === 'onedrive') {
    return (
      <svg width="18" height="12" viewBox="0 0 32 20" aria-hidden="true" style={{ verticalAlign: '-1px' }}>
        <path d="M12.5 5.5A7.5 7.5 0 0 1 26 8.6 5.6 5.6 0 0 1 26.4 19.8H7.2A6.2 6.2 0 0 1 6.4 7.5a7.4 7.4 0 0 1 6.1-2z" fill="#0364b8" />
        <path d="M26 8.6a5.6 5.6 0 0 1 .4 11.2H13l8.4-10.6A7.4 7.4 0 0 1 26 8.6z" fill="#28a8ea" />
      </svg>
    );
  }
  return <Icon name="folder" size={14} />;
}

/** A3 §4.2–4.7 — the picker dialog. */
export function CloudPickerDialog({
  api,
  provider,
  rows,
  onClose,
  onSwitch,
  onConnect,
  onAdd,
}: {
  api: CloudApi;
  provider: CloudProviderId;
  rows: CloudProviderRow[];
  onClose: () => void;
  onSwitch: (p: CloudProviderId) => void;
  onConnect: (p: CloudProviderId) => void;
  onAdd: (provider: CloudProviderId, picks: CloudPick[]) => void;
}) {
  const { ctx } = useWorkspace();
  // WEB-WORD-1 — Word files are listed when the web uploads Word (the server's capability).
  const includeWord = wordUploadEnabled(ctx);
  const row = rows.find((r) => r.provider === provider) ?? null;
  const [place, setPlace] = useState<Place>(() => lastPlace(provider) ?? { view: cloudPickerFirstView(provider), path: [] });
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState<string | null>(null);
  const [items, setItems] = useState<CloudItem[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reauth, setReauth] = useState(row !== null && !row.connected);
  const [sort, setSort] = useState<CloudSort | null>(null);
  const [picks, setPicks] = useState<CloudPick[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const tableRef = useRef<HTMLTableSectionElement | null>(null);

  // A new provider (switched in the rail): its own last place, a fresh search.
  useEffect(() => {
    setPlace(lastPlace(provider) ?? { view: cloudPickerFirstView(provider), path: [] });
    setQuery('');
    setSearch(null);
    setPicks([]);
    setReauth(row !== null && !row.connected);
  }, [provider]);

  useEffect(() => rememberPlace(provider, place), [provider, place]);

  // Search as you type, after a short pause.
  useEffect(() => {
    const t = setTimeout(() => setSearch(query.trim() === '' ? null : query.trim()), 300);
    return () => clearTimeout(t);
  }, [query]);

  const folder = place.path[place.path.length - 1] ?? null;
  const fetchPage = useCallback(
    (more: string | null) => {
      if (reauth) return;
      setError(null);
      if (more === null) setItems(null);
      const view = search === null && folder === null && place.view !== 'folder' ? place.view : null;
      api.items(provider, { folder_id: search === null ? (folder?.id ?? null) : null, q: search, cursor: more, include_word: includeWord, view }).then(
        (page) => {
          setItems((prev) => (more === null ? page.items : [...(prev ?? []), ...page.items]));
          setCursor(page.next_cursor);
        },
        (e: unknown) => {
          if (REAUTH.has(refusalReason(e) ?? '')) setReauth(true);
          else setError(errorMessage(e));
        },
      );
    },
    [api, provider, folder, search, place.view, includeWord, reauth],
  );
  useEffect(() => fetchPage(null), [fetchPage]);

  const listing: CloudView | 'folder' | 'search' = search !== null ? 'search' : folder !== null ? 'folder' : place.view;
  const shown = useMemo(() => (items === null ? [] : sortCloudItems(items, sort, listing)), [items, sort, listing]);
  const picked = new Set(picks.map((p) => p.id));
  const selectable = shown.filter((i) => cloudItemState(i).selectable);
  const allOn = selectable.length > 0 && selectable.every((i) => picked.has(i.id));

  const apply = (r: { selected: CloudPick[]; capped: boolean }) => {
    setPicks(r.selected);
    setNotice(r.capped ? CLOUD_PICKER_COPY.cap : null);
  };
  const toggle = (i: CloudItem) => apply(toggleCloudPick(picks, i));
  const openFolder = (i: CloudItem) => {
    setQuery('');
    setSearch(null);
    // From Recent, Shared or a search the folder becomes the whole path (its parents are not listed).
    setPlace((p) => ({ view: p.view === 'shared' && search === null ? 'shared' : 'folder', path: search === null ? [...p.path, { id: i.id, name: i.name }] : [{ id: i.id, name: i.name }] }));
  };
  const goView = (view: CloudView | 'folder') => {
    setQuery('');
    setSearch(null);
    setPlace({ view, path: [] });
  };
  const add = (list: CloudPick[]) => {
    if (list.length === 0 || reauth) return;
    onAdd(provider, list);
  };

  const rootLabel = CLOUD_PICKER_COPY.root(provider);
  const crumbs: { label: string; to: Place | null }[] =
    search !== null
      ? [{ label: CLOUD_PICKER_COPY.search_results, to: null }]
      : [
          {
            label: place.view === 'recent' ? CLOUD_PICKER_COPY.recent : place.view === 'shared' ? CLOUD_PICKER_COPY.shared : rootLabel,
            to: place.path.length > 0 ? { view: place.view, path: [] } : null,
          },
          ...place.path.map((f, n) => ({ label: f.name, to: n < place.path.length - 1 ? { view: place.view, path: place.path.slice(0, n + 1) } : null })),
        ];

  const sortHead = (key: CloudSortKey, label: string, style?: CSSProperties) => (
    <th aria-sort={sort?.key === key ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'} style={style}>
      <Bare type="button" className="sg-cpick__sort" onClick={() => setSort((s) => nextCloudSort(s, key))}>
        {label} {sort?.key === key ? (sort.dir === 'asc' ? '↑' : '↓') : ''}
      </Bare>
    </th>
  );

  // A3 §4.9 — Up / Down move between rows; Enter adds the ticked files (not on a button or field).
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const rowsEls = Array.from(tableRef.current?.querySelectorAll<HTMLButtonElement>('button[data-cpick-row]') ?? []);
      const at = rowsEls.indexOf(target as HTMLButtonElement);
      if (at < 0 && target.tagName === 'INPUT' && (target as HTMLInputElement).type === 'text') return;
      const next = rowsEls[Math.max(0, Math.min(rowsEls.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1)))];
      if (next !== undefined) {
        e.preventDefault();
        next.focus();
      }
      return;
    }
    if (e.key === 'Enter' && target.tagName !== 'BUTTON' && target.tagName !== 'INPUT' && picks.length > 0) {
      e.preventDefault();
      add(picks);
    }
  };

  const others = rows.filter((r) => r.provider !== provider);
  return (
    <Dialog
      open
      onOpenChange={(o) => (o ? undefined : onClose())}
      size="xl"
      title={
        <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <ProviderMark provider={provider} /> {CLOUD_PICKER_COPY.title(provider)}
        </span>
      }
      description={row?.connected === true && row.account_label !== null ? CLOUD_PICKER_COPY.connected_as(row.account_label) : undefined}
      footer={
        <div className="sg-cpick__foot">
          {picks.length > 0 ? (
            <span className="sg-cpick__sel" data-testid="cloud-picker-selection">
              <strong>{CLOUD_PICKER_COPY.selected(picks.length)}</strong>
              {picks.slice(0, 3).map((p) => (
                <span key={p.id} className="sg-cpick__pill">
                  <span>{p.name}</span>
                  <Bare type="button" aria-label={CLOUD_PICKER_COPY.unselect(p.name)} onClick={() => setPicks((s) => s.filter((x) => x.id !== p.id))}>
                    <Icon name="x" size={10} />
                  </Bare>
                </span>
              ))}
              {picks.length > 3 ? <span className="sg-muted">{CLOUD_PICKER_COPY.more(picks.length - 3)}</span> : null}
              <Bare type="button" className="sg-cpick__link" onClick={() => setPicks([])}>
                {CLOUD_PICKER_COPY.clear}
              </Bare>
            </span>
          ) : (
            <span className="sg-muted">{CLOUD_PICKER_COPY.hint}</span>
          )}
          <span style={{ flex: 1 }} />
          <Btn onClick={onClose}>{CLOUD_PICKER_COPY.cancel}</Btn>
          <Btn variant="primary" disabled={picks.length === 0 || reauth} onClick={() => add(picks)} data-testid="cloud-picker-add">
            {CLOUD_PICKER_COPY.add(picks.length)}
          </Btn>
        </div>
      }
    >
      <div className="sg-cpick" onKeyDown={onKeyDown} data-testid="cloud-picker">
        <nav className="sg-cpick__rail" aria-label={CLOUD_PROVIDER_LABELS[provider]}>
          {cloudProviderHasView(provider, 'recent') ? (
            <Bare type="button" className="sg-cpick__place" aria-current={search === null && place.view === 'recent' ? 'true' : undefined} onClick={() => goView('recent')}>
              <Icon name="clock" size={15} /> {CLOUD_PICKER_COPY.recent}
            </Bare>
          ) : null}
          <Bare type="button" className="sg-cpick__place" aria-current={search === null && place.view === 'folder' ? 'true' : undefined} onClick={() => goView('folder')}>
            <Icon name="folder" size={15} /> {rootLabel}
          </Bare>
          {cloudProviderHasView(provider, 'shared') ? (
            <Bare type="button" className="sg-cpick__place" aria-current={search === null && place.view === 'shared' ? 'true' : undefined} onClick={() => goView('shared')}>
              <Icon name="contacts" size={15} /> {CLOUD_PICKER_COPY.shared}
            </Bare>
          ) : null}
          {others.length > 0 ? (
            <>
              <div className="sg-cpick__railhead">{CLOUD_PICKER_COPY.other_storage}</div>
              {others.map((r) => (
                <Bare key={r.provider} type="button" className="sg-cpick__place" onClick={() => (r.connected ? onSwitch(r.provider) : onConnect(r.provider))} data-testid={`cloud-other-${r.provider}`}>
                  <ProviderMark provider={r.provider} /> <span style={{ flex: 1 }}>{r.label}</span>
                  {r.connected ? null : <span className="sg-cpick__status">{CLOUD_PICKER_COPY.connect}</span>}
                </Bare>
              ))}
            </>
          ) : null}
        </nav>
        <div className="sg-cpick__main">
          {reauth ? (
            <div role="alert" className="sg-cpick__banner">
              <span style={{ flex: 1 }}>{CLOUD_PICKER_COPY.reconnect_banner(provider)}</span>
              <Btn onClick={() => onConnect(provider)} data-testid="cloud-picker-reconnect">
                {CLOUD_PICKER_COPY.reconnect}
              </Btn>
            </div>
          ) : null}
          <div className="sg-cpick__tools">
            <nav aria-label={CLOUD_PICKER_COPY.folder_path} className="sg-cpick__crumbs">
              {crumbs.map((c, n) => (
                <span key={`${c.label}-${n}`} style={{ display: 'inline-flex', alignItems: 'center' }}>
                  {n > 0 ? <span aria-hidden="true" className="sg-cpick__sep">›</span> : null}
                  {c.to !== null ? (
                    <Bare type="button" className="sg-cpick__crumb" onClick={() => setPlace(c.to as Place)}>
                      {c.label}
                    </Bare>
                  ) : (
                    <span className="sg-cpick__crumb sg-cpick__crumb--here" aria-current="location">
                      {c.label}
                    </span>
                  )}
                </span>
              ))}
            </nav>
            <label className="sg-cpick__search">
              <Icon name="search" size={14} />
              <Input unstyled type="text" aria-label={CLOUD_PICKER_COPY.search(provider)} placeholder={CLOUD_PICKER_COPY.search(provider)} value={query} maxLength={100} onChange={(e) => setQuery(e.target.value)} data-testid="cloud-picker-search" />
              {query !== '' ? (
                <Bare type="button" aria-label={CLOUD_PICKER_COPY.clear_search} onClick={() => setQuery('')}>
                  <Icon name="x" size={11} />
                </Bare>
              ) : null}
            </label>
          </div>
          <div className="sg-cpick__scroll">
            {error !== null ? <ErrorBox>{error}</ErrorBox> : null}
            {items === null && error === null && !reauth ? <Loading /> : null}
            {items !== null ? (
              <table className="sg-cpick__table" aria-label={CLOUD_PICKER_COPY.title(provider)}>
                <thead>
                  <tr>
                    <th style={{ width: 40 }}>
                      <Check aria-label={CLOUD_PICKER_COPY.select_all} checked={allOn} disabled={selectable.length === 0 || reauth} onChange={() => apply(toggleAllCloudPicks(picks, shown))} />
                    </th>
                    {sortHead('name', CLOUD_PICKER_COPY.name)}
                    {sortHead('modified', CLOUD_PICKER_COPY.modified, { width: 130 })}
                    {sortHead('size', CLOUD_PICKER_COPY.size, { width: 90, textAlign: 'right' })}
                  </tr>
                </thead>
                <tbody ref={tableRef}>
                  {shown.map((i) => {
                    const st = cloudItemState(i);
                    const on = picked.has(i.id);
                    const folderRow = i.kind === 'folder';
                    return (
                      <tr key={i.id} className={on ? 'sg-cpick__row sg-cpick__row--on' : 'sg-cpick__row'} onDoubleClick={() => (st.selectable && !reauth ? add([{ id: i.id, name: i.name, size: i.size }]) : undefined)} data-testid={`cloud-row-${i.id}`}>
                        <td>
                          {folderRow ? null : <Check aria-label={CLOUD_PICKER_COPY.select_label(i.name, on)} checked={on} disabled={!st.selectable || reauth} onChange={() => toggle(i)} />}
                        </td>
                        <td className="sg-cpick__namecell">
                          <div className="sg-cpick__namerow">
                            <Bare
                              type="button"
                              data-cpick-row
                              className="sg-cpick__name"
                              style={{ opacity: st.reason !== null ? 0.55 : 1 }}
                              aria-label={folderRow ? CLOUD_PICKER_COPY.open_folder(i.name) : st.reason !== null ? `${i.name}, ${st.reason}` : CLOUD_PICKER_COPY.select_label(i.name, on)}
                              aria-disabled={!folderRow && (!st.selectable || reauth) ? true : undefined}
                              onClick={() => (folderRow ? openFolder(i) : st.selectable && !reauth ? toggle(i) : undefined)}
                            >
                              <FileMark item={i} />
                              <span className="sg-cpick__nm">{i.name}</span>
                            </Bare>
                            {st.reason !== null ? <span className="sg-cpick__badge sg-cpick__badge--bad">{st.reason}</span> : null}
                            {st.converted ? <span className="sg-cpick__badge">{CLOUD_PICKER_COPY.converted}</span> : null}
                          </div>
                        </td>
                        <td className="sg-muted">{fmtDate(i.modified_at)}</td>
                        <td className="sg-muted" style={{ textAlign: 'right' }}>
                          {folderRow ? '—' : cloudSizeLabel(i.size)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            ) : null}
            {items !== null && shown.length === 0 ? <p className="sg-muted sg-cpick__empty">{search !== null ? CLOUD_PICKER_COPY.no_match(search) : CLOUD_PICKER_COPY.empty}</p> : null}
            {cursor !== null && items !== null ? (
              <div style={{ padding: 10, textAlign: 'center' }}>
                <Btn size="sm" onClick={() => fetchPage(cursor)}>
                  {CLOUD_PICKER_COPY.load_more}
                </Btn>
              </div>
            ) : null}
          </div>
          {notice !== null ? (
            <p role="status" className="sg-cpick__notice">
              {notice}
            </p>
          ) : null}
        </div>
      </div>
    </Dialog>
  );
}

function FileMark({ item }: { item: CloudItem }) {
  if (item.kind === 'folder') {
    return (
      <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" style={{ flex: 'none' }}>
        <path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4.6l2 2h8.4A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z" fill="#8b94a3" />
      </svg>
    );
  }
  const word = isCloudWordFile(item);
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" style={{ flex: 'none' }}>
      <path d="M6 2h8l5 5v14a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1z" fill={word ? '#2b62d9' : '#e5483d'} />
      <path d="M14 2v5h5" fill={word ? '#9db7f0' : '#f6a39d'} />
    </svg>
  );
}
