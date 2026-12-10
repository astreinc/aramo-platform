import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { HOME_CARD, HOME_CARDS, expiresInLabel, homeCardParams, homeCardSub, type HomeCardKey, type HomeTargetKey } from '@aramo/sign-client';

import { errorMessage, senderApi, type EnvelopeRow, type Summary } from '../api';
import { ErrorBox, Loading, StatusPill, rel } from '../ui';
import { useWorkspace } from '../workspace';

import { PersonalAllowance } from './PersonalAllowance';
import { SmsSignupStep } from './TextMessages';

function greeting(now: Date): string {
  const h = now.getHours();
  return h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export function monthLabel(ym: string): string {
  const m = Number(ym.slice(5, 7));
  return MONTHS[m - 1] ?? ym;
}

export function Dashboard() {
  const { ctx, base } = useWorkspace();
  const [summary, setSummary] = useState<Summary | null>(null);
  const [counts, setCounts] = useState<Record<HomeTargetKey, number> | null>(null);
  const [recent, setRecent] = useState<EnvelopeRow[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    Promise.all([senderApi.summary(), senderApi.list(), senderApi.agreementsHome()])
      .then(([s, l, h]) => {
        setSummary(s);
        setRecent(l.items.slice(0, 5));
        setCounts(h.counts);
      })
      .catch((e: unknown) => setError(errorMessage(e)));
  }, []);
  const first = (ctx.user.display_name ?? '').split(' ')[0] ?? '';
  const personal = ctx.workspace === 'personal';

  return (
    <div className="sg-page sg-page--wide">
      <h1 className="sg-h1">
        {greeting(new Date())}
        {first !== '' ? `, ${first}` : ''}.
      </h1>
      <p className="sg-lede">{personal ? 'Here’s what’s happening with your documents.' : 'Here’s what’s happening with your agreements.'}</p>
      {personal && ctx.personal_sending_enabled !== true ? (
        <div className="sg-note" style={{ marginTop: 14 }} data-testid="personal-note">
          <span className="sg-tag sg-tag--grey">Personal</span>
          Sending from a personal account isn’t enabled yet. You can see envelopes you’re part of here.
        </div>
      ) : null}
      {/* Aramo Sign Personal (Free) §4 — 2 a day, 5 a month, from the backend's ledger. */}
      {personal && ctx.personal_sending_enabled === true ? <PersonalAllowance /> : null}
      {/* SMS-CONSENT-1 §2 (R-3) — the optional step after signup (only while texts are available). */}
      <SmsSignupStep />
      {error !== '' ? <ErrorBox>{error}</ErrorBox> : null}
      {summary === null && error === '' ? <Loading /> : null}
      {summary !== null && counts !== null ? (
        <>
          {/* LIST-MODEL-1 LM-5 (§3.9) — every card opens Agreements already set to its view, status or
              quick view, and its number is the server's count for that exact list (the shared rule). */}
          <div className="sg-grid sg-grid--5" style={{ marginTop: 22 }} data-testid="home-cards">
            {HOME_CARDS.map((k) => (
              <Stat key={k} testId={`home-card-${k}`} to={`${base}/envelopes?${homeCardParams(k)}`} label={HOME_CARD[k].label} n={counts[k]} sub={homeCardSub(k, counts[k])} color={CARD_COLOR[k]} />
            ))}
          </div>
          <div className="sg-grid sg-grid--main" style={{ marginTop: 14 }}>
            <section className="sg-card">
              <div className="sg-card__head">
                Recent envelopes
                <Link className="sg-card__end" to={`${base}/envelopes`}>
                  View all
                </Link>
              </div>
              {recent !== null && recent.length === 0 ? (
                <div className="sg-empty">
                  <div className="sg-empty__t">No envelopes yet</div>
                  {ctx.can_send ? <Link to={`${base}/envelopes/new`}>Create your first envelope</Link> : null}
                </div>
              ) : null}
              {(recent ?? []).map((e) => (
                <Link key={e.id} className="sg-row" to={`${base}/envelopes/${e.id}${e.status === 'DRAFT' && ctx.can_send ? '/edit?step=1' : ''}`}>
                  <div className="sg-row__main">
                    <div className="sg-row__t sg-ellipsis">{e.subject}</div>
                    <div className="sg-row__s sg-ellipsis">
                      {e.recipients.map((r) => r.name).join(', ') || '(no recipients yet)'} · {rel(e.last_activity_at)}
                    </div>
                  </div>
                  <StatusPill status={e.status} />
                </Link>
              ))}
            </section>
            <div className="sg-grid">
              <section className="sg-card">
                <div className="sg-card__head">Quick actions</div>
                <div className="sg-card__body sg-grid sg-grid--2">
                  {ctx.can_send ? (
                    <Link className="sg-btn" style={{ justifyContent: 'flex-start' }} to={`${base}/envelopes/new`}>
                      Upload document
                    </Link>
                  ) : (
                    <span className="sg-btn" aria-disabled="true" style={{ justifyContent: 'flex-start', opacity: 0.5 }}>
                      Upload document
                    </span>
                  )}
                  {personal ? null : (
                    <Link className="sg-btn" style={{ justifyContent: 'flex-start' }} to={`${base}/templates`}>
                      Use template
                    </Link>
                  )}
                  <Link className="sg-btn" style={{ justifyContent: 'flex-start' }} to={`${base}/envelopes?${homeCardParams('awaiting')}`}>
                    Awaiting signatures
                  </Link>
                  <Link className="sg-btn" style={{ justifyContent: 'flex-start' }} to={`${base}/activity`}>
                    Recent activity
                  </Link>
                </div>
              </section>
              <section className="sg-card" data-testid="completion-chart">
                <div className="sg-card__head">
                  Completion · last 6 months
                  <span className="sg-card__end sg-muted">{summary.completion_rate === null ? 'No envelopes sent yet' : `${summary.completion_rate}% completed`}</span>
                </div>
                <div className="sg-card__body">
                  <Bars months={summary.months} height={70} />
                </div>
              </section>
              <section className="sg-card">
                <div className="sg-card__head">
                  Expiring soon
                  <Link className="sg-card__end" to={`${base}/envelopes?${homeCardParams('expiring_soon')}`} data-testid="expiring-see-all">
                    See all
                  </Link>
                </div>
                <div className="sg-card__body">
                  {summary.expiring_soon.length === 0 ? <div className="sg-muted">Nothing expires in the next 3 days.</div> : null}
                  {summary.expiring_soon.map((x) => {
                    return (
                      <div key={x.id} className="sg-settings-row">
                        <Link to={`${base}/envelopes/${x.id}`} style={{ color: 'var(--ink)' }} className="sg-ellipsis">
                          {x.subject}
                        </Link>
                        <span style={{ marginLeft: 'auto', color: 'var(--warn)', fontWeight: 600, whiteSpace: 'nowrap' }}>{expiresInLabel(new Date(x.expires_at))}</span>
                      </div>
                    );
                  })}
                </div>
              </section>
            </div>
          </div>
        </>
      ) : null}
    </div>
  );
}

const CARD_COLOR: Readonly<Record<HomeCardKey, string>> = {
  needs_signature: 'var(--accent)',
  awaiting: 'var(--ink)',
  drafts: 'var(--ink)',
  completed_month: 'var(--ok)',
  declined_expired: 'var(--bad)',
};

function Stat({ to, label, n, sub, color, testId }: { to: string; label: string; n: number; sub: string; color: string; testId?: string }) {
  return (
    <Link to={to} className="sg-card sg-stat" aria-label={`${label}: ${n} ${sub}`} data-testid={testId}>
      <div className="sg-stat__l">{label}</div>
      <div className="sg-stat__n" style={{ color }}>
        {n}
      </div>
      <div className="sg-stat__s">{sub}</div>
    </Link>
  );
}

// Stacked monthly bars from REAL data: completed · in progress / other · declined or expired.
export function Bars({ months, height = 150 }: { months: Summary['months']; height?: number }) {
  const max = Math.max(1, ...months.map((m) => m.sent));
  return (
    <div>
      <div className="sg-bars" style={{ height }}>
        {months.map((m) => {
          const other = Math.max(0, m.sent - m.completed - m.declined_or_expired);
          const h = (v: number) => `${(v / max) * 100}%`;
          return (
            <div key={m.month} className="sg-bars__col" title={`${monthLabel(m.month)}: ${m.sent} sent, ${m.completed} completed`}>
              <div style={{ height: h(m.completed), background: 'var(--accent)', borderRadius: '3px 3px 0 0' }} />
              <div style={{ height: h(other), background: '#A9B8F1' }} />
              <div style={{ height: h(m.declined_or_expired), background: '#F6D9D6' }} />
              {m.sent === 0 ? <div style={{ height: 2, background: 'var(--line)' }} /> : null}
            </div>
          );
        })}
      </div>
      <div style={{ display: 'flex', gap: 8 }}>
        {months.map((m) => (
          <div key={m.month} className="sg-bars__lab" style={{ flex: 1 }}>
            {monthLabel(m.month)}
          </div>
        ))}
      </div>
    </div>
  );
}
