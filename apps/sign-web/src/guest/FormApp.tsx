import { useEffect, useState } from 'react';

import { Turnstile, turnstileSiteKey } from '../turnstile.js';

import { EndState, Header } from './App.js';
import { Btn, TextIn } from './controls.js';
import { FormApiError, formApi, type PublicForm } from './form-api.js';

// Aramo-Sign-Forms-1-Directive-v1_0-LOCKED R-8 — /f/:token: a published form. The person gives their
// name and email, passes the robot check (F-D4), and enters the code sent to that email (F-D3: the
// envelope exists only after the email is proven). The server then answers with a signing token and
// the page opens the ordinary signing page /s/<token>. No session, no workspace code.

export function formTokenFromPath(pathname: string = window.location.pathname): string {
  const m = /^\/f\/([^/?#]+)/.exec(pathname);
  return m !== null && m[1] !== undefined ? decodeURIComponent(m[1]) : '';
}

const CLOSED_COPY: Record<Exclude<PublicForm['state'], 'open'>, { title: string; body: string }> = {
  paused: { title: 'This form is not taking responses right now', body: 'Try again later, or contact the person who shared it.' },
  expired: { title: 'This form has closed', body: 'It is no longer taking responses. Contact the person who shared it.' },
  limit_reached: { title: 'This form has closed', body: 'It has reached the number of responses it takes. Contact the person who shared it.' },
};

/** The words shown for a refused step (the server's own message where it explains the refusal). */
export function formErrorText(e: unknown): string {
  if (!(e instanceof FormApiError)) return 'Something went wrong. Try again.';
  if (e.code === 'NETWORK') return 'We could not reach Aramo Sign. Check your connection and try again.';
  switch (e.reason) {
    case 'otp_mismatch':
      return 'That code is not right. Check it and try again.';
    case 'otp_retry':
      return 'Please try again.';
    case 'otp_locked':
      return 'Too many wrong codes. Ask for a new one.';
    case 'otp_expired':
    case 'otp_not_requested':
      return 'That code has expired. Ask for a new one.';
    case 'form_rate_limited':
    case 'form_code_limit':
      return 'Too many tries. Wait a while and try again.';
    default:
      return e.status >= 400 && e.status < 500 && e.serverMessage ? e.serverMessage : 'Something went wrong. Try again.';
  }
}

/** A refusal that ends the form for this visit (the link state changed while the page was open). */
function endingState(e: unknown): Exclude<PublicForm['state'], 'open'> | 'gone' | null {
  if (!(e instanceof FormApiError)) return null;
  if (e.reason === 'form_not_found') return 'gone';
  if (e.reason === 'form_paused' || e.reason === 'form_unavailable') return 'paused';
  if (e.reason === 'form_expired' || e.reason === 'form_closed') return 'expired';
  if (e.reason === 'form_limit_reached') return 'limit_reached';
  return null;
}

type State =
  | { kind: 'loading' }
  | { kind: 'gone' }
  | { kind: 'error' }
  | { kind: 'closed'; state: Exclude<PublicForm['state'], 'open'>; form: PublicForm | null }
  | { kind: 'details'; form: PublicForm }
  | { kind: 'code'; form: PublicForm }
  | { kind: 'opening' };

export function FormApp({ siteKey = turnstileSiteKey(), open = (url: string) => window.location.assign(url) }: { siteKey?: string | null; open?: (url: string) => void }): JSX.Element {
  const [token] = useState(() => formTokenFromPath());
  const [state, setState] = useState<State>(token.length === 0 ? { kind: 'gone' } : { kind: 'loading' });
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [robot, setRobot] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (token.length === 0) return;
    formApi
      .view(token)
      .then((form) => setState(form.state === 'open' ? { kind: 'details', form } : { kind: 'closed', state: form.state, form }))
      .catch((e: unknown) => setState(e instanceof FormApiError && e.status === 404 ? { kind: 'gone' } : { kind: 'error' }));
  }, [token]);

  const refused = (e: unknown, form: PublicForm): void => {
    const end = endingState(e);
    if (end === 'gone') setState({ kind: 'gone' });
    else if (end !== null) setState({ kind: 'closed', state: end, form });
    else setProblem(formErrorText(e));
  };

  const sendCode = async (form: PublicForm): Promise<void> => {
    setBusy(true);
    setProblem(null);
    try {
      await formApi.start(token, { name: name.trim(), email: email.trim(), robot_token: siteKey === null ? null : robot });
      setCode('');
      setState({ kind: 'code', form });
    } catch (e) {
      refused(e, form);
    } finally {
      setBusy(false);
    }
  };

  const verify = async (form: PublicForm): Promise<void> => {
    setBusy(true);
    setProblem(null);
    try {
      const s = await formApi.verify(token, { name: name.trim(), email: email.trim(), code: code.trim() });
      setState({ kind: 'opening' });
      open(`/s/${encodeURIComponent(s.token)}`);
    } catch (e) {
      refused(e, form);
      setBusy(false);
    }
  };

  if (state.kind === 'loading')
    return (
      <>
        <Header />
        <main className="sg-center" aria-busy="true">
          <p className="sg-muted">Opening the form…</p>
        </main>
      </>
    );
  if (state.kind === 'gone')
    return (
      <>
        <Header />
        <EndState tone="error" title="This link isn't valid" body="Check the link with the person who shared it." />
      </>
    );
  if (state.kind === 'error')
    return (
      <>
        <Header />
        <EndState tone="error" title="Something went wrong" body="We couldn't open this form. Try the link again later." />
      </>
    );
  if (state.kind === 'closed')
    return (
      <>
        <Header title={state.form?.form_name} />
        <EndState tone="muted" title={CLOSED_COPY[state.state].title} body={CLOSED_COPY[state.state].body} />
      </>
    );
  if (state.kind === 'opening')
    return (
      <>
        <Header />
        <main className="sg-center" aria-busy="true">
          <p className="sg-muted">Opening your document…</p>
        </main>
      </>
    );

  const { form } = state;
  const emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
  return (
    <>
      <Header title={form.form_name} />
      <main className="sg-center">
        <div className="sg-card" data-testid="sg-form">
          <div className="sg-eyebrow">{form.account_name}</div>
          <h1>{form.form_name}</h1>
          {state.kind === 'details' ? (
            <form
              onSubmit={(ev) => {
                ev.preventDefault();
                void sendCode(form);
              }}
            >
              <p className="sg-muted sg-small">Enter your name and email. We&apos;ll send a code to your email before you sign.</p>
              <label className="sg-label">
                Your name
                <TextIn value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" maxLength={200} required data-testid="sg-form-name" />
              </label>
              <label className="sg-label">
                Your email
                <TextIn type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" maxLength={320} required data-testid="sg-form-email" />
              </label>
              {form.robot_check ? <Turnstile siteKey={siteKey} onToken={setRobot} action="sign_form" /> : null}
              {problem !== null ? (
                <p className="sg-error" role="alert">
                  {problem}
                </p>
              ) : null}
              {/* eslint-disable-next-line no-restricted-syntax -- isolated signer SPA native control (scope:sign, no design-system dep). */}
              <button type="submit" className="sg-btn sg-btn--primary sg-btn--block" disabled={busy || name.trim() === '' || !emailOk || (form.robot_check && siteKey !== null && robot === null)}>
                {busy ? 'Sending…' : 'Send me a code'}
              </button>
            </form>
          ) : (
            <form
              onSubmit={(ev) => {
                ev.preventDefault();
                void verify(form);
              }}
            >
              <p className="sg-muted sg-small">We sent a code to {email.trim()}. Enter it to open the document.</p>
              <label className="sg-label">
                Code
                <TextIn value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))} inputMode="numeric" autoComplete="one-time-code" required data-testid="sg-form-code" />
              </label>
              {problem !== null ? (
                <p className="sg-error" role="alert">
                  {problem}
                </p>
              ) : null}
              {/* eslint-disable-next-line no-restricted-syntax -- isolated signer SPA native control (scope:sign, no design-system dep). */}
              <button type="submit" className="sg-btn sg-btn--primary sg-btn--block" disabled={busy || code.length !== 6}>
                {busy ? 'Checking…' : 'Continue'}
              </button>
              <Btn
                variant="quiet"
                className="sg-btn--block"
                onClick={() => {
                  setProblem(null);
                  setState({ kind: 'details', form });
                }}
                disabled={busy}
              >
                Use a different email or send a new code
              </Btn>
            </form>
          )}
        </div>
      </main>
    </>
  );
}
