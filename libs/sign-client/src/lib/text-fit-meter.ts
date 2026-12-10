// TEXT-FIT-1 (LOCKED) TF-4 / TF-6 — the words and the edit rule both signer editors (sign-web's
// field dialog, the app's FieldEditor) and both sender editors use for "does this text fit its
// box". The measure is @aramo/sign-fields textFit (the PDF stamper's own layout and font).
import { fieldTextFit, fieldValueDisplay, type FieldOptions } from '@aramo/sign-fields';

export const TEXT_FIT_COPY = {
  room: (n: number) => `Room for about ${n} more ${n === 1 ? 'character' : 'characters'}`,
  full: 'The box is full',
  over: 'Too long for this box. Shorten it to save.',
} as const;

export interface TextFitMeterField {
  readonly field_type: string;
  readonly options?: FieldOptions | Readonly<Record<string, unknown>> | null;
  readonly width?: number | null;
  readonly height?: number | null;
  readonly font_size?: number | null;
}

export type TextFitMeterState = 'room' | 'full' | 'over';

export interface TextFitMeter {
  readonly state: TextFitMeterState;
  readonly text: string;
  /** About how many more characters fit (0 when full or over). */
  readonly remaining: number;
}

/** TF-4 — the meter under the signer's text box, or null when the field has no fit rule. */
export function textFitMeter(f: TextFitMeterField, value: string): TextFitMeter | null {
  const printed = value.trim().length === 0 ? '' : fieldValueDisplay({ field_type: f.field_type, options: (f.options ?? null) as FieldOptions | null }, value);
  const fit = fieldTextFit(f, printed);
  if (fit === null) return null;
  if (!fit.fits) return { state: 'over', text: TEXT_FIT_COPY.over, remaining: 0 };
  if (fit.remaining === 0) return { state: 'full', text: TEXT_FIT_COPY.full, remaining: 0 };
  return { state: 'room', text: TEXT_FIT_COPY.room(fit.remaining), remaining: fit.remaining };
}

/**
 * TF-4 — the value an edit leaves: typing one more character into a full box is not accepted
 * (the text stays as it was); anything else (a paste, a deletion) is kept as typed, even when it
 * is too long, so nothing is ever cut for the signer (D-4).
 */
export function acceptTextEdit(f: TextFitMeterField, previous: string, next: string): string {
  if (next.length !== previous.length + 1) return next;
  const before = textFitMeter(f, previous);
  if (before === null || before.state === 'over') return next;
  return textFitMeter(f, next)?.state === 'over' ? previous : next;
}

/**
 * UAT TPL-05 (2026-12-08) — the length the text box itself should stop at: the current text plus
 * what the meter says still fits (null when there is no fit rule or the text is already too long,
 * so a deletion is never blocked). An editor gives it to the native box (React Native maxLength)
 * so a keystroke the box can't take is never shown: on Android a refused keystroke otherwise stays
 * on screen while the saved value drops it.
 */
export function textFitInputCap(f: TextFitMeterField, value: string): number | null {
  const m = textFitMeter(f, value);
  if (m === null || m.state === 'over') return null;
  return value.length + m.remaining;
}

/** TF-6 — the sender's hint lives in @aramo/sign-fields (the web field editor reads that lib). */
export { boxFitHint, textFit, textFitFill } from '@aramo/sign-fields';
