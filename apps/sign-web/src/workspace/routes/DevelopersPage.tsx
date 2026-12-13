import { useEffect, useState } from 'react';

// Aramo-Sign-Public-API-Phase-1-Directive-v1_0-LOCKED R-8 — sign.aramo.ai/developers: the public
// Sign API at a glance and the OpenAPI file. Both files under /developers/ are generated from
// openapi/sign.yaml (ci/scripts/generate-sign-public-openapi.ts); nothing here is hand-written API
// detail. Public page: no session.

interface McpTool {
  name: string;
  title: string;
  description: string;
  asks_first: boolean;
}

interface Operation {
  method: string;
  path: string;
  summary: string;
}

export function DevelopersPage() {
  const [ops, setOps] = useState<Operation[] | null>(null);
  const [tools, setTools] = useState<McpTool[]>([]);
  useEffect(() => {
    let live = true;
    // MCP Phase 2 (R-14) — the tool list is generated from the server's one tool module.
    fetch('/developers/mcp-tools.json')
      .then((r) => (r.ok ? (r.json() as Promise<McpTool[]>) : []))
      .then((t) => {
        if (live) setTools(t);
      })
      .catch(() => undefined);
    fetch('/developers/operations.json')
      .then((r) => (r.ok ? (r.json() as Promise<Operation[]>) : []))
      .then((o) => {
        if (live) setOps(o);
      })
      .catch(() => {
        if (live) setOps([]);
      });
    return () => {
      live = false;
    };
  }, []);
  return (
    <main className="sg-page" style={{ maxWidth: 860, margin: '32px auto', padding: '0 16px' }} data-testid="developers">
      <h1 className="sg-h1">Aramo Sign API</h1>
      <p>
        Send agreements for signature from your own systems, and get told when they are signed. The full reference is the OpenAPI file:{' '}
        <a href="/developers/openapi.yaml" download>
          openapi.yaml
        </a>
        .
      </p>
      <h2>Getting access</h2>
      <ul>
        <li>An Aramo Sign admin registers your application in Settings → Integrations, or adds an application Aramo offers.</li>
        <li>
          Server to server: <code>POST /v1/sign/oauth/token</code> with <code>grant_type=client_credentials</code>.
        </li>
        <li>
          Acting for a person: send them to <code>https://sign.aramo.ai/sign/oauth/authorize</code> (authorization code with PKCE S256), then exchange the code at the token
          endpoint. Refresh tokens rotate. People can disconnect your app at any time.
        </li>
        <li>Access tokens last 5 minutes. Applications can never sign for a person.</li>
      </ul>
      <h2>Limits and safety</h2>
      <ul>
        <li>600 requests a minute per installation; 60 token requests a minute per client. Over the limit you get 429 with Retry-After.</li>
        <li>
          Send an <code>Idempotency-Key</code> header on POST requests to make retries safe.
        </li>
        <li>
          Webhooks are signed: HMAC-SHA256 over <code>timestamp.body</code> with your subscription’s secret (headers <code>x-aramo-sign-timestamp</code>,{' '}
          <code>x-aramo-sign-signature</code>). Deduplicate on <code>x-aramo-sign-event-id</code>.
        </li>
      </ul>
      <h2>AI assistants (MCP)</h2>
      <p>
        Connect an AI assistant that supports the Model Context Protocol to <code>https://sign.aramo.ai/mcp</code>. The assistant signs in as the person, who allows it
        on the Aramo Sign consent page; it then acts only as that person. It can never sign for anyone, and before sending or voiding it shows a summary and asks.
      </p>
      {tools.length > 0 ? (
        <table className="sg-table" data-testid="developers-mcp-tools">
          <tbody>
            {tools.map((t) => (
              <tr key={t.name}>
                <td>
                  <code>{t.name}</code>
                </td>
                <td>
                  {t.description}
                  {t.asks_first ? ' (asks the person first)' : ''}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      <h2>Operations</h2>
      {ops === null ? (
        <p>Loading…</p>
      ) : (
        <table className="sg-table" data-testid="developers-operations">
          <tbody>
            {ops.map((o) => (
              <tr key={`${o.method} ${o.path}`}>
                <td>
                  <code>{o.method}</code>
                </td>
                <td>
                  <code>{o.path}</code>
                </td>
                <td>{o.summary}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </main>
  );
}
