import {
  getLiveTimerSyncMeta,
  getOrCreateDeviceId,
  getUserIdSetting,
  LiveTimerSyncMeta,
  saveLiveTimerSyncMeta,
} from '../../db/repositories/settingsRepository';
import { useSettingsStore } from '../../store/settingsStore';
import { TimerStateRecord } from '../../types/timer';

/**
 * Live-Sync des Timers (Testfeature, pro Gerät abschaltbar).
 *
 * Der Server hält je userId genau einen Timer-Zustand mit fortlaufender Revision.
 * Ein Gerät schreibt immer mit der zuletzt gesehenen Revision; ist ein anderes
 * Gerät zuvorgekommen, antwortet der Server mit 409 und dem aktuellen Stand, der
 * dann lokal übernommen wird. Andere Geräte holen Änderungen per Polling ab.
 *
 * Damit eine Fokus-Session nicht doppelt gespeichert wird, speichert nur das
 * Gerät, das den laufenden Zustand zuletzt geschrieben hat ("Writer"), die Session.
 */

export const LIVE_TIMER_POLL_INTERVAL_MS = 3000;
const REQUEST_TIMEOUT_MS = 10000;

export type SharedTimerState = Omit<TimerStateRecord, 'id' | 'updatedAt'>;

interface LiveTimerSnapshot {
  revision: number;
  deviceId: string | null;
  updatedAt: string | null;
  state: SharedTimerState | null;
}

interface LiveTimerBindings {
  getLocalState: () => TimerStateRecord;
  applyRemoteState: (state: SharedTimerState) => Promise<void>;
}

let deviceId: string | null = null;
let meta: LiveTimerSyncMeta = { revision: 0, writerDeviceId: null };
let pendingState: SharedTimerState | null = null;
let queue: Promise<unknown> = Promise.resolve();
let bindings: LiveTimerBindings | null = null;

const toSharedState = (state: TimerStateRecord): SharedTimerState => ({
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

const isEnabled = (): boolean => {
  const settings = useSettingsStore.getState();
  return settings.liveTimerSyncEnabled && Boolean(settings.userId);
};

/** Arbeitet alle Anfragen nacheinander ab, damit Revisionen nicht durcheinandergeraten. */
const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
  const next = queue.then(work, work);
  queue = next.catch(() => undefined);
  return next;
};

const setMeta = async (next: LiveTimerSyncMeta): Promise<void> => {
  meta = next;
  await saveLiveTimerSyncMeta(next);
};

const request = async (
  method: 'GET' | 'PUT',
  body?: unknown,
): Promise<{ status: number; snapshot: LiveTimerSnapshot }> => {
  const backendUrl = useSettingsStore.getState().backendUrl;
  const userId = await getUserIdSetting();
  if (!userId) {
    throw new Error('Keine userId eingerichtet.');
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(`${backendUrl}/timer/live`, {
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
  await setMeta({ revision: snapshot.revision, writerDeviceId: snapshot.deviceId });
  if (snapshot.state && bindings) {
    await bindings.applyRemoteState(snapshot.state);
  }
};

/** Schreibt den jeweils neuesten lokalen Stand. Bei Netzfehlern bleibt er für den nächsten Versuch liegen. */
const flush = async (): Promise<void> => {
  while (pendingState) {
    const state = pendingState;
    pendingState = null;

    let result: Awaited<ReturnType<typeof request>>;
    try {
      result = await request('PUT', {
        baseRevision: meta.revision,
        deviceId: await getDeviceId(),
        state,
      });
    } catch (error) {
      pendingState = pendingState ?? state;
      throw error;
    }

    if (result.status === 409) {
      // Ein anderes Gerät war schneller: dessen Stand gilt, unsere Änderung verfällt.
      pendingState = null;
      await applySnapshot(result.snapshot);
      return;
    }

    await setMeta({ revision: result.snapshot.revision, writerDeviceId: result.snapshot.deviceId });
  }
};

const getDeviceId = async (): Promise<string> => {
  deviceId ??= await getOrCreateDeviceId();
  return deviceId;
};

export const liveTimerSync = {
  bind: (next: LiveTimerBindings): void => {
    bindings = next;
  },
  /** Lädt Geräte-ID und zuletzt gesehene Revision; vor dem ersten Abgleich der Uhr aufrufen. */
  hydrate: async (): Promise<void> => {
    await getDeviceId();
    meta = await getLiveTimerSyncMeta();
  },
  isEnabled,
  /**
   * true, wenn ein anderes Gerät den aktuellen Timer-Zustand geschrieben hat. Dann
   * speichert dieses Gerät beim Ablauf keine Session, das tut das andere.
   */
  isRemoteOwned: (): boolean =>
    isEnabled() && meta.writerDeviceId !== null && meta.writerDeviceId !== deviceId,
  /** Meldet eine lokale Änderung. Ohne aktivierten Live-Sync passiert nichts. */
  publish: (state: TimerStateRecord): void => {
    if (!isEnabled()) {
      return;
    }

    pendingState = toSharedState(state);
    // Lokale Aktion: Dieses Gerät ist ab sofort zuständig, auch wenn es gerade offline ist.
    if (deviceId) {
      meta = { ...meta, writerDeviceId: deviceId };
      void saveLiveTimerSyncMeta(meta);
    }
    void enqueue(flush).catch(() => {
      // Offline: der Stand bleibt in pendingState und geht beim nächsten Abgleich raus.
    });
  },
  /** Holt den Server-Stand und übernimmt ihn, wenn er von einem anderen Gerät stammt. */
  pull: (): Promise<void> =>
    enqueue(async () => {
      if (!isEnabled()) {
        return;
      }

      if (pendingState) {
        await flush();
      }

      const { snapshot } = await request('GET');

      if (snapshot.revision < meta.revision) {
        // Server-Stand wurde zurückgesetzt: lokalen Stand neu veröffentlichen.
        await setMeta({ revision: snapshot.revision, writerDeviceId: meta.writerDeviceId });
        if (bindings) {
          pendingState = toSharedState(bindings.getLocalState());
          await flush();
        }
        return;
      }

      if (snapshot.revision === meta.revision) {
        return;
      }

      if (snapshot.deviceId === (await getDeviceId())) {
        await setMeta({ revision: snapshot.revision, writerDeviceId: snapshot.deviceId });
        return;
      }

      await applySnapshot(snapshot);
    }),
  /**
   * Beim Einschalten: Läuft hier gerade ein Timer, gewinnt dieser. Sonst wird der
   * Stand der anderen Geräte übernommen (falls es einen gibt).
   */
  enable: (): Promise<void> =>
    enqueue(async () => {
      if (!isEnabled() || !bindings) {
        return;
      }

      pendingState = null;
      const { snapshot } = await request('GET');
      const local = bindings.getLocalState();

      if (local.status !== 'idle' || !snapshot.state) {
        meta = { revision: snapshot.revision, writerDeviceId: await getDeviceId() };
        pendingState = toSharedState(local);
        await flush();
        return;
      }

      await applySnapshot(snapshot);
    }),
};
