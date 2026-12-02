// TEMPLATES-PARITY-1 (LOCKED 37fbdc95) item 7a — the app's signing page sizes a typed value by the
// PDF rule (one rule with the web): capped at 11pt scaled to the page, multi-line wraps.
import { signerTextFit } from '@aramo/sign-client';
import { render, screen } from '@testing-library/react-native';
import { StyleSheet } from 'react-native';

import { SignerText } from '../SignerText';

const SCALE = 0.6; // dp per PDF point (a 612pt page shown 367dp wide)

function shown(fieldType: string, value: string, box: { width: number; height: number }) {
  const fit = signerTextFit({ value, fieldType, box, pxPerPoint: SCALE });
  render(<SignerText testID="t" text={value} fit={fit} boxHeight={box.height * SCALE} />);
  const node = screen.getByTestId('t');
  return { style: StyleSheet.flatten(node.props.style), lines: node.props.numberOfLines as number };
}

describe('SignerText', () => {
  it('a tall multi-line box wraps at 11pt × page scale, never sized from the box height', () => {
    const { style, lines } = shown('MULTILINE_TEXT', 'Discussion notes for the meeting', { width: 230, height: 200 });
    expect(style.fontSize).toBeCloseTo(11 * SCALE);
    expect(lines).toBeGreaterThan(1);
    expect(style.textAlign).toBe('left');
  });

  it('a tall single-line box keeps one line at the same cap', () => {
    const { style, lines } = shown('TEXT', 'Jane', { width: 220, height: 120 });
    expect(style.fontSize).toBeCloseTo(11 * SCALE);
    expect(lines).toBe(1);
  });
});
