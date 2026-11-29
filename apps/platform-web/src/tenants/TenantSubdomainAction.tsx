import { useState } from 'react';
import { Button, useToast } from '@aramo/fe-foundation';
import { SUBDOMAIN_COPY, checkSubdomain, suggestSubdomainFromEmail } from '@aramo/tenant-address';

import { ConfirmDialog, FieldText } from '../components';
import { platformApi } from '../platform-api';

import { subdomainErrorMessage } from './tenant-errors';

// SUBDOMAIN-1 (LOCKED) S-5 — the console's "Set subdomain" for a slug-less BUSINESS
// tenant (the caller gates on platform:tenant:lifecycle:manage). Set-once: the server
// refuses a change. The field is prefilled with the registrable name of the tenant's
// claimed email domain (never the organization name); the shared rule
// (@aramo/tenant-address) checks the format, the server checks availability.

/** Whether the action is offered: no address yet, a BUSINESS tenant, and the lifecycle scope. */
export function canSetSubdomain(t: { readonly slug: string | null; readonly kind: string }, canLifecycle: boolean): boolean {
  return canLifecycle && t.slug === null && t.kind === 'BUSINESS';
}

export function TenantSubdomainAction({
  tenantId,
  tenantName,
  onDone,
}: {
  readonly tenantId: string;
  readonly tenantName: string;
  readonly onDone: () => void;
}) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const start = async (): Promise<void> => {
    setError(null);
    setValue('');
    setOpen(true);
    // Prefill from the tenant's claimed email domain when the claim can be read.
    try {
      const d = await platformApi.getTenantDomain(tenantId);
      const domain = d.domain_claim?.domain;
      const proposed = domain === undefined ? null : suggestSubdomainFromEmail(`owner@${domain}`);
      if (proposed !== null) setValue((v) => (v === '' ? proposed : v));
    } catch {
      // No suggestion: the operator types the address.
    }
  };

  const check = value === '' ? null : checkSubdomain(value);
  const formatError = check !== null && !check.ok ? SUBDOMAIN_COPY[check.reason] : null;

  const commit = async (): Promise<void> => {
    if (check === null || !check.ok) return;
    setBusy(true);
    setError(null);
    try {
      const res = await platformApi.setTenantSubdomain(tenantId, check.subdomain);
      setOpen(false);
      toast.show(`${tenantName} now uses ${res.host ?? `${check.subdomain}.aramo.ai`}.`);
      onDone();
    } catch (e) {
      setError(subdomainErrorMessage(e) ?? (e instanceof Error && e.message ? e.message : 'Couldn’t set the subdomain. Try again.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Button variant="secondary" size="sm" data-testid="set-subdomain" onClick={() => void start()}>
        Set subdomain
      </Button>
      {open ? (
        <ConfirmDialog
          open
          onOpenChange={(o) => {
            if (!o && !busy) setOpen(false);
          }}
          title="Set subdomain"
          consequence={
            <>
              The organization signs in at this address. It can’t be changed later. Org Home sign-in on the new
              address also needs the operator Cognito step (doc/runbooks/RELEASE-app-home-org.md).
            </>
          }
          commitLabel="Set subdomain"
          canCommit={check !== null && check.ok}
          busy={busy}
          onCommit={() => void commit()}
          error={error}
        >
          <FieldText
            label="Subdomain"
            required
            mono
            maxLength={40}
            value={value}
            placeholder="e.g. acme"
            helper={formatError ?? (check !== null && check.ok ? `${check.subdomain}.aramo.ai` : 'Lowercase letters, numbers and hyphens.')}
            onChange={(v) => {
              setValue(v.toLowerCase());
              setError(null);
            }}
          />
        </ConfirmDialog>
      ) : null}
    </>
  );
}
