import { All, Controller, Get, Param, Post, Req, Res } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import type { AuthContextType } from '@aramo/auth';
import { SignAgentRepository, runAsIntegration, signBaseUrl } from '@aramo/sign';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Request, Response } from 'express';

import { NativeAramoSignatureProvider } from '../native-aramo-signature.provider.js';
import { DEFAULT_SIGN_PUBLIC_URL, SIGN_MCP_AUDIENCE, digest, mcpResourceUrl } from '../integrations/credentials.js';
import { SIGN_MCP_FEATURE } from '../integrations/public-api.gate.js';
import { SignApiGuard } from '../integrations/sign-api.guard.js';
import { withTemplateUse } from '../integrations/sign-api.service.js';

import { MCP_INSTRUCTIONS, MCP_SERVER_INFO, MCP_TOOLS, type McpToolName } from './mcp-tools.js';
import { McpToolsService } from './mcp-tools.service.js';

// Aramo-Sign-MCP-Phase-2-Directive-v1_0-LOCKED R-1, R-3, R-12, R-13 — the MCP endpoint
// (https://sign.aramo.ai/mcp): Streamable HTTP, stateless, JSON responses. Every request
// authenticates with an MCP-audience Sign token (the ONE token rule, SignApiGuard.resolve) and
// runs as that person with audit via=AGENT. A request without a valid token gets 401 with the
// RFC 9728 resource-metadata pointer, so an assistant can discover how to sign in.

export const MCP_LIMIT_PER_GRANT_PER_MINUTE = 120;

const publicBase = (): string => (signBaseUrl() ?? DEFAULT_SIGN_PUBLIC_URL).replace(/\/+$/, '');

@Controller('mcp')
export class SignMcpController {
  constructor(
    private readonly tokens: SignApiGuard,
    private readonly tools: McpToolsService,
  ) {}

  @Post()
  async handle(@Req() req: Request & { requestId?: string }, @Res() res: Response): Promise<void> {
    const requestId = req.requestId ?? 'unknown';
    let resolved;
    try {
      resolved = await this.tokens.resolve(req.header('authorization'), requestId, { audience: SIGN_MCP_AUDIENCE, feature: SIGN_MCP_FEATURE, res, perGrantLimit: MCP_LIMIT_PER_GRANT_PER_MINUTE });
    } catch (e) {
      const status = e instanceof AramoError ? e.statusCode : 500;
      if (status === 401) res.setHeader('WWW-Authenticate', `Bearer resource_metadata="${publicBase()}/.well-known/oauth-protected-resource"`);
      const reason = e instanceof AramoError ? (e.context.details?.['reason'] as string | undefined) : undefined;
      res.status(status).json({ error: reason ?? (status === 401 ? 'invalid_token' : 'server_error'), error_description: e instanceof Error ? e.message : 'error' });
      return;
    }
    const { authContext, integration } = resolved;
    if (integration.mode !== 'USER') {
      res.status(403).json({ error: 'insufficient_scope', error_description: 'AI assistants act for a signed-in person only' });
      return;
    }
    const server = this.serverFor(authContext, requestId);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await runAsIntegration({ application_id: integration.application_id, installation_id: integration.installation_id, mode: 'USER', via: 'AGENT' }, async () => {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    });
  }

  // Stateless server: no GET stream and no session to delete.
  @All()
  notAllowed(@Res() res: Response): void {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ error: 'method_not_allowed', error_description: 'Use POST (Streamable HTTP, stateless).' });
  }

  private serverFor(auth: AuthContextType, requestId: string): McpServer {
    const server = new McpServer(MCP_SERVER_INFO, { instructions: MCP_INSTRUCTIONS });
    for (const tool of MCP_TOOLS) {
      server.registerTool(
        tool.name,
        {
          title: tool.title,
          description: tool.description,
          inputSchema: tool.input,
          annotations: { title: tool.title, readOnlyHint: tool.readOnly, destructiveHint: tool.destructive, openWorldHint: false },
        },
        async (args: Record<string, unknown>) => {
          if (!auth.scopes.includes(tool.scope)) {
            return { isError: true, content: [{ type: 'text' as const, text: `This needs a permission you did not give this app (${tool.scope}).` }] };
          }
          try {
            const run = this.tools[tool.name as McpToolName] as (a: AuthContextType, i: never, r: string) => Promise<Record<string, unknown>>;
            const out = await run.call(this.tools, withTemplateUse(auth), args as never, requestId);
            return { content: [{ type: 'text' as const, text: JSON.stringify(out, null, 2) }], structuredContent: out };
          } catch (e) {
            const reason = e instanceof AramoError ? (e.context.details?.['reason'] as string | undefined) : undefined;
            const message = e instanceof Error ? e.message : 'Something went wrong.';
            return { isError: true, content: [{ type: 'text' as const, text: reason !== undefined ? `${message} (${reason})` : message }] };
          }
        },
      );
    }
    return server;
  }
}

// R-3 — discovery: RFC 9728 protected-resource metadata and RFC 8414 authorization-server metadata.
@Controller('.well-known')
export class SignOAuthMetadataController {
  @Get('oauth-protected-resource')
  resource(@Res() res: Response): void {
    const base = publicBase();
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.json({
      resource: mcpResourceUrl(base),
      authorization_servers: [base],
      bearer_methods_supported: ['header'],
      scopes_supported: ['sign:envelope:read', 'sign:envelope:create', 'sign:envelope:send'],
      resource_name: 'Aramo Sign',
      resource_documentation: `${base}/developers`,
    });
  }

  @Get('oauth-protected-resource/mcp')
  resourceForPath(@Res() res: Response): void {
    this.resource(res);
  }

  @Get('oauth-authorization-server')
  authorizationServer(@Res() res: Response): void {
    const base = publicBase();
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.json({
      issuer: base,
      authorization_endpoint: `${base}/sign/oauth/authorize`,
      token_endpoint: `${base}/v1/sign/oauth/token`,
      revocation_endpoint: `${base}/v1/sign/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      revocation_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      scopes_supported: ['sign:envelope:read', 'sign:envelope:create', 'sign:envelope:send'],
      service_documentation: `${base}/developers`,
    });
  }
}

// R-8 — the signed-copy link: a 10-minute capability for ONE envelope's executed documents of
// the person who asked. The link itself is the authority (like the recipient /d/ link).
@Controller('v1/sign/api/copies')
export class SignAgentCopyController {
  constructor(
    private readonly links: SignAgentRepository,
    private readonly provider: NativeAramoSignatureProvider,
  ) {}

  @Get(':token/:index')
  async download(@Param('token') token: string, @Param('index') index: string, @Res() res: Response): Promise<void> {
    const link = /^sgd_[A-Za-z0-9_-]{20,}$/.test(token) ? await this.links.findDownloadLink(digest(token)) : null;
    const i = Number(index);
    if (link === null || link.expires_at <= new Date() || !Number.isInteger(i) || i < 0) {
      res.status(404).json({ error: 'not_found', error_description: 'This link has expired. Ask for a new one.' });
      return;
    }
    let bundle;
    try {
      bundle = await this.provider.getExecutedArtifacts(link.tenant_id, link.envelope_id);
    } catch {
      res.status(404).json({ error: 'not_found', error_description: 'The signed copy is no longer available.' });
      return;
    }
    const doc = bundle.documents[i];
    if (doc === undefined) {
      res.status(404).json({ error: 'not_found', error_description: 'No such document.' });
      return;
    }
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="signed-${i + 1}.pdf"`);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.send(Buffer.from(doc.executed_base64, 'base64'));
  }
}
