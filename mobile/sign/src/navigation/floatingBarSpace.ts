// The floating tab bar's size, apart from the bar itself, so any tab screen can clear it without
// importing the bar's menus (UAT Ap-528: the Deleted view's last Restore sat under the bar).
import { useSafeAreaInsets } from 'react-native-safe-area-context';

export const BAR_HEIGHT = 62;
export const BAR_TOP_PAD = 10;

export function barBottom(insetBottom: number): number {
  return Math.max(insetBottom, 12) + 6;
}

/** Bottom padding a tab screen's scroll content needs to clear the floating bar. */
export function useFloatingBarSpace(): number {
  const insets = useSafeAreaInsets();
  return barBottom(insets.bottom) + BAR_HEIGHT + BAR_TOP_PAD + 12;
}
