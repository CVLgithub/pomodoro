import { useEffect } from 'react';
import { AppState, Platform } from 'react-native';

import { syncAndReload } from '../services/sync/fullSync';
import { LIVE_TIMER_POLL_INTERVAL_MS, liveTimerSync } from '../services/timer/liveTimerSync';
import { useSettingsStore } from '../store/settingsStore';
import { useStopwatchStore } from '../store/stopwatchStore';
import { useTimerStore } from '../store/timerStore';

/** Wartezeit, bis das andere Gerät die beendete Session an den Server geschickt hat. */
const SESSION_SYNC_DELAY_MS = 2500;

liveTimerSync.bind({
  getLocalTimerState: () => useTimerStore.getState(),
  applyRemoteTimerState: async (remoteState) => {
    const previous = useTimerStore.getState();
    await useTimerStore.getState().applyRemoteState(remoteState);

    // Ein anderes Gerät hat eine Fokus-Session beendet: deren Session nachladen.
    const focusEnded =
      previous.activeMode === 'focus' && previous.status !== 'idle' && remoteState.status === 'idle';
    if (focusEnded) {
      setTimeout(() => void syncAndReload(), SESSION_SYNC_DELAY_MS);
    }
  },
  getLocalStopwatchState: () => useStopwatchStore.getState(),
  applyRemoteStopwatchState: async (remoteState) => {
    const previous = useStopwatchStore.getState();
    await useStopwatchStore.getState().applyRemoteState(remoteState);

    // Ein anderes Gerät hat die Stoppuhr beendet: die gespeicherte Session nachladen.
    const stopwatchEnded = previous.status === 'running' && remoteState.status === 'idle';
    if (stopwatchEnded) {
      setTimeout(() => void syncAndReload(), SESSION_SYNC_DELAY_MS);
    }
  },
});

const isForeground = (): boolean => {
  if (Platform.OS === 'web' && typeof document !== 'undefined') {
    return document.visibilityState === 'visible';
  }
  return AppState.currentState === 'active';
};

/** Gleicht den Timer im Vordergrund regelmäßig mit dem Server ab, solange Live-Sync an ist. */
export const useLiveTimerSync = (isReady: boolean): void => {
  const enabled = useSettingsStore((state) => state.liveTimerSyncEnabled);
  const userId = useSettingsStore((state) => state.userId);

  useEffect(() => {
    if (!isReady || !enabled || !userId) {
      return;
    }

    const pull = () => {
      if (!isForeground()) {
        return;
      }
      void liveTimerSync
        .pull()
        .then(() => useTimerStore.getState().reconcileWithClock())
        .catch(() => {
          // Offline oder Server ohne Live-Endpunkt: beim nächsten Takt erneut versuchen.
        });
    };

    pull();
    const interval = setInterval(pull, LIVE_TIMER_POLL_INTERVAL_MS);
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        pull();
      }
    });
    const onVisibility = () => pull();
    if (Platform.OS === 'web' && typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
    }

    return () => {
      clearInterval(interval);
      subscription.remove();
      if (Platform.OS === 'web' && typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
    };
  }, [enabled, isReady, userId]);
};
