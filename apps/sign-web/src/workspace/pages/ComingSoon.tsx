// COMING-SOON-1 (LOCKED d81df592) R-5 — the "Coming soon" card shows the list the server sends with the
// plans (GET /v1/sign/billing/plans `coming_soon`); the web keeps no list of its own. Catalog v2 P-1
// wording: planned features, visibly not part of any plan and not sold. Nothing pending → no card.
export function ComingSoon({ items }: { items: readonly { key: string; label: string }[] | undefined }) {
  if (items === undefined || items.length === 0) return null;
  return (
    <section className="sg-card" data-testid="plans-coming-soon" aria-label="Coming soon">
      <div className="sg-card__head">
        Coming soon
        <span className="sg-card__end sg-tag sg-tag--grey">Not included in any plan yet</span>
      </div>
      <div className="sg-card__body">
        <p className="sg-help" style={{ marginTop: 0 }}>
          These features are planned. They are not part of any plan and are not sold until they are released.
        </p>
        <ul style={{ margin: 0, paddingLeft: 18, columns: 2 }}>
          {items.map((f) => (
            <li key={f.key} className="sg-muted">
              {f.label}
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
