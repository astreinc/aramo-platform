import { Dialog, Input } from '@aramo/fe-foundation';
import {
  CLOUD_PICKER_COPY,
  SHAREPOINT_COPY,
  cloudItemState,
  cloudSizeLabel,
  sharePointFiledLine,
  sharePointLibraryLabel,
  sortCloudItems,
  toggleCloudPick,
  wordUploadEnabled,
  type CloudPick,
  type SharePointCopyView,
  type SharePointLibraryView,
} from '@aramo/sign-client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { errorMessage, type UploadedDocument } from '../api';
import type { CloudItem } from '../cloud-storage-api';
import { sharePointApi, type SharePointApi, type SharePointFiling } from '../sharepoint-api';
import { Bare, Btn, Check, ErrorBox, Icon, Loading, Sel, TextIn, fmtDate } from '../ui';
import { useWorkspace } from '../workspace';

// Aramo-Org-Microsoft-SharePoint-Phase-3-Directive-v1_0-LOCKED R-7 — SharePoint in Sign web:
//   SharePointFilingSection   Sign Settings → SharePoint filing (its own section; the Microsoft 365
//                             connection card in Integrations is the organization panel's, R-6).
//   SharePointSourceButton    the cloud picker's SharePoint source in the envelope wizard: the
//                             organization's granted libraries only, never anyone's own OneDrive.
//   SharePointFiledLine       "Filed in SharePoint · Open" on the agreement page.
// Every word comes from @aramo/sign-client (SHAREPOINT_COPY, CLOUD_PICKER_COPY); the server
// decides who sees what (Business, the plan key, the granted sites).

// ── Settings → SharePoint filing ─────────────────────────────────────────────

/** Whether the SharePoint filing section is offered (Business only; the server says available). */
export function useSharePointFilingOffered(enabled: boolean, api: SharePointApi = sharePointApi): boolean | 'loading' {
  const [state, setState] = useState<boolean | 'loading'>(enabled ? 'loading' : false);
  useEffect(() => {
    if (!enabled) return undefined;
    let live = true;
    api.filing().then(
      (f) => live && setState(f.available),
      () => live && setState(false),
    );
    return () => {
      live = false;
    };
  }, [enabled, api]);
  return state;
}

export function SharePointFilingSection({ api = sharePointApi }: { api?: SharePointApi }) {
  const { toast } = useWorkspace();
  const [view, setView] = useState<SharePointFiling | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [siteId, setSiteId] = useState('');
  const [libraries, setLibraries] = useState<SharePointLibraryView[] | null>(null);
  const [driveId, setDriveId] = useState('');
  const [folder, setFolder] = useState('');
  const [busy, setBusy] = useState(false);

  const show = useCallback((f: SharePointFiling) => {
    setView(f);
    const site = f.filing !== null && f.filing.site_granted ? f.filing.site_id : (f.sites[0]?.site_id ?? '');
    setSiteId(site);
    setDriveId(f.filing !== null && f.filing.site_id === site ? f.filing.drive_id : '');
    setFolder(f.filing?.folder_path ?? '');
  }, []);
  useEffect(() => {
    api.filing().then(show, (e: unknown) => setError(errorMessage(e)));
  }, [api, show]);
  useEffect(() => {
    if (siteId === '' || view === null || !view.can_manage) return;
    setLibraries(null);
    api.libraries(siteId).then(setLibraries, (e: unknown) => {
      setLibraries([]);
      setError(errorMessage(e));
    });
  }, [api, siteId, view?.can_manage]);

  if (view === null) return error !== null ? <ErrorBox>{error}</ErrorBox> : <Loading />;

  const f = view.filing;
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      show(await api.putFiling({ site_id: siteId, drive_id: driveId, folder_path: folder }));
      toast(SHAREPOINT_COPY.saved);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const turnOff = async () => {
    setBusy(true);
    setError(null);
    try {
      show(await api.disableFiling());
      toast(SHAREPOINT_COPY.turned_off);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="sg-card" data-testid="sharepoint-filing">
      <div className="sg-card__head">{SHAREPOINT_COPY.settings_title}</div>
      <div className="sg-card__body">
        <p className="sg-help" style={{ marginTop: 0 }}>
          {SHAREPOINT_COPY.settings_intro}
        </p>
        <p role="status" data-testid="sharepoint-filing-state" style={{ fontWeight: 600 }}>
          {f !== null && f.enabled ? SHAREPOINT_COPY.filing_on(f.site_name, f.drive_name) + (f.folder_path !== '' ? ` › ${f.folder_path}` : '') : SHAREPOINT_COPY.filing_off}
        </p>
        {!view.connected ? (
          <p className="sg-help" data-testid="sharepoint-not-connected">
            {SHAREPOINT_COPY.not_connected}
          </p>
        ) : view.sites.length === 0 ? (
          <p className="sg-help">{SHAREPOINT_COPY.no_sites}</p>
        ) : !view.can_manage ? (
          <p className="sg-help" data-testid="sharepoint-read-only">
            {SHAREPOINT_COPY.read_only}
          </p>
        ) : (
          <div style={{ display: 'grid', gap: 12, maxWidth: 520 }}>
            <label>
              <div className="sg-kv__k">{SHAREPOINT_COPY.site_label}</div>
              <Sel value={siteId} onChange={(e) => setSiteId(e.target.value)} aria-label={SHAREPOINT_COPY.site_label} data-testid="sharepoint-site">
                {view.sites.map((s) => (
                  <option key={s.site_id} value={s.site_id}>
                    {s.display_name}
                  </option>
                ))}
              </Sel>
            </label>
            <label>
              <div className="sg-kv__k">{SHAREPOINT_COPY.library_label}</div>
              <Sel value={driveId} onChange={(e) => setDriveId(e.target.value)} aria-label={SHAREPOINT_COPY.library_label} disabled={libraries === null} data-testid="sharepoint-library">
                <option value="">{SHAREPOINT_COPY.choose_library}</option>
                {(libraries ?? []).map((l) => (
                  <option key={l.drive_id} value={l.drive_id}>
                    {l.name}
                  </option>
                ))}
              </Sel>
            </label>
            <label>
              <div className="sg-kv__k">{SHAREPOINT_COPY.folder_label}</div>
              <TextIn value={folder} maxLength={400} onChange={(e) => setFolder(e.target.value)} aria-label={SHAREPOINT_COPY.folder_label} data-testid="sharepoint-folder" />
              <div className="sg-help">{SHAREPOINT_COPY.folder_hint}</div>
            </label>
            <div style={{ display: 'flex', gap: 8 }}>
              <Btn variant="primary" disabled={busy || siteId === '' || driveId === ''} onClick={() => void save()} data-testid="sharepoint-save">
                {SHAREPOINT_COPY.save}
              </Btn>
              {f !== null && f.enabled ? (
                <Btn disabled={busy} onClick={() => void turnOff()} data-testid="sharepoint-turn-off">
                  {SHAREPOINT_COPY.turn_off}
                </Btn>
              ) : null}
            </div>
          </div>
        )}
        {error !== null ? (
          <div style={{ marginTop: 10 }}>
            <ErrorBox>{error}</ErrorBox>
          </div>
        ) : null}
      </div>
    </section>
  );
}

// ── Agreement page: "Filed in SharePoint · Open" ─────────────────────────────

export function SharePointFiledLine({ envelopeId, api = sharePointApi }: { envelopeId: string; api?: SharePointApi }) {
  const { ctx } = useWorkspace();
  const business = ctx.workspace !== 'personal';
  const [view, setView] = useState<SharePointCopyView | null>(null);
  useEffect(() => {
    if (!business) return undefined;
    let live = true;
    api.copy(envelopeId).then(
      (v) => live && setView(v),
      () => live && setView(null),
    );
    return () => {
      live = false;
    };
  }, [api, envelopeId, business]);
  const line = sharePointFiledLine(view);
  if (line === null) return null;
  return (
    <span role="status" className="sg-help" data-testid="sharepoint-filed">
      {line.text}
      {line.url !== null ? (
        <>
          {' · '}
          <a href={line.url} target="_blank" rel="noopener noreferrer">
            {line.open}
          </a>
        </>
      ) : null}
    </span>
  );
}

// ── Envelope wizard: the SharePoint source ───────────────────────────────────

export interface SharePointImportRow {
  key: string;
  name: string;
  status: 'adding' | 'failed';
  error: string | null;
}

/** The picked files, imported one call each in order (A3 §4.8); one failure never stops the others. */
export function useSharePointImports({
  envelopeId,
  onImported,
  api = sharePointApi,
}: {
  envelopeId: string | (() => Promise<string>);
  onImported: (uploaded: UploadedDocument, name: string) => void | Promise<void>;
  api?: SharePointApi;
}) {
  const [rows, setRows] = useState<SharePointImportRow[]>([]);
  const seq = useRef(0);
  const run = useCallback(
    async (lib: SharePointLibraryView, picks: readonly CloudPick[]) => {
      const batch = picks.map((p) => ({ key: `sp-${++seq.current}`, pick: p }));
      setRows((r) => [...r.filter((x) => x.status !== 'failed'), ...batch.map((b) => ({ key: b.key, name: b.pick.name, status: 'adding' as const, error: null }))]);
      for (const b of batch) {
        try {
          const id = typeof envelopeId === 'string' ? envelopeId : await envelopeId();
          const uploaded = await api.importFile(id, lib, b.pick.id);
          setRows((r) => r.filter((x) => x.key !== b.key));
          await onImported(uploaded, b.pick.name);
        } catch (e) {
          setRows((r) => r.map((x) => (x.key === b.key ? { ...x, status: 'failed', error: errorMessage(e) } : x)));
        }
      }
    },
    [api, envelopeId, onImported],
  );
  const dismiss = (key: string) => setRows((r) => r.filter((x) => x.key !== key));
  return { rows, run, dismiss, adding: rows.some((r) => r.status === 'adding') };
}

export function SharePointImportRows({ rows, onDismiss }: { rows: SharePointImportRow[]; onDismiss: (key: string) => void }) {
  return (
    <>
      {rows.map((r) => (
        <div key={r.key} className="sg-docrow" data-testid={`sharepoint-import-${r.status}`}>
          <span className="sg-docicon" aria-hidden="true" />
          <span style={{ flex: 1, minWidth: 0 }}>
            <span style={{ display: 'block', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.name}</span>
            {r.status === 'adding' ? (
              <span className="sg-muted" role="status" style={{ display: 'block', fontSize: 12.5 }}>
                {SHAREPOINT_COPY.adding}
              </span>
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

/** "SharePoint" beside the cloud providers: shown only when the server lists granted libraries. */
export function SharePointSourceButton({
  onAdd,
  disabled,
  withLabel = false,
  api = sharePointApi,
}: {
  onAdd: (lib: SharePointLibraryView, picks: CloudPick[]) => void;
  disabled?: boolean;
  /** Say "Or add from" first (when no cloud provider button already does). */
  withLabel?: boolean;
  api?: SharePointApi;
}) {
  const { ctx } = useWorkspace();
  const business = ctx.workspace !== 'personal';
  const [libraries, setLibraries] = useState<SharePointLibraryView[]>([]);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!business) return undefined;
    let live = true;
    api.sources().then(
      (s) => live && setLibraries(s.available ? s.libraries : []),
      () => live && setLibraries([]),
    );
    return () => {
      live = false;
    };
  }, [api, business]);
  if (libraries.length === 0) return null;
  return (
    <>
      {withLabel ? (
        <span className="sg-muted" style={{ alignSelf: 'center' }}>
          {CLOUD_PICKER_COPY.or_add_from}
        </span>
      ) : null}
      <Btn disabled={disabled === true} onClick={() => setOpen(true)} aria-label={SHAREPOINT_COPY.open_source} data-testid="cloud-source-sharepoint">
        <Icon name="folder" size={14} /> {SHAREPOINT_COPY.source_button}
      </Btn>
      {open ? (
        <SharePointPickerDialog
          api={api}
          libraries={libraries}
          onClose={() => setOpen(false)}
          onAdd={(lib, picks) => {
            setOpen(false);
            onAdd(lib, picks);
          }}
        />
      ) : null}
    </>
  );
}

/** The picker over one granted library at a time (the A3 rules: selectable, order, the 10-file cap). */
export function SharePointPickerDialog({
  api,
  libraries,
  onClose,
  onAdd,
}: {
  api: SharePointApi;
  libraries: SharePointLibraryView[];
  onClose: () => void;
  onAdd: (lib: SharePointLibraryView, picks: CloudPick[]) => void;
}) {
  const { ctx } = useWorkspace();
  const includeWord = wordUploadEnabled(ctx);
  const [lib, setLib] = useState<SharePointLibraryView>(libraries[0] as SharePointLibraryView);
  const [path, setPath] = useState<{ id: string; name: string }[]>([]);
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState<string | null>(null);
  const [items, setItems] = useState<CloudItem[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picks, setPicks] = useState<CloudPick[]>([]);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    const t = setTimeout(() => setSearch(query.trim() === '' ? null : query.trim()), 300);
    return () => clearTimeout(t);
  }, [query]);

  const folder = path[path.length - 1] ?? null;
  const fetchPage = useCallback(
    (more: string | null) => {
      setError(null);
      if (more === null) setItems(null);
      api.items(lib, { folder_id: search === null ? (folder?.id ?? null) : null, q: search, cursor: more, include_word: includeWord }).then(
        (page) => {
          setItems((prev) => (more === null ? page.items : [...(prev ?? []), ...page.items]));
          setCursor(page.next_cursor);
        },
        (e: unknown) => setError(errorMessage(e)),
      );
    },
    [api, lib, folder, search, includeWord],
  );
  useEffect(() => fetchPage(null), [fetchPage]);

  const shown = useMemo(() => (items === null ? [] : sortCloudItems(items, null, search !== null ? 'search' : 'folder')), [items, search]);
  const picked = new Set(picks.map((p) => p.id));
  const toggle = (i: CloudItem) => {
    const r = toggleCloudPick(picks, i);
    setPicks(r.selected);
    setNotice(r.capped ? CLOUD_PICKER_COPY.cap : null);
  };
  const switchTo = (l: SharePointLibraryView) => {
    setLib(l);
    setPath([]);
    setQuery('');
    setSearch(null);
    setPicks([]);
  };
  const add = (list: CloudPick[]) => {
    if (list.length > 0) onAdd(lib, list);
  };

  return (
    <Dialog
      open
      onOpenChange={(o) => (o ? undefined : onClose())}
      size="xl"
      title={SHAREPOINT_COPY.picker_title}
      description={SHAREPOINT_COPY.picker_hint}
      footer={
        <div className="sg-cpick__foot">
          {picks.length > 0 ? (
            <span className="sg-cpick__sel" data-testid="sharepoint-picker-selection">
              <strong>{CLOUD_PICKER_COPY.selected(picks.length)}</strong>
              <Bare type="button" className="sg-cpick__link" onClick={() => setPicks([])}>
                {CLOUD_PICKER_COPY.clear}
              </Bare>
            </span>
          ) : (
            <span className="sg-muted">{CLOUD_PICKER_COPY.hint}</span>
          )}
          <span style={{ flex: 1 }} />
          <Btn onClick={onClose}>{CLOUD_PICKER_COPY.cancel}</Btn>
          <Btn variant="primary" disabled={picks.length === 0} onClick={() => add(picks)} data-testid="sharepoint-picker-add">
            {CLOUD_PICKER_COPY.add(picks.length)}
          </Btn>
        </div>
      }
    >
      <div className="sg-cpick" data-testid="sharepoint-picker">
        <nav className="sg-cpick__rail" aria-label={SHAREPOINT_COPY.libraries}>
          <div className="sg-cpick__railhead">{SHAREPOINT_COPY.libraries}</div>
          {libraries.map((l) => (
            <Bare
              key={`${l.site_id}|${l.drive_id}`}
              type="button"
              className="sg-cpick__place"
              aria-current={l.drive_id === lib.drive_id && l.site_id === lib.site_id ? 'true' : undefined}
              onClick={() => switchTo(l)}
              data-testid={`sharepoint-library-${l.drive_id}`}
            >
              <Icon name="folder" size={15} /> {sharePointLibraryLabel(l)}
            </Bare>
          ))}
        </nav>
        <div className="sg-cpick__main">
          <div className="sg-cpick__tools">
            <nav aria-label={CLOUD_PICKER_COPY.folder_path} className="sg-cpick__crumbs">
              {search !== null ? (
                <span className="sg-cpick__crumb sg-cpick__crumb--here">{CLOUD_PICKER_COPY.search_results}</span>
              ) : (
                <>
                  {path.length > 0 ? (
                    <Bare type="button" className="sg-cpick__crumb" onClick={() => setPath([])}>
                      {lib.name}
                    </Bare>
                  ) : (
                    <span className="sg-cpick__crumb sg-cpick__crumb--here">{lib.name}</span>
                  )}
                  {path.map((p, n) => (
                    <span key={p.id} style={{ display: 'inline-flex', alignItems: 'center' }}>
                      <span aria-hidden="true" className="sg-cpick__sep">
                        ›
                      </span>
                      {n < path.length - 1 ? (
                        <Bare type="button" className="sg-cpick__crumb" onClick={() => setPath(path.slice(0, n + 1))}>
                          {p.name}
                        </Bare>
                      ) : (
                        <span className="sg-cpick__crumb sg-cpick__crumb--here">{p.name}</span>
                      )}
                    </span>
                  ))}
                </>
              )}
            </nav>
            <label className="sg-cpick__search">
              <Icon name="search" size={14} />
              <Input unstyled type="text" aria-label={SHAREPOINT_COPY.search} placeholder={SHAREPOINT_COPY.search} value={query} maxLength={100} onChange={(e) => setQuery(e.target.value)} data-testid="sharepoint-picker-search" />
            </label>
          </div>
          <div className="sg-cpick__scroll">
            {error !== null ? <ErrorBox>{error}</ErrorBox> : null}
            {items === null && error === null ? <Loading /> : null}
            {items !== null ? (
              <table className="sg-cpick__table" aria-label={SHAREPOINT_COPY.picker_title}>
                <thead>
                  <tr>
                    <th style={{ width: 40 }} />
                    <th>{CLOUD_PICKER_COPY.name}</th>
                    <th style={{ width: 130 }}>{CLOUD_PICKER_COPY.modified}</th>
                    <th style={{ width: 90, textAlign: 'right' }}>{CLOUD_PICKER_COPY.size}</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((i) => {
                    const st = cloudItemState(i);
                    const on = picked.has(i.id);
                    const folderRow = i.kind === 'folder';
                    return (
                      <tr key={i.id} className={on ? 'sg-cpick__row sg-cpick__row--on' : 'sg-cpick__row'} onDoubleClick={() => (st.selectable ? add([{ id: i.id, name: i.name, size: i.size }]) : undefined)} data-testid={`sharepoint-row-${i.id}`}>
                        <td>{folderRow ? null : <Check aria-label={CLOUD_PICKER_COPY.select_label(i.name, on)} checked={on} disabled={!st.selectable} onChange={() => toggle(i)} />}</td>
                        <td className="sg-cpick__namecell">
                          <div className="sg-cpick__namerow">
                            <Bare
                              type="button"
                              className="sg-cpick__name"
                              style={{ opacity: st.reason !== null ? 0.55 : 1 }}
                              aria-label={folderRow ? CLOUD_PICKER_COPY.open_folder(i.name) : st.reason !== null ? `${i.name}, ${st.reason}` : CLOUD_PICKER_COPY.select_label(i.name, on)}
                              onClick={() => {
                                if (folderRow) {
                                  setQuery('');
                                  setSearch(null);
                                  setPath((p) => (search === null ? [...p, { id: i.id, name: i.name }] : [{ id: i.id, name: i.name }]));
                                } else if (st.selectable) toggle(i);
                              }}
                            >
                              <Icon name={folderRow ? 'folder' : 'doc'} size={15} />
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
