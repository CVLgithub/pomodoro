import { create } from 'zustand';

import { GENERAL_TAG_ID } from '../constants/config';
import { createSession } from '../db/repositories/sessionsRepository';
import {
  getDailyFocusGoalHookDate,
  getDailyFocusGoalNotifiedDate,
  saveDailyFocusGoalHookDate,
  saveDailyFocusGoalNotifiedDate,
} from '../db/repositories/settingsRepository';
import { triggerLaMetricChart } from '../services/api/learnedTimeService';
import { notificationService } from '../services/notifications/notificationService';
import { getTagById } from '../db/repositories/tagsRepository';
import { getTaskById } from '../db/repositories/tasksRepository';
import { getTimerState, saveTimerState } from '../db/repositories/timerStateRepository';
import { syncManager } from '../services/sync/syncManager';
import { toSessionPushPayload } from '../services/sync/payloads';
import { announceSavedSession } from '../services/feedback/sessionFeedback';
import { buildFocusSession, isTimerExpired } from '../services/timer/timerResume';
import { timerEngine } from '../services/timer/timerEngine';
import { liveTimerSync, SharedTimerState } from '../services/timer/liveTimerSync';
import { TimerMode, TimerStateRecord } from '../types/timer';
import { Session } from '../types/session';
import { getTodayDateKey, toLocalIsoString } from '../utils/date';
import { haptics } from '../utils/haptics';
import { useSessionsStore } from './sessionsStore';
import { useSettingsStore } from './settingsStore';
import { useSyncStore } from './syncStore';
import { showToast } from './uiStore';

type TimerStateShape = Omit<TimerStateRecord, 'updatedAt'>;
let durationSaveRequestId = 0;
let completionRequestId = 0;

interface TimerStoreState extends TimerStateRecord {
  isHydrated: boolean;
  hydrate: () => Promise<void>;
  setMode: (mode: TimerMode) => Promise<void>;
  setDurations: (
    durations: Partial<
      Pick<TimerStateRecord, 'focusMinutes' | 'shortBreakMinutes' | 'longBreakMinutes'>
    >,
  ) => Promise<void>;
  selectTask: (taskId: string | null) => Promise<void>;
  setFreeSessionTag: (tagId: string) => Promise<void>;
  start: () => Promise<void>;
  pause: () => Promise<void>;
  resume: () => Promise<void>;
  reset: () => Promise<void>;
  extend: (minutes: number) => Promise<void>;
  finishNow: () => Promise<void>;
  reconcileWithClock: () => Promise<void>;
  /** Übernimmt einen Timer-Zustand, den ein anderes Gerät per Live-Sync geschrieben hat. */
  applyRemoteState: (state: SharedTimerState) => Promise<void>;
  handleDeletedTask: (taskId: string) => Promise<void>;
  handleDeletedTag: (tagId: string) => Promise<void>;
}

const stripUpdatedAt = (state: TimerStateRecord): TimerStateShape => {
  const { updatedAt: _updatedAt, ...rest } = state;
  return rest;
};

const syncTimerCompletionNotification = async (
  mode: TimerMode,
  remainingSeconds: number,
): Promise<void> => {
  const preferences = useSettingsStore.getState().notificationPreferences;
  const shouldNotify =
    (mode === 'focus' && preferences.notifyOnFocusEnd) ||
    (mode !== 'focus' && preferences.notifyOnBreakEnd);

  if (!shouldNotify) {
    await notificationService.cancelTimerCompletionNotification();
    return;
  }

  const granted = await notificationService.getPermissionStatus();
  if (!granted) {
    return;
  }

  await notificationService.scheduleTimerCompletionNotification(mode, remainingSeconds);
};

/** Prüft, ob diese Session das Tagesziel erstmals erreicht. Gibt dann die Zielstunden zurück. */
const getNewlyReachedDailyFocusGoalHours = (sessionDurationMinutes: number): number | null => {
  const targetHours = useSettingsStore.getState().notificationPreferences.dailyFocusGoalHours;

  if (!targetHours) {
    return null;
  }

  const todayKey = getTodayDateKey();
  const todaysMinutesBeforeCompletion = useSessionsStore
    .getState()
    .sessions.filter((session) => session.date === todayKey)
    .reduce((total, session) => total + session.durationMinutes, 0);
  const todaysMinutesAfterCompletion = todaysMinutesBeforeCompletion + sessionDurationMinutes;
  const targetMinutes = targetHours * 60;

  if (
    todaysMinutesBeforeCompletion >= targetMinutes ||
    todaysMinutesAfterCompletion < targetMinutes
  ) {
    return null;
  }

  return targetHours;
};

const maybeNotifyDailyFocusGoalReached = async (targetHours: number): Promise<void> => {
  const todayKey = getTodayDateKey();
  const lastNotifiedDate = await getDailyFocusGoalNotifiedDate();
  if (lastNotifiedDate === todayKey) {
    return;
  }

  const granted = await notificationService.getPermissionStatus();
  if (!granted) {
    return;
  }

  await notificationService.sendDailyGoalReachedNotification(targetHours);
  await saveDailyFocusGoalNotifiedDate(todayKey);
};

/** Löst beim ersten Erreichen des Tagesziels den LaMetric-Chart (Home-Assistant-Webhook) aus. */
const maybeTriggerDailyFocusGoalHook = async (): Promise<void> => {
  const todayKey = getTodayDateKey();
  if ((await getDailyFocusGoalHookDate()) === todayKey) {
    return;
  }

  try {
    await triggerLaMetricChart();
    await saveDailyFocusGoalHookDate(todayKey);
  } catch {
    // Der Hook ist optional (Backend ohne Webhook-URL, offline): Fehler nicht an die UI geben.
  }
};

/** Speichert die Fokuszeit einer beendeten Session und stößt Statistik, Tagesziel und Sync an. */
const recordFocusSession = async (
  state: TimerStateRecord,
  endedAt: string,
): Promise<Session | null> => {
  const task = state.selectedTaskId ? await getTaskById(state.selectedTaskId) : null;
  const sessionInput = buildFocusSession(state, task, endedAt);

  if (!sessionInput) {
    return null;
  }

  const createdSession = await createSession(sessionInput);
  const reachedGoalHours = getNewlyReachedDailyFocusGoalHours(createdSession.durationMinutes);
  if (reachedGoalHours !== null) {
    await maybeNotifyDailyFocusGoalReached(reachedGoalHours);
  }
  await useSessionsStore.getState().loadSessions();

  let isSessionSynced = true;
  try {
    await syncManager.pushSession(toSessionPushPayload(createdSession));
  } catch {
    // Sync failures are stored in the queue.
    isSessionSynced = false;
  }
  await useSyncStore.getState().loadQueue();

  // Das Backend rechnet mit den synchronisierten Sessions, daher erst nach erfolgreichem Push.
  const { triggerLaMetricOnDailyGoal } = useSettingsStore.getState().notificationPreferences;
  if (reachedGoalHours !== null && triggerLaMetricOnDailyGoal && isSessionSynced) {
    await maybeTriggerDailyFocusGoalHook();
  }
  return createdSession;
};

export const useTimerStore = create<TimerStoreState>((set, get) => ({
  ...timerEngine.createDefaultState(),
  isHydrated: false,
  hydrate: async () => {
    let record = await getTimerState();

    if (record.selectedTaskId) {
      const selectedTask = await getTaskById(record.selectedTaskId);
      const taskTag = selectedTask ? await getTagById(selectedTask.tagId) : null;
      if (!selectedTask || selectedTask.isCompleted || !taskTag || taskTag.isCompleted) {
        record = {
          ...record,
          selectedTaskId: null,
          selectedTagId: GENERAL_TAG_ID,
        };
      }
    }

    const selectedTag = await getTagById(record.selectedTagId);
    if (!selectedTag || selectedTag.isCompleted) {
      record = {
        ...record,
        selectedTaskId: null,
        selectedTagId: GENERAL_TAG_ID,
      };
    }

    const persisted = await saveTimerState(stripUpdatedAt(record));
    set({ ...persisted, isHydrated: true });
  },
  setMode: async (mode) => {
    const current = get();
    if (current.status !== 'idle') {
      return;
    }

    const persisted = await saveTimerState(
      stripUpdatedAt(timerEngine.withMode(current, mode)),
    );
    set({ ...persisted });
    liveTimerSync.publish(persisted);
  },
  setDurations: async (durations) => {
    const values = Object.values(durations);
    if (values.some((value) => typeof value === 'number' && value <= 0)) {
      throw new Error('Die Dauer muss mindestens eine Minute betragen.');
    }

    const nextState = timerEngine.withDurations(get(), durations);
    const requestId = ++durationSaveRequestId;

    set({ ...nextState });

    const persisted = await saveTimerState(stripUpdatedAt(nextState));
    if (requestId !== durationSaveRequestId) {
      return;
    }

    set({ ...persisted });
    liveTimerSync.publish(persisted);
  },
  selectTask: async (taskId) => {
    const current = get();

    if (!taskId) {
      const persisted = await saveTimerState(
        stripUpdatedAt({
          ...current,
          selectedTaskId: null,
          selectedTagId: current.selectedTagId || GENERAL_TAG_ID,
        }),
      );
      set({ ...persisted });
      liveTimerSync.publish(persisted);
      return;
    }

    const task = await getTaskById(taskId);

    if (!task) {
      throw new Error('Die Aufgabe wurde nicht gefunden.');
    }

    const persisted = await saveTimerState(
      stripUpdatedAt({
        ...current,
        selectedTaskId: task.id,
        selectedTagId: task.tagId,
      }),
    );
    set({ ...persisted });
    liveTimerSync.publish(persisted);
  },
  setFreeSessionTag: async (tagId) => {
    const current = get();
    const tag = await getTagById(tagId);

    if (!tag) {
      throw new Error('Der Tag wurde nicht gefunden.');
    }

    const persisted = await saveTimerState(
      stripUpdatedAt({
        ...current,
        selectedTaskId: null,
        selectedTagId: tag.id,
      }),
    );
    set({ ...persisted });
    liveTimerSync.publish(persisted);
  },
  start: async () => {
    const current = get();
    if (current.status !== 'idle') {
      return;
    }

    const nextState = timerEngine.start(current);
    const persisted = await saveTimerState(stripUpdatedAt(nextState));
    set({ ...persisted });
    liveTimerSync.publish(persisted);
    await syncTimerCompletionNotification(
      nextState.activeMode,
      timerEngine.getRemainingSeconds(nextState),
    );
  },
  pause: async () => {
    const current = get();
    if (current.status !== 'running') {
      return;
    }

    const persisted = await saveTimerState(stripUpdatedAt(timerEngine.pause(current)));
    set({ ...persisted });
    liveTimerSync.publish(persisted);
    await notificationService.cancelTimerCompletionNotification();
  },
  resume: async () => {
    const current = get();
    if (current.status !== 'paused') {
      return;
    }

    const nextState = timerEngine.resume(current);
    const persisted = await saveTimerState(stripUpdatedAt(nextState));
    set({ ...persisted });
    liveTimerSync.publish(persisted);
    await syncTimerCompletionNotification(
      nextState.activeMode,
      timerEngine.getRemainingSeconds(nextState),
    );
  },
  extend: async (minutes) => {
    const current = get();

    if (current.status === 'idle' || minutes <= 0) {
      return;
    }

    const nextState = timerEngine.extend(current, Math.round(minutes * 60));
    const persisted = await saveTimerState(stripUpdatedAt(nextState));
    set({ ...persisted });
    liveTimerSync.publish(persisted);

    if (nextState.status === 'running') {
      await syncTimerCompletionNotification(
        nextState.activeMode,
        timerEngine.getRemainingSeconds(nextState),
      );
    }
  },
  reset: async () => {
    const persisted = await saveTimerState(stripUpdatedAt(timerEngine.reset(get())));
    set({ ...persisted });
    liveTimerSync.publish(persisted);
    await notificationService.cancelTimerCompletionNotification();
  },
  finishNow: async () => {
    const current = get();
    if (current.status === 'idle') {
      return;
    }

    const requestId = ++completionRequestId;

    const now = new Date();
    const endedAt = toLocalIsoString(now);
    const finished = timerEngine.finishNow(current, now);
    // Eine vorzeitig beendete Pause führt direkt zurück in den Fokus.
    const nextState =
      current.activeMode === 'focus' ? finished : timerEngine.withMode(finished, 'focus');
    set({ ...nextState });
    const persisted = await saveTimerState(stripUpdatedAt(nextState));
    await notificationService.cancelTimerCompletionNotification();

    if (requestId !== completionRequestId) {
      return;
    }

    set({ ...persisted });
    liveTimerSync.publish(persisted);

    if (current.activeMode !== 'focus') {
      return;
    }

    const session = await recordFocusSession(current, endedAt);
    if (session) {
      announceSavedSession(session);
    } else {
      showToast({ message: 'Unter 30 Sekunden Fokus – nichts gespeichert' });
    }
  },
  reconcileWithClock: async () => {
    const current = get();

    if (!isTimerExpired(current)) {
      return;
    }

    const requestId = ++completionRequestId;
    // Hat ein anderes Gerät diesen Lauf geschrieben, speichert es auch die Session.
    const isRemoteOwned = liveTimerSync.isRemoteOwned();

    const completion = timerEngine.complete(current, {
      autoSwitchToBreaks: useSettingsStore.getState().autoSwitchToBreaks,
    });
    const nextState = completion.nextState;
    set({ ...nextState });
    await notificationService.cancelTimerCompletionNotification();

    const persisted = await saveTimerState(stripUpdatedAt(nextState));

    if (requestId !== completionRequestId) {
      return;
    }

    set({ ...persisted });

    haptics.success();

    if (isRemoteOwned) {
      showToast({
        message:
          completion.completedMode === 'focus'
            ? 'Fokus geschafft – gespeichert wird auf dem anderen Gerät'
            : 'Pause vorbei – bereit für die nächste Runde',
        tone: 'success',
      });
      return;
    }

    liveTimerSync.publish(persisted);

    if (completion.completedMode === 'focus') {
      const session = await recordFocusSession(current, completion.completedAt);
      if (session) {
        announceSavedSession(session, 'Fokus geschafft');
      }
      return;
    }

    showToast({ message: 'Pause vorbei – bereit für die nächste Runde', tone: 'success' });
  },
  applyRemoteState: async (remoteState) => {
    // Eine gerade laufende lokale Abschlussbehandlung soll den Fremdstand nicht überschreiben.
    ++completionRequestId;
    ++durationSaveRequestId;

    const validTask = remoteState.selectedTaskId
      ? await getTaskById(remoteState.selectedTaskId)
      : null;
    const validTag = await getTagById(remoteState.selectedTagId);
    const sanitizedRemote: SharedTimerState = {
      ...remoteState,
      selectedTaskId: validTask ? validTask.id : null,
      selectedTagId: validTag ? validTag.id : GENERAL_TAG_ID,
    };

    const nextState: TimerStateRecord = { ...get(), ...sanitizedRemote };
    set({ ...nextState });
    const persisted = await saveTimerState(stripUpdatedAt(nextState));
    set({ ...persisted });

    if (persisted.status === 'running') {
      await syncTimerCompletionNotification(
        persisted.activeMode,
        timerEngine.getRemainingSeconds(persisted),
      );
    } else {
      await notificationService.cancelTimerCompletionNotification();
    }
  },
  handleDeletedTask: async (taskId) => {
    const current = get();
    if (current.selectedTaskId !== taskId) {
      return;
    }

    const persisted = await saveTimerState(
      stripUpdatedAt({
        ...current,
        selectedTaskId: null,
        selectedTagId: GENERAL_TAG_ID,
      }),
    );
    set({ ...persisted });
  },
  handleDeletedTag: async (tagId) => {
    const current = get();
    if (current.selectedTagId !== tagId) {
      return;
    }

    const persisted = await saveTimerState(
      stripUpdatedAt({
        ...current,
        selectedTaskId: null,
        selectedTagId: GENERAL_TAG_ID,
      }),
    );
    set({ ...persisted });
  },
}));
