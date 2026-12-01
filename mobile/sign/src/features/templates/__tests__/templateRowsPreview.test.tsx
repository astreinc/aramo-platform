// FIXED-PREVIEW-1 A1-3 — the row's Preview control: offered only where the caller passes it,
// and unavailable while offline (the row is disabled), like Use.
import { fireEvent, render, screen } from '@testing-library/react-native';

import { TemplateRows } from '../TemplateRows';
import type { TemplateRowModel } from '../templatesModel';

const ROW = {
  title: 'Incorporation checklist',
  meta: 'Incorporation · Version 1',
  description: null,
  badge: null,
  accessibilityLabel: 'Incorporation checklist',
  template: { id: 'tpl-1', name: 'Incorporation checklist' },
} as unknown as TemplateRowModel;

describe('TemplateRows — Preview', () => {
  it('is shown only when offered, and opens the preview for that template', () => {
    const onPreview = jest.fn();
    const { rerender } = render(<TemplateRows rows={[ROW]} onUse={jest.fn()} />);
    expect(screen.queryByTestId('template-preview-0')).toBeNull();
    rerender(<TemplateRows rows={[ROW]} onUse={jest.fn()} onPreview={onPreview} />);
    fireEvent.press(screen.getByTestId('template-preview-0'));
    expect(onPreview).toHaveBeenCalledWith(ROW.template);
  });

  it('is disabled offline (the row is disabled)', () => {
    const onPreview = jest.fn();
    render(<TemplateRows rows={[ROW]} onUse={jest.fn()} onPreview={onPreview} disabled />);
    expect(screen.getByTestId('template-preview-0')).toBeDisabled();
    fireEvent.press(screen.getByTestId('template-preview-0'));
    expect(onPreview).not.toHaveBeenCalled();
  });
});

// TEMPLATES-PARITY-1 (LOCKED 37fbdc95) item 2 — the name takes the full width; the star,
// Preview and Use go on a second line only where those controls are shown.
describe('TemplateRows — layout', () => {
  it('puts the star, Preview and Use on a second line under the full-width name', () => {
    render(<TemplateRows rows={[ROW]} onUse={jest.fn()} onPreview={jest.fn()} onToggleFavorite={jest.fn()} />);
    const head = screen.getByTestId('template-head-0');
    const controls = screen.getByTestId('template-controls-0');
    expect(screen.getByTestId('template-0')).toHaveStyle({ flexDirection: 'column' });
    expect(head).toHaveTextContent(/Incorporation checklist/);
    expect(controls).toContainElement(screen.getByTestId('template-star-0'));
    expect(controls).toContainElement(screen.getByTestId('template-preview-0'));
    expect(controls).toHaveTextContent(/Use/);
    expect(head).not.toContainElement(screen.getByTestId('template-preview-0'));
  });

  it('keeps one line where no star or Preview is shown (Add documents, Sign a document)', () => {
    render(<TemplateRows rows={[ROW]} onUse={jest.fn()} />);
    expect(screen.queryByTestId('template-head-0')).toBeNull();
    expect(screen.queryByTestId('template-controls-0')).toBeNull();
    expect(screen.getByTestId('template-0')).toHaveStyle({ flexDirection: 'row' });
  });
});
