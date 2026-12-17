import { create } from 'zustand';

import { FREE_SESSION_TITLE, GENERAL_TAG_ID } from '../constants/config';
import { getStopwatchState, saveStopwatchState } from '../db/repositories/stopwatchRepository';
import { createSession } from '../db/repositories/sessionsRepository';
import { getTagById } from '../db/repositories/tagsRepository';
import { getTaskById } from '../db/repositories/tasksRepository';
import { announceSavedSession } from '../services/feedback/sessionFeedback';
import { toSessionPushPayload } from '../services/sync/payloads';
import { syncManager } from '../services/sync/syncManager';
import { liveTimerSync, SharedStopwatchState } from '../services/timer/liveTimerSync';
import { StopwatchStateRecord } from '../types/stopwatch';
import { formatDateKey, toLocalIsoString } from '../utils/date';
import { useSessionsStore } from './sessionsStore';
import { useSyncStore } from './syncStore';
import { showToast } from './uiStore';

/** Kürzere Messungen gelten als versehentlich gestartet und werden nicht gespeichert. */
const MIN_RECORDED_SECONDS = 30;

interface StopwatchStoreState extends StopwatchStateRecord {
  isHydrated: boolean;
  hydrate: () => Promise<void>;
  start: () => Promise<void>;
  switchPhase: () => Promise<void>;
  stop: () => Promise<void>;
  selectTask: (taskId: string | null) => Promise<void>;
  setFreeSessionTag: (tagId: string) => Promise<void>;
  /** Übernimmt einen Stoppuhr-Zustand, den ein anderes Gerät per Live-Sync geschrieben hat. */
  applyRemoteState: (state: SharedStopwatchState) => Promise<void>;
  handleDeletedTask: (taskId: string) => Promise<void>;
  handleDeletedTag: (tagId: string) => Promise<void>;
}

const elapsedInCurrentPhase = (state: StopwatchStateRecord, now: Date): number => {
  if (state.status !== 'running' || !state.phaseStartedAt) {
    return 0;
  }

  return Math.max(0, Math.floor((now.getTime() - new Date(state.phaseStartedAt).getTime()) / 1000));
};

const resetStopwatch = (state: StopwatchStateRecord): StopwatchStateRecord => ({
  ...state,
  status: 'idle',
  phase: 'active',
  sessionStartedAt: null,
  phaseStartedAt: null,
  activeElapsedSeconds: 0,
  breakElapsedSeconds: 0,
});

const swallowSyncError = async (work: Promise<void>): Promise<void> => {
  try {
    await work;
  } catch {
    // Sync failures are captured by the queue.
  }
};

export const useStopwatchStore = create<StopwatchStoreState>((set, get) => ({
  id: 'default',
  status: 'idle',
  phase: 'active',
  sessionStartedAt: null,
  phaseStartedAt: null,
  activeElapsedSeconds: 0,
  breakElapsedSeconds: 0,
  selectedTaskId: null,
  selectedTagId: GENERAL_TAG_ID,
  isHydrated: false,
  hydrate: async () => {
    let state = await getStopwatchState();

    if (state.selectedTaskId) {
      const selectedTask = await getTaskById(state.selectedTaskId);
      const taskTag = selectedTask ? await getTagById(selectedTask.tagId) : null;
      if (!selectedTask || selectedTask.isCompleted || !taskTag || taskTag.isCompleted) {
        state = { ...state, selectedTaskId: null, selectedTagId: GENERAL_TAG_ID };
      }
    }

    const selectedTag = await getTagById(state.selectedTagId);
    if (!selectedTag || selectedTag.isCompleted) {
      state = { ...state, selectedTaskId: null, selectedTagId: GENERAL_TAG_ID };
    }

    await saveStopwatchState(state);
    set({ ...state, isHydrated: true });
  },
  start: async () => {
    const current = get();
    if (current.status !== 'idle') {
      return;
    }

    const now = toLocalIsoString();
    const nextState: StopwatchStateRecord = {
      ...current,
      status: 'running',
      phase: 'active',
      sessionStartedAt: now,
      phaseStartedAt: now,
      activeElapsedSeconds: 0,
      breakElapsedSeconds: 0,
    };

    await saveStopwatchState(nextState);
    set({ ...nextState });
    liveTimerSync.publishStopwatch(nextState);
  },
  switchPhase: async () => {
    const current = get();
    if (current.status !== 'running') {
      return;
    }

    const now = new Date();
    const elapsed = elapsedInCurrentPhase(current, now);
    const nextState: StopwatchStateRecord = {
      ...current,
      phase: current.phase === 'active' ? 'break' : 'active',
      phaseStartedAt: toLocalIsoString(now),
      activeElapsedSeconds:
        current.phase === 'active'
          ? current.activeElapsedSeconds + elapsed
          : current.activeElapsedSeconds,
      breakElapsedSeconds:
        current.phase === 'break'
          ? current.breakElapsedSeconds + elapsed
          : current.breakElapsedSeconds,
    };

    await saveStopwatchState(nextState);
    set({ ...nextState });
    liveTimerSync.publishStopwatch(nextState);
  },
  stop: async () => {
    const current = get();
    if (current.status !== 'running') {
      return;
    }

    const now = new Date();
    const currentPhaseSeconds = elapsedInCurrentPhase(current, now);
    const activeElapsedSeconds =
      current.activeElapsedSeconds +
      (current.phase === 'active' ? currentPhaseSeconds : 0);
    const startTime = current.sessionStartedAt ?? toLocalIsoString(now);

    const nextState = resetStopwatch(current);
    await saveStopwatchState(nextState);
    set({ ...nextState });
    liveTimerSync.publishStopwatch(nextState);

    if (activeElapsedSeconds >= MIN_RECORDED_SECONDS) {
      const task = current.selectedTaskId ? await getTaskById(current.selectedTaskId) : null;
      const tag = await getTagById(task?.tagId ?? current.selectedTagId);
      const session = await createSession({
        title: task?.title ?? FREE_SESSION_TITLE,
        date: formatDateKey(startTime),
        startTime,
        endTime: toLocalIsoString(now),
        durationMinutes: Math.max(1, Math.round(activeElapsedSeconds / 60)),
        taskId: task?.id ?? null,
        tagId: tag?.id ?? GENERAL_TAG_ID,
      });

      await useSessionsStore.getState().loadSessions();
      announceSavedSession(session);
      await swallowSyncError(syncManager.pushSession(toSessionPushPayload(session)));
      await useSyncStore.getState().loadQueue();
    } else {
      showToast({ message: 'Unter 30 Sekunden Fokus – nichts gespeichert' });
    }
  },
  selectTask: async (taskId) => {
    const current = get();
    if (!taskId) {
      const nextState = { ...current, selectedTaskId: null };
      await saveStopwatchState(nextState);
      set({ ...nextState });
      liveTimerSync.publishStopwatch(nextState);
      return;
    }

    const task = await getTaskById(taskId);
    if (!task) {
      throw new Error('Die Aufgabe wurde nicht gefunden.');
    }

    const nextState = {
      ...current,
      selectedTaskId: task.id,
      selectedTagId: task.tagId,
    };
    await saveStopwatchState(nextState);
    set({ ...nextState });
    liveTimerSync.publishStopwatch(nextState);
  },
  setFreeSessionTag: async (tagId) => {
    if (!(await getTagById(tagId))) {
      throw new Error('Der Tag wurde nicht gefunden.');
    }

    const nextState = {
      ...get(),
      selectedTaskId: null,
      selectedTagId: tagId,
    };
    await saveStopwatchState(nextState);
    set({ ...nextState });
    liveTimerSync.publishStopwatch(nextState);
  },
  applyRemoteState: async (remoteState) => {
    const nextState: StopwatchStateRecord = {
      ...get(),
      ...remoteState,
      id: 'default',
    };
    set({ ...nextState });
    await saveStopwatchState(nextState);
  },
  handleDeletedTask: async (taskId) => {
    const current = get();
    if (current.selectedTaskId !== taskId) {
      return;
    }

    const nextState = {
      ...current,
      selectedTaskId: null,
      selectedTagId: GENERAL_TAG_ID,
    };
    await saveStopwatchState(nextState);
    set({ ...nextState });
  },
  handleDeletedTag: async (tagId) => {
    const current = get();
    if (current.selectedTagId !== tagId) {
      return;
    }

    const nextState = {
      ...current,
      selectedTaskId: null,
      selectedTagId: GENERAL_TAG_ID,
    };
    await saveStopwatchState(nextState);
    set({ ...nextState });
  },
}));