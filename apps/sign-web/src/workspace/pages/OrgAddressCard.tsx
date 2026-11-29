import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError } from '@aramo/fe-foundation';
import { SUBDOMAIN_COPY, SUBDOMAIN_FIELD_COPY, checkSubdomain, subdomainHost, type SubdomainReason } from '@aramo/tenant-address';

import { subdomainApi, type SubdomainApi } from '../subdomain-api';
import { Btn, ErrorBox, Field, Loading, TextIn } from '../ui';

// SUBDOMAIN-1 (LOCKED) S-6 — "Choose your Aramo address", shown to the organization
// OWNER in Settings → Users & roles while the organization has none. The same rule
// (@aramo/tenant-address), suggestion and live check as signup; the server decides.
// Once set, the page reloads so the Organization links (built from the address)
// appear. Set-once: it can't be changed here later.

const CHECK_DELAY_MS = 350;

function reasonOf(e: unknown): SubdomainReason | null {
  if (!(e instanceof ApiError)) return null;
  const d = e.details ?? {};
  const r = (typeof d['subdomain_reason'] === 'string' ? d['subdomain_reason'] : d['reason']) as string | undefined;
  return r !== undefined && r in SUBDOMAIN_COPY ? (r as SubdomainReason) : null;
}

function messageFor(e: unknown): string {
  const reason = reasonOf(e);
  if (reason !== null) return SUBDOMAIN_COPY[reason];
  if (e instanceof ApiError && e.status === 403) return 'Only the organization owner can choose the Aramo address.';
  return 'Something went wrong. Try again.';
}

export function OrgAddressCard({ api = subdomainApi, onDone = () => window.location.reload() }: { api?: SubdomainApi; onDone?: () => void }) {
  const [loading, setLoading] = useState(true);
  const [value, setValue] = useState('');
  const [hint, setHint] = useState<{ ok: boolean; text: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const seq = useRef(0);

  useEffect(() => {
    let live = true;
    api
      .status()
      .then((s) => {
        if (!live) return;
        if (s.suggestion !== null) setValue(s.suggestion);
      })
      .catch(() => undefined)
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [api]);

  // Live check: the shared format rule at once, the server's availability after a pause.
  useEffect(() => {
    if (loading || value.trim() === '') {
      setHint(null);
      return;
    }
    const format = checkSubdomain(value);
    if (!format.ok) {
      setHint({ ok: false, text: SUBDOMAIN_COPY[format.reason] });
      return;
    }
    const mine = ++seq.current;
    setHint({ ok: true, text: SUBDOMAIN_FIELD_COPY.checking });
    const t = setTimeout(() => {
      api
        .check(format.subdomain)
        .then((a) => {
          if (mine !== seq.current) return;
          setHint(a.available ? { ok: true, text: SUBDOMAIN_FIELD_COPY.available } : { ok: false, text: SUBDOMAIN_COPY[a.reason ?? 'subdomain_taken'] });
        })
        .catch(() => mine === seq.current && setHint(null));
    }, CHECK_DELAY_MS);
    return () => clearTimeout(t);
  }, [api, value, loading]);

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const format = checkSubdomain(value);
    if (!format.ok) return setError(SUBDOMAIN_COPY[format.reason]);
    setBusy(true);
    setError(null);
    try {
      const s = await api.set(format.subdomain);
      setDone(s.host ?? subdomainHost(format.subdomain));
      onDone();
    } catch (err) {
      setError(messageFor(err));
    } finally {
      setBusy(false);
    }
  };

  if (loading) return <Loading />;
  if (done !== null) {
    return (
      <p className="sg-help" data-testid="org-address-done">
        Your organization’s Aramo address is <b>{done}</b>.
      </p>
    );
  }
  return (
    <form onSubmit={onSubmit} data-testid="org-address-form">
      <p className="sg-help" style={{ marginTop: 0 }}>
        Choose your organization’s Aramo address to manage users and product access for every Aramo app.
      </p>
      <Field label={SUBDOMAIN_FIELD_COPY.label} htmlFor="org-address" help={hint === null ? SUBDOMAIN_FIELD_COPY.help : undefined} error={hint !== null && !hint.ok ? hint.text : undefined}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <TextIn
            id="org-address"
            value={value}
            maxLength={40}
            autoComplete="off"
            spellCheck={false}
            aria-describedby="org-address-suffix"
            onChange={(e) => setValue(e.target.value.toLowerCase())}
            data-testid="org-address-input"
          />
          <span id="org-address-suffix" className="sg-help">
            .aramo.ai
          </span>
        </div>
      </Field>
      {hint !== null && hint.ok ? (
        <p className="sg-help" data-testid="org-address-hint">
          {hint.text}
        </p>
      ) : null}
      {error !== null ? <ErrorBox>{error}</ErrorBox> : null}
      <Btn type="submit" variant="primary" size="sm" disabled={busy || (hint !== null && !hint.ok)} data-testid="org-address-save">
        {busy ? 'Saving…' : 'Save address'}
      </Btn>
      <p className="sg-help">It can’t be changed later.</p>
    </form>
  );
}
