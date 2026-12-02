// TEMPLATES-PARITY-1 (LOCKED 37fbdc95) item 6 — a field's label fits its box in the app's field
// editor: one rule with the web editor (@aramo/sign-client fieldLabelFontSize), min 7, truncated.
import { fieldLabelFontSize } from '@aramo/sign-client';
import { render, screen } from '@testing-library/react-native';
import { StyleSheet } from 'react-native';

import { FieldBox } from '../FieldBox';
import type { EditorField } from '../editorReducer';

function field(over: Partial<EditorField>): EditorField {
  return {
    key: 'f1',
    docKey: 'd1',
    page: 0,
    recipientKey: 'r1',
    type: 'MULTILINE_TEXT',
    required: false,
    x: 10,
    y: 10,
    width: 230,
    height: 66,
    ...over,
  } as EditorField;
}

function labelSize(): { fontSize: number; numberOfLines: number; maxFontSizeMultiplier: number } {
  const node = screen.getByTestId('label-of-f1');
  return {
    fontSize: StyleSheet.flatten(node.props.style).fontSize as number,
    numberOfLines: node.props.numberOfLines as number,
    maxFontSizeMultiplier: node.props.maxFontSizeMultiplier as number,
  };
}

const props = { page: { width: 612, height: 792 }, scale: 1, color: '#2447D8', selected: false, accessibilityLabel: 'Field', dispatch: jest.fn() };

describe('FieldBox label size', () => {
  it('a roomy box keeps the full size', () => {
    render(<FieldBox {...props} field={field({})} />);
    expect(labelSize()).toEqual({ fontSize: 11, numberOfLines: 1, maxFontSizeMultiplier: 1 });
  });

  it('a short box shrinks the label to its height instead of clipping it', () => {
    render(<FieldBox {...props} field={field({ type: 'TEXT', height: 12 })} />);
    const size = labelSize().fontSize;
    expect(size).toBe(fieldLabelFontSize(12, 230, 'Text'));
    expect(size).toBeLessThan(11);
    expect(size).toBeGreaterThanOrEqual(7);
  });

  it('the Sign a document look follows the same rule', () => {
    render(<FieldBox {...props} look="self" field={field({ type: 'TEXT', height: 10, width: 30 })} />);
    expect(labelSize().fontSize).toBe(7);
  });
});
