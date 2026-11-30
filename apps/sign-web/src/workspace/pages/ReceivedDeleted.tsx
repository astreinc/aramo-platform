import { useCallback, useEffect, useState } from 'react';
import { DELETED_GROUPS_COPY, inboxActionsOf } from '@aramo/sign-client';

import { errorMessage, inboxApi, isInboxItemNotFound, type InboxItem } from '../api';
import { Btn } from '../ui';

// WEB-DELETED-1 (Aramo-Sign-Web-Deleted-Groups-1-Directive-v1_0-LOCKED) WD-1 — the Deleted page's
// "Received" group, as the app's (APP-DELETED-1 AD-2): the documents the user removed from their
// inbox (GET /v1/sign/inbox?folder=deleted), each with Restore when the server's actions allow
// it (POST /v1/sign/inbox/:id/return-to-inbox). Per user only: the sender and other recipients
// never see a change. Restored items return to Waiting for me.
export function ReceivedDeleted({ toast }: { toast: (message: string) => void }) {
  const [items, setItems] = useState<InboxItem[] | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(() => {
    setError('');
    inboxApi.deleted().then(
      (d) => setItems([...d.waiting, ...d.completed, ...d.other]),
      (e: unknown) => setError(errorMessage(e)),
    );
  }, []);
  useEffect(load, [load]);

  const restore = async (i: InboxItem) => {
    setBusy(i.id);
    try {
      await inboxApi.returnToInbox(i.id);
      toast(DELETED_GROUPS_COPY.restored);
    } catch (e) {
      toast(isInboxItemNotFound(e) ? DELETED_GROUPS_COPY.gone : DELETED_GROUPS_COPY.failed);
    } finally {
      setBusy(null);
      load();
    }
  };

  return (
    <section data-testid="deleted-received" style={{ marginTop: 24 }}>
      <h2 style={{ fontSize: 15, fontWeight: 600, margin: '0 0 6px' }}>{DELETED_GROUPS_COPY.received_heading}</h2>
      <p className="sg-muted" style={{ marginTop: 0 }}>
        {DELETED_GROUPS_COPY.received_help}
      </p>
      {error !== '' ? <div className="sg-note">{error}</div> : null}
      {items === null && error === '' ? <div className="sg-muted">Loading…</div> : null}
      {items !== null ? (
        <div className="sg-card">
          {items.length === 0 ? (
            <div className="sg-empty">{DELETED_GROUPS_COPY.empty}</div>
          ) : (
            <table className="sg-table">
              <tbody>
                {items.map((i) => (
                  <tr key={i.id} data-testid={`deleted-received-row-${i.id}`}>
                    <td>
                      <strong>{i.subject}</strong>
                      <div className="sg-muted">{i.from ?? 'An Aramo Sign sender'}</div>
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      {inboxActionsOf(i).restore ? (
                        <Btn size="sm" disabled={busy !== null} onClick={() => void restore(i)} data-testid={`deleted-received-restore-${i.id}`}>
                          Restore
                        </Btn>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      ) : null}
    </section>
  );
}
