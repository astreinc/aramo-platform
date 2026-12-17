// Aramo-Sign-Forms-1-Directive-v1_0-LOCKED R-8 — the public form client. Talks ONLY to
// /v1/sign/forms/public/* (proxied to sign-service, rate-limited at the front door). The form's link
// token in the path is the only authority: no session, and never the workspace cookies.

export interface PublicForm {
  form_name: string;
  account_name: string;
  state: 'open' | 'paused' | 'expired' | 'limit_reached';
  robot_check: boolean;
}

export interface FormCodeSent {
  sent: true;
  expires_at: string;
  resend_after_seconds: number;
}

export interface FormSigningStart {
  /** The respondent's signing token: the page opens /s/<token>. */
  token: string;
  expires_at: string;
  signer_id: string;
}

export class FormApiError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    /** The server's stable details.reason, when it gave one. */
    readonly reason?: string,
    /** The server's message for the person (shown for a refusal it explains). */
    readonly serverMessage?: string,
  ) {
    super(code);
  }
}

async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/v1/sign/forms/public/${path}`, {
      method,
      credentials: 'omit',
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new FormApiError('NETWORK', 0);
  }
  if (!res.ok) {
    const detail = (await res.json().catch(() => ({}))) as { error?: { code?: string; message?: unknown; details?: { reason?: unknown } } };
    const reason = detail.error?.details?.reason;
    const message = detail.error?.message;
    throw new FormApiError(detail.error?.code ?? `HTTP_${res.status}`, res.status, typeof reason === 'string' ? reason : undefined, typeof message === 'string' ? message : undefined);
  }
  return (await res.json()) as T;
}

export const formApi = {
  view(token: string): Promise<PublicForm> {
    return call<PublicForm>('GET', encodeURIComponent(token));
  },
  start(token: string, input: { name: string; email: string; robot_token: string | null }): Promise<FormCodeSent> {
    return call<FormCodeSent>('POST', `${encodeURIComponent(token)}/start`, input);
  },
  verify(token: string, input: { name: string; email: string; code: string }): Promise<FormSigningStart> {
    return call<FormSigningStart>('POST', `${encodeURIComponent(token)}/verify`, input);
  },
};
