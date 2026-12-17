import { StopwatchStateRecord } from '../../types/stopwatch';
import { TimerStateRecord } from '../../types/timer';

/**
 * Kernlogik für den Live-Sync von Timer und Stoppuhr (frei von RN-/SQLite-Abhängigkeiten).
 *
 * Der Server hält je userId genau einen Live-Zustand mit fortlaufender Revision
 * (`GET/PUT /timer/live`). Ein Gerät schreibt immer mit der zuletzt gesehenen
 * Revision; ist ein anderes Gerät zuvorgekommen, antwortet der Server mit 409
 * und dem aktuellen Stand. Hat auf dem Server nur der jeweils andere Bereich
 * (Timer vs. Stoppuhr) gewechselt, wird der andere Bereich übernommen und die
 * eigene Änderung einmal sauber auf der neuen Revision erneut gesendet.
 *
 * Damit eine abgelaufene Fokus-Session des Timers nicht doppelt gespeichert
 * wird, merkt sich der Zustand über `timerWriterDeviceId`, welches Gerät den
 * Timer zuletzt geändert hat; nur dieses Gerät speichert beim Ablauf.
 */

export const LIVE_TIMER_POLL_INTERVAL_MS = 3000;
const REQUEST_TIMEOUT_MS = 10000;
const MAX_CROSS_DOMAIN_CONFLICT_RETRIES = 2;

export interface LiveTimerSyncMeta {
  /** Zuletzt gesehene Revision des Server-Zustands. */
  revision: number;
  /** Gerät, das den aktuellen Timer-Zustand zuletzt geschrieben hat. */
  writerDeviceId: string | null;
}

export type SharedTimerState = Omit<TimerStateRecord, 'id' | 'updatedAt'>;
export type SharedStopwatchState = Omit<StopwatchStateRecord, 'id'>;

export interface SharedLiveState extends SharedTimerState {
  stopwatch?: SharedStopwatchState;
  timerWriterDeviceId?: string | null;
}

export interface LiveTimerSnapshot {
  revision: number;
  deviceId: string | null;
  updatedAt: string | null;
  state: SharedLiveState | null;
}

export interface LiveTimerBindings {
  getLocalTimerState: () => TimerStateRecord;
  applyRemoteTimerState: (state: SharedTimerState) => Promise<void>;
  getLocalStopwatchState: () => StopwatchStateRecord;
  applyRemoteStopwatchState: (state: SharedStopwatchState) => Promise<void>;
}

export interface LiveTimerSyncDeps {
  isEnabled: () => boolean;
  getBackendUrl: () => string;
  getUserId: () => Promise<string | null>;
  getOrCreateDeviceId: () => Promise<string>;
  getMeta: () => Promise<LiveTimerSyncMeta>;
  saveMeta: (meta: LiveTimerSyncMeta) => Promise<void>;
  fetchImpl?: typeof fetch;
}

export const toSharedTimerState = (state: TimerStateRecord): SharedTimerState => ({
  activeMode: state.activeMode,
  status: state.status,
  sessionStartedAt: state.sessionStartedAt,
  startedAt: state.startedAt,
  expectedEndAt: state.expectedEndAt,
  pausedRemainingSeconds: state.pausedRemainingSeconds,
  extraSeconds: state.extraSeconds,
  selectedTaskId: state.selectedTaskId,
  selectedTagId: state.selectedTagId,
  completedFocusCountInCycle: state.completedFocusCountInCycle,
  focusMinutes: state.focusMinutes,
  shortBreakMinutes: state.shortBreakMinutes,
  longBreakMinutes: state.longBreakMinutes,
});

export const toSharedStopwatchState = (state: StopwatchStateRecord): SharedStopwatchState => ({
  status: state.status,
  phase: state.phase,
  sessionStartedAt: state.sessionStartedAt,
  phaseStartedAt: state.phaseStartedAt,
  activeElapsedSeconds: state.activeElapsedSeconds,
  breakElapsedSeconds: state.breakElapsedSeconds,
  selectedTaskId: state.selectedTaskId,
  selectedTagId: state.selectedTagId,
});

const extractTimerState = (state: SharedLiveState): SharedTimerState => ({
  activeMode: state.activeMode,
  status: state.status,
  sessionStartedAt: state.sessionStartedAt,
  startedAt: state.startedAt,
  expectedEndAt: state.expectedEndAt,
  pausedRemainingSeconds: state.pausedRemainingSeconds,
  extraSeconds: state.extraSeconds,
  selectedTaskId: state.selectedTaskId,
  selectedTagId: state.selectedTagId,
  completedFocusCountInCycle: state.completedFocusCountInCycle,
  focusMinutes: state.focusMinutes,
  shortBreakMinutes: state.shortBreakMinutes,
  longBreakMinutes: state.longBreakMinutes,
});

const extractStopwatchState = (state: SharedLiveState): SharedStopwatchState | null => {
  const stopwatch = state.stopwatch;
  if (!stopwatch || typeof stopwatch !== 'object') {
    return null;
  }

  return {
    status: stopwatch.status,
    phase: stopwatch.phase,
    sessionStartedAt: stopwatch.sessionStartedAt ?? null,
    phaseStartedAt: stopwatch.phaseStartedAt ?? null,
    activeElapsedSeconds:
      typeof stopwatch.activeElapsedSeconds === 'number' ? stopwatch.activeElapsedSeconds : 0,
    breakElapsedSeconds:
      typeof stopwatch.breakElapsedSeconds === 'number' ? stopwatch.breakElapsedSeconds : 0,
    selectedTaskId: stopwatch.selectedTaskId ?? null,
    selectedTagId: stopwatch.selectedTagId,
  };
};

const resolveTimerWriterDeviceId = (snapshot: LiveTimerSnapshot): string | null => {
  if (snapshot.state && 'timerWriterDeviceId' in snapshot.state) {
    return typeof snapshot.state.timerWriterDeviceId === 'string'
      ? snapshot.state.timerWriterDeviceId
      : null;
  }
  return snapshot.deviceId;
};

const isSameState = <T>(a: T, b: T): boolean => JSON.stringify(a) === JSON.stringify(b);

export const createLiveTimerSync = (deps: LiveTimerSyncDeps) => {
  let deviceId: string | null = null;
  let meta: LiveTimerSyncMeta = { revision: 0, writerDeviceId: null };
  let pendingTimer: SharedTimerState | null = null;
  let pendingStopwatch: SharedStopwatchState | null = null;
  let lastKnownRemoteTimer: SharedTimerState | null = null;
  let lastKnownRemoteStopwatch: SharedStopwatchState | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  let bindings: LiveTimerBindings | null = null;

  /** Arbeitet alle Anfragen nacheinander ab, damit Revisionen nicht durcheinandergeraten. */
  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };

  const getDeviceId = async (): Promise<string> => {
    deviceId ??= await deps.getOrCreateDeviceId();
    return deviceId;
  };

  const setMeta = async (next: LiveTimerSyncMeta): Promise<void> => {
    meta = next;
    await deps.saveMeta(next);
  };

  const request = async (
    method: 'GET' | 'PUT',
    body?: unknown,
  ): Promise<{ status: number; snapshot: LiveTimerSnapshot }> => {
    const backendUrl = deps.getBackendUrl();
    const userId = await deps.getUserId();
    if (!userId) {
      throw new Error('Keine userId eingerichtet.');
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    const fetchFn = deps.fetchImpl ?? fetch;

    try {
      const response = await fetchFn(`${backendUrl}/timer/live`, {
        method,
        headers: {
          'X-User-Id': userId,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });

      if (!response.ok && response.status !== 409) {
        throw new Error(`Live-Timer: HTTP ${response.status}`);
      }

      return { status: response.status, snapshot: (await response.json()) as LiveTimerSnapshot };
    } finally {
      clearTimeout(timeout);
    }
  };

  const applySnapshot = async (snapshot: LiveTimerSnapshot): Promise<void> => {
    const nextTimerWriter = resolveTimerWriterDeviceId(snapshot);
    await setMeta({ revision: snapshot.revision, writerDeviceId: nextTimerWriter });

    const remoteTimer = snapshot.state ? extractTimerState(snapshot.state) : null;
    const remoteStopwatch = snapshot.state ? extractStopwatchState(snapshot.state) : null;
    lastKnownRemoteTimer = remoteTimer;
    lastKnownRemoteStopwatch = remoteStopwatch;

    if (!bindings) {
      return;
    }

    if (remoteTimer) {
      const localTimer = toSharedTimerState(bindings.getLocalTimerState());
      if (!isSameState(remoteTimer, localTimer)) {
        await bindings.applyRemoteTimerState(remoteTimer);
      }
    }

    if (remoteStopwatch) {
      const localStopwatch = toSharedStopwatchState(bindings.getLocalStopwatchState());
      if (!isSameState(remoteStopwatch, localStopwatch)) {
        await bindings.applyRemoteStopwatchState(remoteStopwatch);
      }
    }
  };

  /** Schreibt den jeweils neuesten lokalen Stand. Bei Netzfehlern bleibt er für den nächsten Versuch liegen. */
  const flush = async (): Promise<void> => {
    let conflictRetries = 0;

    while ((pendingTimer || pendingStopwatch) && bindings) {
      const sentTimer = pendingTimer;
      const sentStopwatch = pendingStopwatch;
      pendingTimer = null;
      pendingStopwatch = null;

      const timerToSend = sentTimer ?? toSharedTimerState(bindings.getLocalTimerState());
      const stopwatchToSend =
        sentStopwatch ?? toSharedStopwatchState(bindings.getLocalStopwatchState());
      const currentDeviceId = await getDeviceId();
      const timerWriterDeviceId = sentTimer ? currentDeviceId : meta.writerDeviceId;

      const payloadState: SharedLiveState = {
        ...timerToSend,
        stopwatch: stopwatchToSend,
        timerWriterDeviceId,
      };

      let result: Awaited<ReturnType<typeof request>>;
      try {
        result = await request('PUT', {
          baseRevision: meta.revision,
          deviceId: currentDeviceId,
          state: payloadState,
        });
      } catch (error) {
        pendingTimer = pendingTimer ?? sentTimer;
        pendingStopwatch = pendingStopwatch ?? sentStopwatch;
        throw error;
      }

      if (result.status === 409) {
        const serverTimer = result.snapshot.state ? extractTimerState(result.snapshot.state) : null;
        const serverStopwatch = result.snapshot.state
          ? extractStopwatchState(result.snapshot.state)
          : null;

        const onlyTimerSent = Boolean(sentTimer) && !sentStopwatch;
        const onlyStopwatchSent = Boolean(sentStopwatch) && !sentTimer;
        const timerUnchangedOnServer =
          serverTimer !== null &&
          lastKnownRemoteTimer !== null &&
          isSameState(serverTimer, lastKnownRemoteTimer);
        const stopwatchUnchangedOnServer =
          serverStopwatch !== null &&
          lastKnownRemoteStopwatch !== null &&
          isSameState(serverStopwatch, lastKnownRemoteStopwatch);

        if (
          onlyTimerSent &&
          timerUnchangedOnServer &&
          conflictRetries < MAX_CROSS_DOMAIN_CONFLICT_RETRIES
        ) {
          // Auf dem Server wurde nur die Stoppuhr geändert: übernehmen und eigenen Timer erneut senden.
          conflictRetries += 1;
          lastKnownRemoteTimer = serverTimer;
          lastKnownRemoteStopwatch = serverStopwatch;
          await setMeta({ revision: result.snapshot.revision, writerDeviceId: currentDeviceId });
          if (serverStopwatch) {
            const localStopwatch = toSharedStopwatchState(bindings.getLocalStopwatchState());
            if (!isSameState(serverStopwatch, localStopwatch)) {
              await bindings.applyRemoteStopwatchState(serverStopwatch);
            }
          }
          pendingTimer = pendingTimer ?? sentTimer;
          continue;
        }

        if (
          onlyStopwatchSent &&
          stopwatchUnchangedOnServer &&
          conflictRetries < MAX_CROSS_DOMAIN_CONFLICT_RETRIES
        ) {
          // Auf dem Server wurde nur der Timer geändert: übernehmen und eigene Stoppuhr erneut senden.
          conflictRetries += 1;
          lastKnownRemoteTimer = serverTimer;
          lastKnownRemoteStopwatch = serverStopwatch;
          await setMeta({
            revision: result.snapshot.revision,
            writerDeviceId: resolveTimerWriterDeviceId(result.snapshot),
          });
          if (serverTimer) {
            const localTimer = toSharedTimerState(bindings.getLocalTimerState());
            if (!isSameState(serverTimer, localTimer)) {
              await bindings.applyRemoteTimerState(serverTimer);
            }
          }
          pendingStopwatch = pendingStopwatch ?? sentStopwatch;
          continue;
        }

        // Ein anderes Gerät war im selben Bereich schneller: dessen Stand gilt.
        pendingTimer = null;
        pendingStopwatch = null;
        await applySnapshot(result.snapshot);
        return;
      }

      lastKnownRemoteTimer = timerToSend;
      lastKnownRemoteStopwatch = stopwatchToSend;
      await setMeta({
        revision: result.snapshot.revision,
        writerDeviceId: resolveTimerWriterDeviceId(result.snapshot),
      });
    }
  };

  return {
    bind: (next: LiveTimerBindings): void => {
      bindings = next;
    },
    /** Lädt Geräte-ID und zuletzt gesehene Revision; vor dem ersten Abgleich der Uhr aufrufen. */
    hydrate: async (): Promise<void> => {
      await getDeviceId();
      meta = await deps.getMeta();
    },
    isEnabled: deps.isEnabled,
    /**
     * true, wenn ein anderes Gerät den aktuellen Timer-Zustand geschrieben hat. Dann
     * speichert dieses Gerät beim Ablauf keine Session, das tut das andere.
     */
    isRemoteOwned: (): boolean =>
      deps.isEnabled() && meta.writerDeviceId !== null && meta.writerDeviceId !== deviceId,
    /** Meldet eine lokale Timer-Änderung. Ohne aktivierten Live-Sync passiert nichts. */
    publish: (state: TimerStateRecord): void => {
      if (!deps.isEnabled()) {
        return;
      }

      pendingTimer = toSharedTimerState(state);
      // Lokale Aktion am Timer: Dieses Gerät ist ab sofort zuständig, auch wenn es gerade offline ist.
      if (deviceId) {
        meta = { ...meta, writerDeviceId: deviceId };
        void deps.saveMeta(meta);
      }
      void enqueue(flush).catch(() => {
        // Offline: der Stand bleibt in pendingTimer und geht beim nächsten Abgleich raus.
      });
    },
    /** Meldet eine lokale Stoppuhr-Änderung. Ohne aktivierten Live-Sync passiert nichts. */
    publishStopwatch: (state: StopwatchStateRecord): void => {
      if (!deps.isEnabled()) {
        return;
      }

      pendingStopwatch = toSharedStopwatchState(state);
      void enqueue(flush).catch(() => {
        // Offline: der Stand bleibt in pendingStopwatch und geht beim nächsten Abgleich raus.
      });
    },
    /** Holt den Server-Stand und übernimmt ihn, wenn er von einem anderen Gerät stammt. */
    pull: (): Promise<void> =>
      enqueue(async () => {
        if (!deps.isEnabled()) {
          return;
        }

        if (pendingTimer || pendingStopwatch) {
          await flush();
        }

        const { snapshot } = await request('GET');

        if (snapshot.revision < meta.revision) {
          // Server-Stand wurde zurückgesetzt: lokalen Stand neu veröffentlichen.
          await setMeta({ revision: snapshot.revision, writerDeviceId: meta.writerDeviceId });
          lastKnownRemoteTimer = snapshot.state ? extractTimerState(snapshot.state) : null;
          lastKnownRemoteStopwatch = snapshot.state ? extractStopwatchState(snapshot.state) : null;
          if (bindings) {
            pendingTimer = toSharedTimerState(bindings.getLocalTimerState());
            pendingStopwatch = toSharedStopwatchState(bindings.getLocalStopwatchState());
            await flush();
          }
          return;
        }

        if (snapshot.revision === meta.revision) {
          if (snapshot.state) {
            lastKnownRemoteTimer ??= extractTimerState(snapshot.state);
            lastKnownRemoteStopwatch ??= extractStopwatchState(snapshot.state);
          }
          return;
        }

        if (snapshot.deviceId === (await getDeviceId())) {
          lastKnownRemoteTimer = snapshot.state ? extractTimerState(snapshot.state) : null;
          lastKnownRemoteStopwatch = snapshot.state ? extractStopwatchState(snapshot.state) : null;
          await setMeta({
            revision: snapshot.revision,
            writerDeviceId: resolveTimerWriterDeviceId(snapshot),
          });
          return;
        }

        await applySnapshot(snapshot);
      }),
    /**
     * Beim Einschalten: Läuft hier gerade ein Timer oder eine Stoppuhr, gewinnt der
     * jeweils laufende Stand. Sonst wird der Stand der anderen Geräte übernommen.
     */
    enable: (): Promise<void> =>
      enqueue(async () => {
        if (!deps.isEnabled() || !bindings) {
          return;
        }

        pendingTimer = null;
        pendingStopwatch = null;
        const { snapshot } = await request('GET');
        const localTimer = toSharedTimerState(bindings.getLocalTimerState());
        const localStopwatch = toSharedStopwatchState(bindings.getLocalStopwatchState());
        const remoteTimer = snapshot.state ? extractTimerState(snapshot.state) : null;
        const remoteStopwatch = snapshot.state ? extractStopwatchState(snapshot.state) : null;

        const keepLocalTimer = localTimer.status !== 'idle' || !remoteTimer;
        const keepLocalStopwatch = localStopwatch.status !== 'idle' || !remoteStopwatch;

        const currentDeviceId = await getDeviceId();
        const nextTimerWriter = keepLocalTimer
          ? currentDeviceId
          : resolveTimerWriterDeviceId(snapshot);

        await setMeta({ revision: snapshot.revision, writerDeviceId: nextTimerWriter });
        lastKnownRemoteTimer = remoteTimer;
        lastKnownRemoteStopwatch = remoteStopwatch;

        if (!keepLocalTimer && remoteTimer && !isSameState(remoteTimer, localTimer)) {
          await bindings.applyRemoteTimerState(remoteTimer);
        }

        if (!keepLocalStopwatch && remoteStopwatch && !isSameState(remoteStopwatch, localStopwatch)) {
          await bindings.applyRemoteStopwatchState(remoteStopwatch);
        }

        if (keepLocalTimer || keepLocalStopwatch) {
          if (keepLocalTimer) {
            pendingTimer = localTimer;
          }
          if (keepLocalStopwatch) {
            pendingStopwatch = localStopwatch;
          }
          await flush();
        }
      }),
  };
};
