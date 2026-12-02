// TEMPLATES-PARITY-1 (LOCKED 37fbdc95) item 7a — a typed value on the signing page, sized by the
// PDF rule (@aramo/sign-client signerTextFit, one rule with the web signing page): at most 11pt
// scaled to the page; a multi-line field wraps inside its box (as many lines as fit, then
// truncated, as the stamper clips); single-line text keeps one line.
import type { ScreenTextFit } from '@aramo/sign-client';
import { Text } from 'react-native';

/** The PDF stamper's line height (TEXT_BOX_LINE_HEIGHT), as a multiple of the size. */
const LINE_HEIGHT = 1.15;

export function SignerText({
  text,
  fit,
  boxHeight,
  color = '#0B1F6B',
  testID,
}: {
  readonly text: string;
  readonly fit: ScreenTextFit;
  /** The box height on screen (dp). */
  readonly boxHeight: number;
  readonly color?: string;
  readonly testID?: string;
}) {
  const lineHeight = fit.fontSize * LINE_HEIGHT;
  const lines = fit.wraps ? Math.max(1, Math.floor(boxHeight / lineHeight)) : 1;
  return (
    <Text
      testID={testID}
      numberOfLines={lines}
      ellipsizeMode="tail"
      maxFontSizeMultiplier={1}
      style={{
        color,
        fontSize: fit.fontSize,
        lineHeight,
        ...(fit.wraps ? { alignSelf: 'stretch' as const, textAlign: 'left' as const, paddingHorizontal: 2 } : null),
      }}
    >
      {text}
    </Text>
  );
}
