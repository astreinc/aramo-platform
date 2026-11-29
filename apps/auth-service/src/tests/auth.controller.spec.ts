import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AramoError } from '@aramo/common';
import type { EffectiveAuthorizationResolver } from '@aramo/auth';
import type { IdentityAuditService } from '@aramo/identity';
import type { RefreshTokenDto, RefreshTokenService } from '@aramo/auth-storage';
import { AuthController } from '@aramo/auth-core';
import type { CookieVerifierService } from '@aramo/auth-core';
import type { HostBaseResolver } from '@aramo/auth-core';
import type { PkceService } from '@aramo/auth-core';
import type { RefreshOrchestratorService } from '@aramo/auth-core';
import type { SessionOrchestratorService } from '@aramo/auth-core';

import { IdentityAuditSinkAdapter } from '../app/auth/identity-audit-sink.adapter.js';

const USER_ID = '01900000-0000-7000-8000-000000000001';
const TENANT_ID = '01900000-0000-7000-8000-0000000000aa';

interface FakeResponse {
  cookie: ReturnType<typeof vi.fn>;
  status: ReturnType<typeof vi.fn>;
  end: ReturnType<typeof vi.fn>;
  redirect: ReturnType<typeof vi.fn>;
}

function makeRes(): FakeResponse {
  const res = {
    cookie: vi.fn(),
    status: vi.fn(),
    end: vi.fn(),
    redirect: vi.fn(),
  };
  res.status.mockReturnValue(res);
  return res as FakeResponse;
}

function makeController(
  overrides: Partial<{
    pkce: PkceService;
    sessionOrch: SessionOrchestratorService;
    refreshOrch: RefreshOrchestratorService;
    cookieVerifier: CookieVerifierService;
    refreshTokens: RefreshTokenService;
    audit: IdentityAuditService;
    hostBase: HostBaseResolver;
    authzResolver: EffectiveAuthorizationResolver;
  }> = {},
): AuthController {
  // PR-3.1: default HostBaseResolver resolves to no derivation (env fallback),
  // so tests that don't exercise host-derivation behave exactly as before.
  const defaultHostBase = {
    resolve: vi.fn().mockResolvedValue({ derivedBase: null, identityProvider: null }),
  } as unknown as HostBaseResolver;
  // PR-4 §3.1 provider substitution: the controller now depends on the AuditSink
  // port; wrap the SAME audit mock in the REAL adapter so `audit.writeEvent`
  // assertions (logout session.revoked) fire through it unchanged.
  const auditSink = new IdentityAuditSinkAdapter(
    overrides.audit ?? ({} as IdentityAuditService),
  );
  // HF-AUTH-1 — /session resolves scopes server-side via the resolver port; default
  // to an ok-resolver returning the canonical session scope.
  const defaultResolver = {
    resolve: vi.fn().mockResolvedValue({ status: 'ok', scopes: ['auth:session:read'] }),
  } as unknown as EffectiveAuthorizationResolver;
  return new AuthController(
    overrides.pkce ?? ({} as PkceService),
    overrides.sessionOrch ?? ({} as SessionOrchestratorService),
    overrides.refreshOrch ?? ({} as RefreshOrchestratorService),
    overrides.cookieVerifier ?? ({} as CookieVerifierService),
    overrides.refreshTokens ?? ({} as RefreshTokenService),
    auditSink,
    overrides.hostBase ?? defaultHostBase,
    overrides.authzResolver ?? defaultResolver,
  );
}

describe('AuthController.session', () => {
  // Test 36: /session verifies cookie, returns 6-field SessionResponse.
  it('returns the 6-field SessionResponseDto on successful verification', async () => {
    const cookieVerifier = {
      verify: vi.fn().mockResolvedValue({
        sub: USER_ID,
        consumer_type: 'recruiter',
        tenant_id: TENANT_ID,
        // HF-AUTH-1 — compact cookie: authz_version, no scopes. /session resolves
        // the scopes for the response body via the resolver (default ok-resolver).
        authz_version: 1,
        iat: 1_700_000_000,
        exp: 1_700_000_900,
      }),
    } as unknown as CookieVerifierService;
    const ctl = makeController({ cookieVerifier });
    const req = {
      cookies: { aramo_access_token: 'a.jwt' },
      requestId: 'req-1',
    } as never;
    const result = await ctl.session('recruiter', req);
    expect(Object.keys(result).sort()).toEqual([
      'consumer_type',
      'exp',
      'iat',
      'scopes',
      'sub',
      'tenant_id',
    ]);
    expect(result.sub).toBe(USER_ID);
    expect(result.consumer_type).toBe('recruiter');
  });

  // Test 37: consumer mismatch → INVALID_TOKEN.
  it('throws AramoError(INVALID_TOKEN, 401) on path/JWT consumer mismatch', async () => {
    const cookieVerifier = {
      verify: vi.fn().mockResolvedValue({
        sub: USER_ID,
        consumer_type: 'portal',
        tenant_id: TENANT_ID,
        scopes: [],
        iat: 1,
        exp: 2,
      }),
    } as unknown as CookieVerifierService;
    const ctl = makeController({ cookieVerifier });
    const req = {
      cookies: { aramo_access_token: 'jwt' },
      requestId: 'r',
    } as never;
    await expect(ctl.session('recruiter', req)).rejects.toBeInstanceOf(AramoError);
    await expect(ctl.session('recruiter', req)).rejects.toMatchObject({
      code: 'INVALID_TOKEN',
      statusCode: 401,
    });
  });

  // AUTH-SIGNIN-1 Amendment M-A1 — a native (Bearer-only) token presented as the
  // browser session cookie is refused; the two credential families stay apart.
  it('refuses a native token presented as the browser session cookie (401 native_token_on_browser_route)', async () => {
    const cookieVerifier = {
      verify: vi.fn().mockResolvedValue({
        sub: USER_ID,
        consumer_type: 'sign',
        tenant_id: TENANT_ID,
        authz_version: 1,
        client: 'native',
        iat: 1,
        exp: 2,
      }),
    } as unknown as CookieVerifierService;
    const ctl = makeController({ cookieVerifier });
    const req = { cookies: { aramo_access_token_sign: 'jwt' }, requestId: 'r' } as never;
    await expect(ctl.session('sign', req)).rejects.toMatchObject({
      code: 'INVALID_TOKEN',
      statusCode: 401,
      context: { details: { reason: 'native_token_on_browser_route' } },
    });
  });

  it('throws AramoError(INVALID_TOKEN, 401) when access cookie is missing', async () => {
    const cookieVerifier = {
      verify: vi.fn(),
    } as unknown as CookieVerifierService;
    const ctl = makeController({ cookieVerifier });
    const req = { cookies: {}, requestId: 'r', get: () => undefined } as never;
    await expect(ctl.session('recruiter', req)).rejects.toMatchObject({
      code: 'INVALID_TOKEN',
      statusCode: 401,
    });
  });
});

describe('AuthController.logout (idempotent)', () => {
  // Test 38: logout returns 204 even with missing cookie.
  it('returns 204 and clears cookies even with missing refresh cookie', async () => {
    const refreshTokens = {
      findByHash: vi.fn(),
      revoke: vi.fn(),
    } as unknown as RefreshTokenService;
    const audit = {
      writeEvent: vi.fn(),
    } as unknown as IdentityAuditService;
    const ctl = makeController({ refreshTokens, audit });
    const res = makeRes();
    const req = { cookies: {}, requestId: 'r', get: () => undefined } as never;

    await ctl.logout('recruiter', req, res as never);

    expect(refreshTokens.findByHash).not.toHaveBeenCalled();
    expect(audit.writeEvent).not.toHaveBeenCalled();
    expect(res.cookie).toHaveBeenCalledTimes(4); // clear access + refresh (consumer-isolated name + legacy name each — D-ORG-4)
    expect(res.status).toHaveBeenCalledWith(204);
    expect(res.end).toHaveBeenCalledTimes(1);
  });

  it('revokes the matching token and emits identity.session.revoked when cookie present', async () => {
    const found: RefreshTokenDto = {
      id: 'rt-1',
      user_id: USER_ID,
      tenant_id: TENANT_ID,
      consumer_type: 'recruiter',
      token_hash: 'h',
      created_at: '',
      updated_at: '',
      expires_at: '',
      revoked_at: null,
      replaced_by_id: null,
    };
    const refreshTokens = {
      findByHash: vi.fn().mockResolvedValue(found),
      revoke: vi.fn().mockResolvedValue(found),
    } as unknown as RefreshTokenService;
    const audit = {
      writeEvent: vi.fn().mockResolvedValue(undefined),
    } as unknown as IdentityAuditService;
    const ctl = makeController({ refreshTokens, audit });
    const res = makeRes();
    const req = {
      cookies: { aramo_refresh_token: 'plaintext' },
      requestId: 'r',
    } as never;

    await ctl.logout('recruiter', req, res as never);

    expect(refreshTokens.revoke).toHaveBeenCalledWith({ id: 'rt-1' });
    expect(audit.writeEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event_type: 'identity.session.revoked',
        actor_type: 'user',
        payload: { reason: 'logout' },
      }),
    );
    expect(res.status).toHaveBeenCalledWith(204);
  });

  it('skips revocation silently when refresh-token consumer does not match path consumer (LO.2.s)', async () => {
    const found: RefreshTokenDto = {
      id: 'rt-1',
      user_id: USER_ID,
      tenant_id: TENANT_ID,
      consumer_type: 'portal',
      token_hash: 'h',
      created_at: '',
      updated_at: '',
      expires_at: '',
      revoked_at: null,
      replaced_by_id: null,
    };
    const refreshTokens = {
      findByHash: vi.fn().mockResolvedValue(found),
      revoke: vi.fn(),
    } as unknown as RefreshTokenService;
    const audit = {
      writeEvent: vi.fn(),
    } as unknown as IdentityAuditService;
    const ctl = makeController({ refreshTokens, audit });
    const res = makeRes();
    const req = {
      cookies: { aramo_refresh_token: 'plaintext' },
      requestId: 'r',
    } as never;

    await ctl.logout('recruiter', req, res as never);

    expect(refreshTokens.revoke).not.toHaveBeenCalled();
    expect(audit.writeEvent).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(204);
  });
});

describe('AuthController.logoutRedirect (§5 D3 — Cognito SSO logout)', () => {
  const DOMAIN = 'aramo.auth.example.test';
  const CLIENT_ID = 'client-abc';
  const SIGNOUT = 'https://app.staging.example.test/login';

  function withEnv(
    env: Record<string, string | undefined>,
    fn: () => Promise<void>,
  ): Promise<void> {
    const keys = Object.keys(env);
    const prev = keys.map((k) => [k, process.env[k]] as const);
    for (const k of keys) {
      if (env[k] === undefined) delete process.env[k];
      else process.env[k] = env[k];
    }
    return fn().finally(() => {
      for (const [k, v] of prev) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
  }

  it('302-redirects to the Cognito hosted-UI /logout with client_id + the REGISTERED logout_uri', async () => {
    await withEnv(
      {
        AUTH_COGNITO_DOMAIN: DOMAIN,
        AUTH_COGNITO_CLIENT_ID: CLIENT_ID,
        AUTH_COGNITO_SIGNOUT_REDIRECT: SIGNOUT,
      },
      async () => {
        const ctl = makeController();
        const res = makeRes();
        const req = { cookies: {}, requestId: 'r', get: () => undefined } as never;

        await ctl.logoutRedirect('recruiter', req, res as never);

        expect(res.redirect).toHaveBeenCalledTimes(1);
        const [status, location] = res.redirect.mock.calls[0] as [
          number,
          string,
        ];
        expect(status).toBe(302);
        const url = new URL(location);
        expect(url.origin).toBe(`https://${DOMAIN}`);
        expect(url.pathname).toBe('/logout');
        expect(url.searchParams.get('client_id')).toBe(CLIENT_ID);
        // The return URL is the REGISTERED env value, NOT anything from the
        // request — the open-redirect guard.
        expect(url.searchParams.get('logout_uri')).toBe(SIGNOUT);
      },
    );
  });

  it('uses the configured logout_uri even if the request carries one (NOT user-controllable)', async () => {
    await withEnv(
      {
        AUTH_COGNITO_DOMAIN: DOMAIN,
        AUTH_COGNITO_CLIENT_ID: CLIENT_ID,
        AUTH_COGNITO_SIGNOUT_REDIRECT: SIGNOUT,
      },
      async () => {
        const ctl = makeController();
        const res = makeRes();
        // An attacker-supplied logout_uri in the query must be ignored.
        const req = {
          cookies: {},
          requestId: 'r',
          query: { logout_uri: 'https://evil.example.test/phish' },
          get: () => undefined,
        } as never;

        await ctl.logoutRedirect('recruiter', req, res as never);

        const location = (res.redirect.mock.calls[0] as [number, string])[1];
        expect(location).toContain(encodeURIComponent(SIGNOUT));
        expect(location).not.toContain('evil.example.test');
      },
    );
  });

  it('throws 500 (signout_redirect_missing) when AUTH_COGNITO_SIGNOUT_REDIRECT is unset — no fallback', async () => {
    await withEnv(
      {
        AUTH_COGNITO_DOMAIN: DOMAIN,
        AUTH_COGNITO_CLIENT_ID: CLIENT_ID,
        AUTH_COGNITO_SIGNOUT_REDIRECT: undefined,
      },
      async () => {
        const ctl = makeController();
        const res = makeRes();
        const req = { cookies: {}, requestId: 'r', get: () => undefined } as never;

        await expect(
          ctl.logoutRedirect('recruiter', req, res as never),
        ).rejects.toMatchObject({
          code: 'INTERNAL_ERROR',
          context: { details: { reason: 'signout_redirect_missing' } },
        });
        expect(res.redirect).not.toHaveBeenCalled();
      },
    );
  });

  it('throws 500 (cognito_env_missing) when domain/client are unset', async () => {
    await withEnv(
      {
        AUTH_COGNITO_DOMAIN: undefined,
        AUTH_COGNITO_CLIENT_ID: undefined,
        AUTH_COGNITO_SIGNOUT_REDIRECT: SIGNOUT,
      },
      async () => {
        const ctl = makeController();
        const res = makeRes();
        const req = { cookies: {}, requestId: 'r', get: () => undefined } as never;

        await expect(
          ctl.logoutRedirect('recruiter', req, res as never),
        ).rejects.toMatchObject({
          code: 'INTERNAL_ERROR',
          context: { details: { reason: 'cognito_env_missing' } },
        });
        expect(res.redirect).not.toHaveBeenCalled();
      },
    );
  });

  it('rejects an invalid consumer with VALIDATION_ERROR (400)', async () => {
    await withEnv(
      {
        AUTH_COGNITO_DOMAIN: DOMAIN,
        AUTH_COGNITO_CLIENT_ID: CLIENT_ID,
        AUTH_COGNITO_SIGNOUT_REDIRECT: SIGNOUT,
      },
      async () => {
        const ctl = makeController();
        const res = makeRes();
        const req = { cookies: {}, requestId: 'r', get: () => undefined } as never;

        await expect(
          ctl.logoutRedirect('not-a-consumer', req, res as never),
        ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400 });
      },
    );
  });

  it('is a cookie-less idempotent no-op (already-logged-out → still a clean 302)', async () => {
    await withEnv(
      {
        AUTH_COGNITO_DOMAIN: DOMAIN,
        AUTH_COGNITO_CLIENT_ID: CLIENT_ID,
        AUTH_COGNITO_SIGNOUT_REDIRECT: SIGNOUT,
      },
      async () => {
        const refreshTokens = {
          findByHash: vi.fn(),
          revoke: vi.fn(),
        } as unknown as RefreshTokenService;
        const ctl = makeController({ refreshTokens });
        const res = makeRes();
        // No cookies at all — an already-logged-out browser.
        const req = { cookies: {}, requestId: 'r', get: () => undefined } as never;

        await ctl.logoutRedirect('recruiter', req, res as never);

        // No token lookup / revocation: the redirect reveals nothing.
        expect(refreshTokens.findByHash).not.toHaveBeenCalled();
        expect(res.redirect).toHaveBeenCalledTimes(1);
        expect(res.cookie).not.toHaveBeenCalled();
      },
    );
  });
});

describe('AuthController.callback (orchestrator-result mapping)', () => {
  it('on success: sets cookies, clears pkce_state, redirects 302 to the CONFIGURED target', async () => {
    // The redirect target is per-environment config (the frontend origin for
    // THIS env), NOT a hardcoded literal. Set it and assert the 302 uses the
    // exact configured value.
    const CONFIGURED = 'https://app.staging.example.test/';
    const prev = process.env['AUTH_POST_LOGIN_REDIRECT'];
    process.env['AUTH_POST_LOGIN_REDIRECT'] = CONFIGURED;
    try {
      const sessionOrch = {
        handleCallback: vi.fn().mockResolvedValue({
          kind: 'success',
          accessJwt: 'a.b.c',
          refreshTokenPlaintext: 'rt-plain',
        }),
      } as unknown as SessionOrchestratorService;
      const ctl = makeController({ sessionOrch });
      const res = makeRes();
      const req = {
        cookies: { aramo_pkce_state: 'cipher' },
        requestId: 'r',
        get: () => undefined,
      } as never;
      await ctl.callback(
        'recruiter',
        'code',
        'state',
        undefined,
        undefined,
        req,
        res as never,
      );
      // 3 cookie operations: access, refresh, clear pkce
      expect(res.cookie).toHaveBeenCalledTimes(4); // clear pkce (consumer + legacy) + set access + set refresh — D-ORG-4
      // 302 to the CONFIGURED target — not a hardcoded localhost literal.
      expect(res.redirect).toHaveBeenCalledWith(302, CONFIGURED);
      expect(res.status).not.toHaveBeenCalledWith(204);
    } finally {
      if (prev === undefined) delete process.env['AUTH_POST_LOGIN_REDIRECT'];
      else process.env['AUTH_POST_LOGIN_REDIRECT'] = prev;
    }
  });

  // IC-2 PR-4 (F-5): the callback threads the CALLBACK host's class + context
  // into the orchestrator (compared there with the sealed login context).
  it('threads the callback host class + context into handleCallback', async () => {
    const prev = process.env['AUTH_POST_LOGIN_REDIRECT'];
    process.env['AUTH_POST_LOGIN_REDIRECT'] = 'https://app.example/';
    try {
      const handleCallback = vi.fn().mockResolvedValue({
        kind: 'success',
        accessJwt: 'a.b.c',
        refreshTokenPlaintext: 'rt-plain',
      });
      const hostBase = {
        resolve: vi.fn().mockResolvedValue({
          derivedBase: 'https://acme.aramo.ai',
          identityProvider: null,
          hostClass: 'TENANT',
          contextId: TENANT_ID,
        }),
      } as unknown as HostBaseResolver;
      const ctl = makeController({
        sessionOrch: { handleCallback } as unknown as SessionOrchestratorService,
        hostBase,
      });
      const req = {
        cookies: { aramo_pkce_state: 'cipher' },
        requestId: 'r',
        get: () => 'acme.aramo.ai',
      } as never;
      await ctl.callback('recruiter', 'code', 'state', undefined, undefined, req, makeRes() as never);
      expect(handleCallback).toHaveBeenCalledWith(
        expect.objectContaining({ consumer: 'recruiter', hostClass: 'TENANT', contextId: TENANT_ID }),
      );
    } finally {
      if (prev === undefined) delete process.env['AUTH_POST_LOGIN_REDIRECT'];
      else process.env['AUTH_POST_LOGIN_REDIRECT'] = prev;
    }
  });

  it('on success WITHOUT AUTH_POST_LOGIN_REDIRECT configured: throws 500 (no hardcoded fallback)', async () => {
    const prev = process.env['AUTH_POST_LOGIN_REDIRECT'];
    delete process.env['AUTH_POST_LOGIN_REDIRECT'];
    try {
      const sessionOrch = {
        handleCallback: vi.fn().mockResolvedValue({
          kind: 'success',
          accessJwt: 'a.b.c',
          refreshTokenPlaintext: 'rt-plain',
        }),
      } as unknown as SessionOrchestratorService;
      const ctl = makeController({ sessionOrch });
      const res = makeRes();
      const req = {
        cookies: { aramo_pkce_state: 'cipher' },
        requestId: 'r',
        get: () => undefined,
      } as never;
      await expect(
        ctl.callback('recruiter', 'code', 'state', undefined, undefined, req, res as never),
      ).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
        context: { details: { reason: 'post_login_redirect_missing' } },
      });
      // No silent localhost fallback redirect.
      expect(res.redirect).not.toHaveBeenCalled();
    } finally {
      if (prev === undefined) delete process.env['AUTH_POST_LOGIN_REDIRECT'];
      else process.env['AUTH_POST_LOGIN_REDIRECT'] = prev;
    }
  });

  // Inc-3 PR-3.5 (Workstream A) — callback errors become NAVIGATIONS (302 →
  // ${base}/login?error=CODE) when a validated base resolves, and fall back to
  // JSON (throw) when none does. Response-shape only: the codes are byte-
  // identical to the pre-3.5 throws.
  describe('callback errors → 302 /login?error= (Workstream A)', () => {
    const BASE = 'https://acme.aramo.ai';
    function validatedHostBase(): HostBaseResolver {
      return {
        resolve: vi
          .fn()
          .mockResolvedValue({ derivedBase: BASE, identityProvider: null }),
      } as unknown as HostBaseResolver;
    }
    function nullHostBase(): HostBaseResolver {
      return {
        resolve: vi
          .fn()
          .mockResolvedValue({ derivedBase: null, identityProvider: null }),
      } as unknown as HostBaseResolver;
    }
    async function run(
      result: unknown,
      hostBase: HostBaseResolver,
      host = 'acme.aramo.ai',
    ): Promise<FakeResponse> {
      const sessionOrch = {
        handleCallback: vi.fn().mockResolvedValue(result),
      } as unknown as SessionOrchestratorService;
      const ctl = makeController({ sessionOrch, hostBase });
      const res = makeRes();
      const req = {
        cookies: { aramo_pkce_state: 'cipher' },
        requestId: 'r',
        get: () => host,
      } as never;
      await ctl.callback(
        'recruiter',
        'code',
        'state',
        undefined,
        undefined,
        req,
        res as never,
      );
      return res;
    }

    const CASES: ReadonlyArray<readonly [string, unknown, string]> = [
      // IC-2 PR-4 (Auth-Decoupling PR-4 Amendment A1): the 409 tenant-selection
      // path is RETIRED — a defensive multi-tenant resolution and every
      // host-binding denial map to the EXISTING 403 TENANT_ACCESS_DENIED (F-5).
      [
        'tenant_resolution_ambiguous',
        { kind: 'auth_error', reason: 'tenant_resolution_ambiguous' },
        'TENANT_ACCESS_DENIED',
      ],
      ['host_tenant_mismatch', { kind: 'auth_error', reason: 'host_tenant_mismatch' }, 'TENANT_ACCESS_DENIED'],
      ['host_class_consumer_mismatch', { kind: 'auth_error', reason: 'host_class_consumer_mismatch' }, 'TENANT_ACCESS_DENIED'],
      ['host_unbound', { kind: 'auth_error', reason: 'host_unbound' }, 'TENANT_ACCESS_DENIED'],
      // IC-2 PR-6 — product capability refusals: the EXISTING entitlement code for a
      // tenant not entitled to the consumer's product; unsupported consumer → default 403.
      ['consumer_not_entitled', { kind: 'auth_error', reason: 'consumer_not_entitled' }, 'TENANT_CAPABILITY_NOT_ENTITLED'],
      ['consumer_not_supported', { kind: 'auth_error', reason: 'consumer_not_supported' }, 'INSUFFICIENT_PERMISSIONS'],
      ['tenant_suspended', { kind: 'auth_error', reason: 'tenant_suspended' }, 'TENANT_SUSPENDED'],
      ['tenant_closed', { kind: 'auth_error', reason: 'tenant_closed' }, 'TENANT_CLOSED'],
      ['email_not_verified', { kind: 'auth_error', reason: 'email_not_verified' }, 'INVALID_TOKEN'],
      ['no_active_tenant', { kind: 'auth_error', reason: 'no_active_tenant' }, 'TENANT_ACCESS_DENIED'],
      ['user_not_provisioned', { kind: 'auth_error', reason: 'user_not_provisioned' }, 'INSUFFICIENT_PERMISSIONS'],
      ['internal_error', { kind: 'internal_error', reason: 'boom' }, 'INTERNAL_ERROR'],
    ];

    it.each(CASES)(
      'validated base: %s → 302 /login?error=%s',
      async (_label, result, code) => {
        const res = await run(result, validatedHostBase());
        expect(res.redirect).toHaveBeenCalledWith(
          302,
          `${BASE}/login?error=${code}&consumer=recruiter`,
        );
      },
    );

    // AUTH-SIGNIN-1 — provider-policy denials carry their reason so the sign-in
    // page names the organization's provider.
    it.each(['idp_not_permitted_for_tenant', 'idp_identity_conflict'])(
      '%s → TENANT_ACCESS_DENIED with the reason on the query',
      async (reason) => {
        const res = await run({ kind: 'auth_error', reason }, validatedHostBase());
        expect(res.redirect).toHaveBeenCalledWith(
          302,
          `${BASE}/login?error=TENANT_ACCESS_DENIED&consumer=recruiter&reason=${reason}`,
        );
      },
    );

    it('VALIDATION_ERROR carries the reason subcode on the query', async () => {
      const res = await run(
        { kind: 'validation_error', reason: 'state_mismatch' },
        validatedHostBase(),
      );
      expect(res.redirect).toHaveBeenCalledWith(
        302,
        `${BASE}/login?error=VALIDATION_ERROR&consumer=recruiter&reason=state_mismatch`,
      );
    });

    it('no base resolves → JSON fallback (throws, never a redirect)', async () => {
      const prevPub = process.env['AUTH_PUBLIC_BASE_URL'];
      const prevLegacy = process.env['AUTH_COGNITO_REDIRECT_URI'];
      delete process.env['AUTH_PUBLIC_BASE_URL'];
      delete process.env['AUTH_COGNITO_REDIRECT_URI'];
      try {
        const sessionOrch = {
          handleCallback: vi
            .fn()
            .mockResolvedValue({ kind: 'auth_error', reason: 'tenant_suspended' }),
        } as unknown as SessionOrchestratorService;
        const ctl = makeController({ sessionOrch, hostBase: nullHostBase() });
        const res = makeRes();
        const req = {
          cookies: { aramo_pkce_state: 'c' },
          requestId: 'r',
          get: () => undefined,
        } as never;
        await expect(
          ctl.callback('recruiter', 'code', 'state', undefined, undefined, req, res as never),
        ).rejects.toMatchObject({ code: 'TENANT_SUSPENDED', statusCode: 403 });
        expect(res.redirect).not.toHaveBeenCalled();
      } finally {
        if (prevPub === undefined) delete process.env['AUTH_PUBLIC_BASE_URL'];
        else process.env['AUTH_PUBLIC_BASE_URL'] = prevPub;
        if (prevLegacy === undefined) delete process.env['AUTH_COGNITO_REDIRECT_URI'];
        else process.env['AUTH_COGNITO_REDIRECT_URI'] = prevLegacy;
      }
    });

    it('hostile/unvalidated host never derives a redirect base (PR-3.1 §2 → JSON)', async () => {
      // HostBaseResolver returns derivedBase=null for an unvalidated host
      // (evil.com); with the env chain cleared, no base resolves → JSON. A raw
      // Host never reaches the redirect.
      const prevPub = process.env['AUTH_PUBLIC_BASE_URL'];
      const prevLegacy = process.env['AUTH_COGNITO_REDIRECT_URI'];
      delete process.env['AUTH_PUBLIC_BASE_URL'];
      delete process.env['AUTH_COGNITO_REDIRECT_URI'];
      try {
        const sessionOrch = {
          handleCallback: vi
            .fn()
            .mockResolvedValue({ kind: 'auth_error', reason: 'tenant_suspended' }),
        } as unknown as SessionOrchestratorService;
        const ctl = makeController({ sessionOrch, hostBase: nullHostBase() });
        const res = makeRes();
        const req = {
          cookies: { aramo_pkce_state: 'c' },
          requestId: 'r',
          get: () => 'evil.com',
        } as never;
        await expect(
          ctl.callback('recruiter', 'code', 'state', undefined, undefined, req, res as never),
        ).rejects.toMatchObject({ code: 'TENANT_SUSPENDED' });
        expect(res.redirect).not.toHaveBeenCalled();
      } finally {
        if (prevPub === undefined) delete process.env['AUTH_PUBLIC_BASE_URL'];
        else process.env['AUTH_PUBLIC_BASE_URL'] = prevPub;
        if (prevLegacy === undefined) delete process.env['AUTH_COGNITO_REDIRECT_URI'];
        else process.env['AUTH_COGNITO_REDIRECT_URI'] = prevLegacy;
      }
    });
  });
});

describe('AuthController.login (Subdomain-Identity B — Home Realm Discovery)', () => {
  const DOMAIN = 'aramo.auth.example.test';
  const CLIENT_ID = 'client-abc';
  const REDIRECT_URI = 'https://app.staging.example.test/auth/recruiter/callback';

  // login() needs the Cognito Hosted-UI config + a stable apex for the slug
  // parse. Set them for the whole block and restore after, mirroring the
  // logoutRedirect tests' env discipline.
  const ENV = {
    AUTH_COGNITO_DOMAIN: DOMAIN,
    AUTH_COGNITO_CLIENT_ID: CLIENT_ID,
    AUTH_COGNITO_REDIRECT_URI: REDIRECT_URI,
    APP_ROOT_DOMAIN: 'aramo.ai',
  } as const;
  // Inc-3 PR-3.6 (Workstream C): also snapshot + CLEAR the higher-priority
  // redirect-base env this block does NOT want set. Without this, a prior file
  // in the same vitest worker that leaked AUTH_PUBLIC_BASE_URL (it wins the
  // resolvePublicBaseUrl chain over AUTH_COGNITO_REDIRECT_URI) made the
  // `pins identity_provider` login redirect resolve to localhost:4201 instead of
  // REDIRECT_URI's origin — the intermittent isolation failure. Cleared here and
  // restored on teardown so the block is order-independent.
  const CLEARED_ENV_KEYS = [
    'AUTH_PUBLIC_BASE_URL',
    'AUTH_ALLOW_INSECURE_COOKIES',
    'AUTH_POST_LOGIN_PATH',
    'AUTH_POST_LOGIN_REDIRECT',
    'AUTH_PLATFORM_HOSTS',
    'NODE_ENV',
  ] as const;
  const savedEnv: Partial<Record<string, string | undefined>> = {};

  beforeAll(() => {
    for (const k of Object.keys(ENV) as (keyof typeof ENV)[]) {
      savedEnv[k] = process.env[k];
      process.env[k] = ENV[k];
    }
    for (const k of CLEARED_ENV_KEYS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
  });
  afterAll(() => {
    for (const k of [
      ...(Object.keys(ENV) as string[]),
      ...CLEARED_ENV_KEYS,
    ]) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  function fakePkce(): PkceService {
    return {
      generate: vi.fn().mockReturnValue({
        verifier: 'verifier',
        state: 'state-xyz',
        challenge: 'challenge-abc',
      }),
      encryptState: vi.fn().mockReturnValue('cipher'),
    } as unknown as PkceService;
  }

  // PR-3.1: the login IdP hint now comes from HostBaseResolver.resolve (which
  // folds the slug parse + findActiveBySlug — those internals are covered in
  // host-base-resolver.spec.ts). These controller tests verify only that login
  // wires resolve()'s identityProvider into the authorize URL. `derivedBase:
  // null` here → redirect_uri falls back to the legacy env (REDIRECT_URI).
  function hostBaseYielding(identityProvider: string | null): HostBaseResolver {
    return {
      resolve: vi.fn().mockResolvedValue({ derivedBase: null, identityProvider }),
    } as unknown as HostBaseResolver;
  }

  function reqWithHost(host: string | undefined): never {
    return {
      requestId: 'r',
      get: (name: string) =>
        name.toLowerCase() === 'host' ? host : undefined,
    } as never;
  }

  function locationOf(res: FakeResponse): URL {
    expect(res.redirect).toHaveBeenCalledTimes(1);
    const [status, location] = res.redirect.mock.calls[0] as [number, string];
    expect(status).toBe(302);
    return new URL(location);
  }

  it('pins identity_provider from HostBaseResolver.resolve, passing the request host', async () => {
    const hostBase = hostBaseYielding('microsoft');
    const ctl = makeController({ pkce: fakePkce(), hostBase });
    const res = makeRes();

    await ctl.login('recruiter', reqWithHost('astre.aramo.ai'), res as never);

    // The controller shares ONE resolve() call, keyed on the request host.
    expect((hostBase.resolve as unknown as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith('astre.aramo.ai');
    const url = locationOf(res);
    expect(url.searchParams.get('identity_provider')).toBe('microsoft');
    // The base authorize params are untouched by the additive hint; derivedBase
    // null → redirect_uri from the legacy env.
    expect(url.searchParams.get('client_id')).toBe(CLIENT_ID);
    expect(url.searchParams.get('redirect_uri')).toBe(REDIRECT_URI);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  });

  it('shows the chooser (no param) when resolve yields a null IdP', async () => {
    const ctl = makeController({ pkce: fakePkce(), hostBase: hostBaseYielding(null) });
    const res = makeRes();
    await ctl.login('recruiter', reqWithHost('acme.aramo.ai'), res as never);
    expect(locationOf(res).searchParams.has('identity_provider')).toBe(false);
  });

  // Host-binding SSO recovery — `?select_account=1` → prompt=select_account.
  describe('AUTH-SIGNIN-1 — ?idp= provider hint (closed allowlist; pin wins)', () => {
    const call = async (pin: string | null, idp: string | undefined): Promise<URL> => {
      const ctl = makeController({ pkce: fakePkce(), hostBase: hostBaseYielding(pin) });
      const res = makeRes();
      await ctl.login('recruiter', reqWithHost('acme.aramo.ai'), res as never, undefined, undefined, idp);
      return locationOf(res);
    };
    it('idp=google on an unpinned host → identity_provider=Google', async () => {
      expect((await call(null, 'google')).searchParams.get('identity_provider')).toBe('Google');
    });
    it('idp=microsoft on an unpinned host → identity_provider=microsoft', async () => {
      expect((await call(null, 'Microsoft')).searchParams.get('identity_provider')).toBe('microsoft');
    });
    it('an unknown idp value is never forwarded (chooser)', async () => {
      const url = await call(null, 'Okta');
      expect(url.searchParams.has('identity_provider')).toBe(false);
      expect(url.toString()).not.toContain('Okta');
    });
    it('the tenant pin WINS over a conflicting idp hint', async () => {
      expect((await call('microsoft', 'google')).searchParams.get('identity_provider')).toBe('microsoft');
    });
    // Apple Go-Live R-1 — apple → SignInWithApple; a pinned Aramo value is mapped too.
    it('idp=apple on an unpinned host → identity_provider=SignInWithApple', async () => {
      expect((await call(null, 'apple')).searchParams.get('identity_provider')).toBe('SignInWithApple');
      expect((await call(null, 'Apple')).searchParams.get('identity_provider')).toBe('SignInWithApple');
    });
    it('a pinned Aramo value reaches Cognito as the provider name (apple → SignInWithApple, google → Google)', async () => {
      expect((await call('apple', undefined)).searchParams.get('identity_provider')).toBe('SignInWithApple');
      expect((await call('google', 'apple')).searchParams.get('identity_provider')).toBe('Google');
      // An unmapped historical value still passes through verbatim.
      expect((await call('LegacyIdp', undefined)).searchParams.get('identity_provider')).toBe('LegacyIdp');
    });
  });

  // Apple Go-Live R-5 / A1 L-4 — intent and link handle are sealed into the
  // encrypted state cookie, never put on the authorize URL.
  describe('Apple Go-Live — signup intent and pending-link handle at login', () => {
    const HANDLE = 'A'.repeat(43);
    it('intent=signup and a well-formed link handle are sealed; nothing reaches the authorize URL', async () => {
      const pkce = fakePkce();
      const ctl = makeController({ pkce, hostBase: hostBaseYielding(null) });
      const res = makeRes();
      await ctl.login('sign', reqWithHost('sign.aramo.ai'), res as never, undefined, undefined, 'apple', 'signup', HANDLE);
      const sealed = (pkce.encryptState as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      expect(sealed).toMatchObject({ consumer: 'sign', intent: 'signup', link_handle: HANDLE });
      const url = locationOf(res);
      expect(url.toString()).not.toContain(HANDLE);
      expect(url.toString()).not.toContain('signup');
    });
    it('an unknown intent or a malformed handle is ignored', async () => {
      const pkce = fakePkce();
      const ctl = makeController({ pkce, hostBase: hostBaseYielding(null) });
      await ctl.login('sign', reqWithHost('sign.aramo.ai'), makeRes() as never, undefined, undefined, 'apple', 'admin', 'short');
      const sealed = (pkce.encryptState as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      expect(sealed.intent).toBeUndefined();
      expect(sealed.link_handle).toBeUndefined();
    });
  });

  // Apple Go-Live A1 L-4 path 1 — GET /auth/{consumer}/link.
  describe('Apple Go-Live A1 — GET link (signed-in add provider)', () => {
    function sessionCookieReq(cookies: Record<string, string>): never {
      return { requestId: 'r', cookies, get: (n: string) => (n.toLowerCase() === 'host' ? 'sign.aramo.ai' : undefined) } as never;
    }
    const verifier = (payload: Record<string, unknown>) =>
      ({ verify: vi.fn().mockResolvedValue({ sub: USER_ID, tenant_id: TENANT_ID, authz_version: 1, iat: 1, exp: 2, ...payload }) }) as unknown as CookieVerifierService;
    it('requires a session cookie (401) and a known provider (400)', async () => {
      const ctl = makeController({ pkce: fakePkce(), hostBase: hostBaseYielding(null) });
      await expect(ctl.link('sign', sessionCookieReq({}), makeRes() as never, 'apple', '/account')).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
      await expect(ctl.link('sign', sessionCookieReq({ aramo_access_token_sign: 'jwt' }), makeRes() as never, 'okta', '/account')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    });
    it('refuses a native token presented as the browser cookie', async () => {
      const ctl = makeController({ pkce: fakePkce(), hostBase: hostBaseYielding(null), cookieVerifier: verifier({ consumer_type: 'sign', client: 'native' }) });
      await expect(ctl.link('sign', sessionCookieReq({ aramo_access_token_sign: 'jwt' }), makeRes() as never, 'apple', '/account')).rejects.toMatchObject({ code: 'INVALID_TOKEN' });
    });
    it('seals the signed-in principal + sanitized return and forces the chosen provider, even on a pinned host', async () => {
      const pkce = fakePkce();
      const ctl = makeController({ pkce, hostBase: hostBaseYielding('google'), cookieVerifier: verifier({ consumer_type: 'sign' }) });
      const res = makeRes();
      await ctl.link('sign', sessionCookieReq({ aramo_access_token_sign: 'jwt' }), res as never, 'apple', 'https://evil.test/x');
      const sealed = (pkce.encryptState as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      expect(sealed).toMatchObject({ link_user_id: USER_ID, link_return: '/' });
      const url = locationOf(res);
      expect(url.searchParams.get('identity_provider')).toBe('SignInWithApple');
      expect(url.searchParams.has('prompt')).toBe(false);
    });
  });

  describe('AUTH-SIGNIN-1 — GET login-options', () => {
    it.each([
      // Apple Go-Live R-2 — apple is listed (order: microsoft, google, apple).
      [null, ['microsoft', 'google', 'apple']],
      ['microsoft', ['microsoft']],
      ['Google', ['google']],
      ['apple', ['apple']],
      ['SignInWithApple', ['apple']],
      ['some-other-idp', ['microsoft', 'google', 'apple']],
    ] as const)('pin %s → providers %j', async (pin, providers) => {
      const hostBase = hostBaseYielding(pin);
      const ctl = makeController({ hostBase });
      await expect(ctl.loginOptions('recruiter', reqWithHost('acme.aramo.ai'))).resolves.toEqual({ providers });
      expect((hostBase.resolve as unknown as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith('acme.aramo.ai');
    });
    it('rejects an invalid consumer (VALIDATION_ERROR)', async () => {
      const ctl = makeController({ hostBase: hostBaseYielding(null) });
      await expect(ctl.loginOptions('nope', reqWithHost('acme.aramo.ai'))).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    });
  });

  describe('wrong-account recovery (?select_account=1)', () => {
    it('default login sends NO prompt (silent SSO for the normal case is unchanged)', async () => {
      const ctl = makeController({ pkce: fakePkce(), hostBase: hostBaseYielding('microsoft') });
      const res = makeRes();
      await ctl.login('recruiter', reqWithHost('astre.aramo.ai'), res as never);
      expect(locationOf(res).searchParams.has('prompt')).toBe(false);
    });

    it('select_account=1 on a tenant host → prompt=select_account WITH the identity_provider hint (forwarded to Microsoft)', async () => {
      const ctl = makeController({ pkce: fakePkce(), hostBase: hostBaseYielding('microsoft') });
      const res = makeRes();
      await ctl.login('recruiter', reqWithHost('astre.aramo.ai'), res as never, '1');
      const url = locationOf(res);
      expect(url.searchParams.get('prompt')).toBe('select_account');
      expect(url.searchParams.get('identity_provider')).toBe('microsoft');
      expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    });

    it('select_account=1 on the platform host (no IdP hint) → prompt=select_account on the chooser authorize', async () => {
      const ctl = makeController({ pkce: fakePkce(), hostBase: hostBaseYielding(null) });
      const res = makeRes();
      await ctl.login('platform', reqWithHost('admin.aramo.ai'), res as never, '1');
      const url = locationOf(res);
      expect(url.searchParams.get('prompt')).toBe('select_account');
      expect(url.searchParams.has('identity_provider')).toBe(false);
    });

    it.each(['0', 'true', 'login', 'none', 'consent', '1 ', '', 'select_account'])(
      'any value other than exactly "1" (%j) adds NO prompt — nothing caller-supplied is forwarded',
      async (v) => {
        const ctl = makeController({ pkce: fakePkce(), hostBase: hostBaseYielding('microsoft') });
        const res = makeRes();
        await ctl.login('recruiter', reqWithHost('astre.aramo.ai'), res as never, v);
        expect(locationOf(res).searchParams.has('prompt')).toBe(false);
      },
    );

    it('the redirect target is always the configured Cognito authorize endpoint (no open redirect)', async () => {
      const ctl = makeController({ pkce: fakePkce(), hostBase: hostBaseYielding('microsoft') });
      const res = makeRes();
      await ctl.login('recruiter', reqWithHost('astre.aramo.ai'), res as never, '1');
      const url = locationOf(res);
      expect(`${url.origin}${url.pathname}`).toMatch(/^https:\/\/[^/]+\/oauth2\/authorize$/);
      expect(url.searchParams.get('redirect_uri')).toBe(REDIRECT_URI);
    });
  });

  // IC-2 PR-4 (F-5): login SEALS the host class + context into the PKCE state
  // next to the consumer, so the callback can bind the resolved identity to the
  // host the user actually logged in on.
  it('seals host_class + context_id from resolve into the PKCE state', async () => {
    const pkce = fakePkce();
    const hostBase = {
      resolve: vi.fn().mockResolvedValue({
        derivedBase: 'https://astre.aramo.ai',
        identityProvider: null,
        hostClass: 'TENANT',
        contextId: TENANT_ID,
      }),
    } as unknown as HostBaseResolver;
    const ctl = makeController({ pkce, hostBase });
    await ctl.login('recruiter', reqWithHost('astre.aramo.ai'), makeRes() as never);
    expect(pkce.encryptState).toHaveBeenCalledWith(
      expect.objectContaining({ consumer: 'recruiter', host_class: 'TENANT', context_id: TENANT_ID }),
    );
  });

  it('seals host_class null + context_id null for an UNVALIDATED host (unbound under F-6)', async () => {
    const pkce = fakePkce();
    const ctl = makeController({ pkce, hostBase: hostBaseYielding(null) });
    await ctl.login('recruiter', reqWithHost('evil.com'), makeRes() as never);
    expect(pkce.encryptState).toHaveBeenCalledWith(
      expect.objectContaining({ host_class: null, context_id: null }),
    );
  });

  it('derivedBase from resolve WINS the redirect_uri (host-derived callback)', async () => {
    const hostBase = {
      resolve: vi.fn().mockResolvedValue({
        derivedBase: 'https://admin.aramo.ai',
        identityProvider: null,
      }),
    } as unknown as HostBaseResolver;
    const ctl = makeController({ pkce: fakePkce(), hostBase });
    const res = makeRes();
    await ctl.login('platform', reqWithHost('admin.aramo.ai'), res as never);
    expect(locationOf(res).searchParams.get('redirect_uri')).toBe(
      'https://admin.aramo.ai/auth/platform/callback',
    );
  });
});

// IC-2 PR-5 — session-surface host binding at /session, /refresh and /logout.
describe('IC-2 PR-5 — /session, /refresh, /logout host binding', () => {
  const BINDING_ENV = ['AUTH_HOST_TENANT_BINDING', 'AUTH_ALLOW_UNBOUND_HOST'] as const;
  let saved: Partial<Record<string, string | undefined>> = {};
  beforeAll(() => {
    saved = {};
    for (const k of BINDING_ENV) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });
  afterAll(() => {
    for (const k of BINDING_ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
  const OTHER_TENANT = '01900000-0000-7000-8000-0000000000ab';

  function hostBaseOf(hostClass: string | null, contextId: string | null): HostBaseResolver {
    return {
      resolve: vi.fn().mockResolvedValue({ derivedBase: 'https://x.aramo.ai', identityProvider: null, hostClass, contextId }),
    } as unknown as HostBaseResolver;
  }
  function cookieVerifierFor(tenantId: string, consumer = 'recruiter'): CookieVerifierService {
    return {
      verify: vi.fn().mockResolvedValue({
        sub: USER_ID,
        consumer_type: consumer,
        tenant_id: tenantId,
        authz_version: 1,
        iat: 1_700_000_000,
        exp: 1_700_000_900,
      }),
    } as unknown as CookieVerifierService;
  }
  const sessionReq = { cookies: { aramo_access_token: 'a.jwt' }, requestId: 'req-1', get: () => 'x.aramo.ai' } as never;

  describe('/session', () => {
    it('enforce: token tenant ≠ host tenant → 403 TENANT_ACCESS_DENIED (host_tenant_mismatch), no scopes returned', async () => {
      process.env['AUTH_HOST_TENANT_BINDING'] = 'enforce';
      try {
        const authzResolver = { resolve: vi.fn() } as unknown as EffectiveAuthorizationResolver;
        const ctl = makeController({ cookieVerifier: cookieVerifierFor(TENANT_ID), hostBase: hostBaseOf('TENANT', OTHER_TENANT), authzResolver });
        await expect(ctl.session('recruiter', sessionReq)).rejects.toMatchObject({
          code: 'TENANT_ACCESS_DENIED',
          statusCode: 403,
          context: { details: { reason: 'host_tenant_mismatch' } },
        });
        expect(authzResolver.resolve).not.toHaveBeenCalled();
      } finally {
        delete process.env['AUTH_HOST_TENANT_BINDING'];
      }
    });
    it('enforce: matching host → the 6-field session', async () => {
      process.env['AUTH_HOST_TENANT_BINDING'] = 'enforce';
      try {
        const ctl = makeController({ cookieVerifier: cookieVerifierFor(TENANT_ID), hostBase: hostBaseOf('TENANT', TENANT_ID) });
        const out = await ctl.session('recruiter', sessionReq);
        expect(out.tenant_id).toBe(TENANT_ID);
      } finally {
        delete process.env['AUTH_HOST_TENANT_BINDING'];
      }
    });
    it('enforce: unbound host → 403 host_unbound unless AUTH_ALLOW_UNBOUND_HOST=true', async () => {
      process.env['AUTH_HOST_TENANT_BINDING'] = 'enforce';
      try {
        const ctl = makeController({ cookieVerifier: cookieVerifierFor(TENANT_ID), hostBase: hostBaseOf(null, null) });
        await expect(ctl.session('recruiter', sessionReq)).rejects.toMatchObject({ code: 'TENANT_ACCESS_DENIED', context: { details: { reason: 'host_unbound' } } });
        process.env['AUTH_ALLOW_UNBOUND_HOST'] = 'true';
        const out = await ctl.session('recruiter', sessionReq);
        expect(out.sub).toBe(USER_ID);
      } finally {
        delete process.env['AUTH_HOST_TENANT_BINDING'];
        delete process.env['AUTH_ALLOW_UNBOUND_HOST'];
      }
    });
    it('enforce: platform session on the PLATFORM host → ok; platform session on a TENANT host → 403', async () => {
      process.env['AUTH_HOST_TENANT_BINDING'] = 'enforce';
      try {
        const sentinel = '01900000-0000-7000-8000-000000000100';
        const ok = makeController({ cookieVerifier: cookieVerifierFor(sentinel, 'platform'), hostBase: hostBaseOf('PLATFORM', null) });
        expect((await ok.session('platform', sessionReq)).consumer_type).toBe('platform');
        const bad = makeController({ cookieVerifier: cookieVerifierFor(sentinel, 'platform'), hostBase: hostBaseOf('TENANT', TENANT_ID) });
        await expect(bad.session('platform', sessionReq)).rejects.toMatchObject({ code: 'TENANT_ACCESS_DENIED', context: { details: { reason: 'host_tenant_mismatch' } } });
      } finally {
        delete process.env['AUTH_HOST_TENANT_BINDING'];
      }
    });
    it('log (default): token tenant ≠ host tenant → outcome unchanged (session returned)', async () => {
      const ctl = makeController({ cookieVerifier: cookieVerifierFor(TENANT_ID), hostBase: hostBaseOf('TENANT', OTHER_TENANT) });
      const out = await ctl.session('recruiter', sessionReq);
      expect(out.tenant_id).toBe(TENANT_ID);
    });
  });

  describe('/refresh', () => {
    it('threads the request host class + context into handleRefresh', async () => {
      const handleRefresh = vi.fn().mockResolvedValue({ kind: 'success', accessJwt: 'a', refreshTokenPlaintext: 'r' });
      const ctl = makeController({ refreshOrch: { handleRefresh } as unknown as RefreshOrchestratorService, hostBase: hostBaseOf('TENANT', TENANT_ID) });
      const res = makeRes();
      await ctl.refresh('recruiter', { cookies: { aramo_refresh_token: 'p' }, requestId: 'r', get: () => 'x.aramo.ai' } as never, res as never);
      expect(handleRefresh).toHaveBeenCalledWith({ consumer: 'recruiter', refreshCookie: 'p', hostClass: 'TENANT', contextId: TENANT_ID });
      expect(res.status).toHaveBeenCalledWith(200);
    });
    it('maps a host-binding / eligibility token_invalid to 401 REFRESH_TOKEN_INVALID with BOTH cookies cleared', async () => {
      for (const reason of ['host_tenant_mismatch', 'host_unbound', 'user_inactive', 'tenant_suspended']) {
        const handleRefresh = vi.fn().mockResolvedValue({ kind: 'token_invalid', reason });
        const ctl = makeController({ refreshOrch: { handleRefresh } as unknown as RefreshOrchestratorService });
        const res = makeRes();
        await expect(
          ctl.refresh('recruiter', { cookies: { aramo_refresh_token: 'p' }, requestId: 'r', get: () => undefined } as never, res as never),
        ).rejects.toMatchObject({ code: 'REFRESH_TOKEN_INVALID', statusCode: 401, context: { details: { reason } } });
        // access + refresh cookies cleared (maxAge 0)
        expect(res.cookie).toHaveBeenCalledTimes(4); // D-ORG-4: consumer-isolated + legacy clears
      }
    });
  });

  describe('/logout', () => {
    function foundToken(tenantId: string): RefreshTokenDto {
      return { id: 'rt-1', user_id: USER_ID, tenant_id: tenantId, consumer_type: 'recruiter', token_hash: 'h', created_at: '', updated_at: '', expires_at: '', revoked_at: null, replaced_by_id: null };
    }
    it.each(['log', 'enforce'] as const)('host mismatch (%s): NEVER strands — token revoked, cookies cleared, 204; audit reason records the mismatch; no tenant disclosed', async (mode) => {
      if (mode === 'enforce') process.env['AUTH_HOST_TENANT_BINDING'] = 'enforce';
      try {
        const refreshTokens = { findByHash: vi.fn().mockResolvedValue(foundToken(TENANT_ID)), revoke: vi.fn().mockResolvedValue(undefined) } as unknown as RefreshTokenService;
        const audit = { writeEvent: vi.fn().mockResolvedValue(undefined) } as unknown as IdentityAuditService;
        const ctl = makeController({ refreshTokens, audit, hostBase: hostBaseOf('TENANT', OTHER_TENANT) });
        const res = makeRes();
        await ctl.logout('recruiter', { cookies: { aramo_refresh_token: 'plaintext' }, requestId: 'r', get: () => 'x.aramo.ai' } as never, res as never);
        expect(refreshTokens.revoke).toHaveBeenCalledWith({ id: 'rt-1' });
        expect(audit.writeEvent).toHaveBeenCalledWith(expect.objectContaining({ event_type: 'identity.session.revoked', payload: { reason: 'logout_host_tenant_mismatch' } }));
        expect(res.cookie).toHaveBeenCalledTimes(4); // D-ORG-4: consumer-isolated + legacy clears
        expect(res.status).toHaveBeenCalledWith(204);
      } finally {
        delete process.env['AUTH_HOST_TENANT_BINDING'];
      }
    });
    it('matching host: audit reason stays "logout"; unbound dev host under log likewise', async () => {
      for (const hb of [hostBaseOf('TENANT', TENANT_ID), hostBaseOf(null, null)]) {
        const refreshTokens = { findByHash: vi.fn().mockResolvedValue(foundToken(TENANT_ID)), revoke: vi.fn().mockResolvedValue(undefined) } as unknown as RefreshTokenService;
        const audit = { writeEvent: vi.fn().mockResolvedValue(undefined) } as unknown as IdentityAuditService;
        const ctl = makeController({ refreshTokens, audit, hostBase: hb });
        await ctl.logout('recruiter', { cookies: { aramo_refresh_token: 'plaintext' }, requestId: 'r', get: () => 'x.aramo.ai' } as never, makeRes() as never);
        expect(audit.writeEvent).toHaveBeenCalledWith(expect.objectContaining({ payload: { reason: 'logout' } }));
      }
    });
  });
});


// Apple Go-Live R-5 / A1 L-2 / L-4 — callback mapping of the linking outcomes.
describe('AuthController.callback — Apple Go-Live linking outcomes', () => {
  const BASE = 'https://sign.aramo.ai';
  const hostBase = (): HostBaseResolver =>
    ({ resolve: vi.fn().mockResolvedValue({ derivedBase: BASE, identityProvider: null }) }) as unknown as HostBaseResolver;
  async function run(result: unknown): Promise<FakeResponse> {
    const sessionOrch = { handleCallback: vi.fn().mockResolvedValue(result) } as unknown as SessionOrchestratorService;
    const ctl = makeController({ sessionOrch, hostBase: hostBase() });
    const res = makeRes();
    await ctl.callback('sign', 'code', 'state', undefined, undefined, { cookies: {}, requestId: 'r', get: () => 'sign.aramo.ai' } as never, res as never);
    return res;
  }
  const location = (res: FakeResponse): URL => new URL((res.redirect.mock.calls[0] as [number, string])[1]);
  const sessionCookieSet = (res: FakeResponse): boolean =>
    res.cookie.mock.calls.some(([name, value]) => typeof name === 'string' && name.startsWith('aramo_access_token') && value !== '');

  it('user_not_provisioned with a pending link → /login?error&reason&consumer, handle + idp ONLY in the fragment; no session', async () => {
    const handle = 'h'.repeat(43);
    const res = await run({ kind: 'auth_error', reason: 'user_not_provisioned', link: { handle, idp: 'apple' } });
    const url = location(res);
    expect(url.pathname).toBe('/login');
    expect(url.searchParams.get('error')).toBe('INSUFFICIENT_PERMISSIONS');
    expect(url.searchParams.get('reason')).toBe('user_not_provisioned');
    expect(url.searchParams.get('consumer')).toBe('sign');
    expect(url.search).not.toContain(handle);
    expect(url.hash).toBe(`#link=${handle}&idp=apple`);
    expect(sessionCookieSet(res)).toBe(false);
  });

  it('idp_identity_conflict with a pending link → TENANT_ACCESS_DENIED + reason + fragment', async () => {
    const res = await run({ kind: 'auth_error', reason: 'idp_identity_conflict', link: { handle: 'k'.repeat(43), idp: 'google' } });
    const url = location(res);
    expect(url.searchParams.get('error')).toBe('TENANT_ACCESS_DENIED');
    expect(url.searchParams.get('reason')).toBe('idp_identity_conflict');
    expect(url.hash).toBe(`#link=${'k'.repeat(43)}&idp=google`);
  });

  it('user_not_provisioned without a pending link keeps the pre-A1 redirect exactly (no reason, no fragment)', async () => {
    const url = location(await run({ kind: 'auth_error', reason: 'user_not_provisioned' }));
    expect(url.searchParams.has('reason')).toBe(false);
    expect(url.hash).toBe('');
  });

  it('R-5 / PF-1 signup hand-off → /signup/personal#signup=<base64url JSON with idp + proof>, no cookie of any session', async () => {
    const res = await run({ kind: 'signup_handoff', email: 'x7k2@privaterelay.appleid.com', given_name: 'Ada', family_name: null, idp: 'apple', proof: 'proof-jwt' });
    const url = location(res);
    expect(url.origin + url.pathname).toBe(`${BASE}/signup/personal`);
    expect(url.search).toBe('');
    expect(url.hash.startsWith('#signup=')).toBe(true);
    const payload = JSON.parse(Buffer.from(url.hash.replace('#signup=', ''), 'base64url').toString('utf8'));
    expect(payload).toEqual({ email: 'x7k2@privaterelay.appleid.com', given_name: 'Ada', family_name: null, idp: 'apple', proof: 'proof-jwt' });
    expect(sessionCookieSet(res)).toBe(false);
  });

  it('path 1 → <return>?linked=<idp> or ?link_error=<reason>; no session cookie', async () => {
    const ok = await run({ kind: 'linked', idp: 'apple', returnTo: '/account/sign-in-methods' });
    expect(location(ok).toString()).toBe(`${BASE}/account/sign-in-methods?linked=apple`);
    expect(sessionCookieSet(ok)).toBe(false);
    const refused = await run({ kind: 'link_refused', reason: 'identity_already_linked', returnTo: '/account' });
    expect(location(refused).toString()).toBe(`${BASE}/account?link_error=identity_already_linked`);
  });

  it('proof (a) success carries linked= / link_refused= on the landing URL', async () => {
    const linked = await run({ kind: 'success', accessJwt: 'a', refreshTokenPlaintext: 'r', returnTo: null, link: { linked: 'apple' } });
    expect(location(linked).searchParams.get('linked')).toBe('apple');
    const refused = await run({ kind: 'success', accessJwt: 'a', refreshTokenPlaintext: 'r', returnTo: null, link: { refused: 'idp_already_linked' } });
    expect(location(refused).searchParams.get('link_refused')).toBe('idp_already_linked');
  });
});
