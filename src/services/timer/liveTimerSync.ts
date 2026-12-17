import {
  getLiveTimerSyncMeta,
  getOrCreateDeviceId,
  getUserIdSetting,
  saveLiveTimerSyncMeta,
} from '../../db/repositories/settingsRepository';
import { useSettingsStore } from '../../store/settingsStore';
import { createLiveTimerSync } from './liveTimerSyncEngine';

export {
  createLiveTimerSync,
  LIVE_TIMER_POLL_INTERVAL_MS,
  toSharedStopwatchState,
  toSharedTimerState,
} from './liveTimerSyncEngine';
export type {
  LiveTimerBindings,
  LiveTimerSnapshot,
  LiveTimerSyncDeps,
  LiveTimerSyncMeta,
  SharedLiveState,
  SharedStopwatchState,
  SharedTimerState,
} from './liveTimerSyncEngine';

export const liveTimerSync = createLiveTimerSync({
  isEnabled: () => {
    const settings = useSettingsStore.getState();
    return settings.liveTimerSyncEnabled && Boolean(settings.userId);
  },
  getBackendUrl: () => useSettingsStore.getState().backendUrl,
  getUserId: getUserIdSetting,
  getOrCreateDeviceId,
  getMeta: getLiveTimerSyncMeta,
  saveMeta: saveLiveTimerSyncMeta,
});
