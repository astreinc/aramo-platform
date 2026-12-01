import { TEMPLATE_SECTION_LABELS, templateSection } from '../index.js';

// TEMPLATES-PARITY-1 (LOCKED 37fbdc95) item 1, L-1 — one grouping rule for web and the app.
describe('templateSection', () => {
  it("an account's own template is always My templates", () => {
    expect(templateSection({ owner_scope: 'TENANT' }, 'PERSONAL')).toBe('mine');
    expect(templateSection({ owner_scope: 'TENANT' }, 'BUSINESS')).toBe('mine');
  });

  it('an Aramo fixed form is My templates for a Personal account only', () => {
    expect(templateSection({ owner_scope: 'PLATFORM', template_kind: 'FIXED_FORM' }, 'PERSONAL')).toBe('mine');
    expect(templateSection({ owner_scope: 'PLATFORM', template_kind: 'FIXED_FORM' }, 'BUSINESS')).toBe('shared');
    expect(templateSection({ owner_scope: 'PLATFORM', template_kind: 'FIXED_FORM' }, null)).toBe('shared');
  });

  it('any other Aramo template stays Aramo templates', () => {
    expect(templateSection({ owner_scope: 'PLATFORM', template_kind: 'EDITABLE' }, 'PERSONAL')).toBe('shared');
    expect(templateSection({ owner_scope: 'PLATFORM' }, 'PERSONAL')).toBe('shared');
    expect(templateSection({}, 'BUSINESS')).toBe('shared');
  });

  it('the section labels are the web words', () => {
    expect(TEMPLATE_SECTION_LABELS).toEqual({ mine: 'My templates', shared: 'Aramo templates' });
  });
});
