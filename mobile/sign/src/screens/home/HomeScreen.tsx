// Home tab (M-A4 §2, M-A20): the shared top bar over the Home body. HomeBody keeps Welcome
// and the count chips fixed and owns the scroll view below them (plan banner, Assigned tasks,
// Agreement activity) with pull-to-refresh, leaving room at the bottom for the tab pill.
import { View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { TopBar } from '../../components/TopBar';
import { HomeBody } from '../../features/home/HomeBody';
import { useTheme } from '../../theme';

export function HomeScreen() {
  const t = useTheme();
  const insets = useSafeAreaInsets();
  return (
    <View
      testID="home-screen"
      style={{ flex: 1, backgroundColor: t.color.screen, paddingTop: insets.top }}
    >
      <TopBar />
      <HomeBody />
    </View>
  );
}
