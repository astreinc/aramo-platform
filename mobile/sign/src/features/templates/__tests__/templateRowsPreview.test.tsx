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
