import { describe, expect, it, vi } from 'vitest';

import { GENERAL_TAG_ID } from '../../constants/config';
import { StopwatchStateRecord } from '../../types/stopwatch';
import { TimerStateRecord } from '../../types/timer';
import {
  createLiveTimerSync,
  LiveTimerSnapshot,
  LiveTimerSyncMeta,
  SharedLiveState,
  SharedStopwatchState,
  SharedTimerState,
} from './liveTimerSyncEngine';

const makeTimer = (overrides: Partial<TimerStateRecord> = {}): TimerStateRecord => ({
  id: 'default',
  activeMode: 'focus',
  status: 'idle',
  sessionStartedAt: null,
  startedAt: null,
  expectedEndAt: null,
  pausedRemainingSeconds: null,
  extraSeconds: 0,
  selectedTaskId: null,
  selectedTagId: GENERAL_TAG_ID,
  completedFocusCountInCycle: 0,
  focusMinutes: 25,
  shortBreakMinutes: 5,
  longBreakMinutes: 15,
  updatedAt: '2026-12-17T01:00:00+01:00',
  ...overrides,
});

const makeStopwatch = (overrides: Partial<StopwatchStateRecord> = {}): StopwatchStateRecord => ({
  id: 'default',
  status: 'idle',
  phase: 'active',
  sessionStartedAt: null,
  phaseStartedAt: null,
  activeElapsedSeconds: 0,
  breakElapsedSeconds: 0,
  selectedTaskId: null,
  selectedTagId: GENERAL_TAG_ID,
  ...overrides,
});

/** In-Memory-Server, der das Verhalten von GET/PUT /timer/live nachbildet. */
const createFakeServer = (initial?: Partial<LiveTimerSnapshot>) => {
  let snapshot: LiveTimerSnapshot = {
    revision: 0,
    deviceId: null,
    updatedAt: null,
    state: null,
    ...initial,
  };

  const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    if (method === 'GET') {
      return new Response(JSON.stringify(snapshot), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const body = JSON.parse(String(init?.body)) as {
      baseRevision: number;
      deviceId: string;
      state: SharedLiveState;
    };

    if (body.baseRevision !== snapshot.revision) {
      return new Response(JSON.stringify(snapshot), {
        status: 409,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    snapshot = {
      revision: snapshot.revision + 1,
      deviceId: body.deviceId,
      updatedAt: '2026-12-17T02:00:00Z',
      state: body.state,
    };
    return new Response(JSON.stringify(snapshot), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as unknown as typeof fetch;

  return {
    fetchImpl,
    getSnapshot: () => snapshot,
  };
};

const createDevice = async (
  deviceId: string,
  fetchImpl: typeof fetch,
  initial?: { timer?: TimerStateRecord; stopwatch?: StopwatchStateRecord },
) => {
  let timer = initial?.timer ?? makeTimer();
  let stopwatch = initial?.stopwatch ?? makeStopwatch();
  let meta: LiveTimerSyncMeta = { revision: 0, writerDeviceId: null };

  const applyRemoteTimerState = vi.fn(async (remote: SharedTimerState) => {
    timer = { ...timer, ...remote };
  });
  const applyRemoteStopwatchState = vi.fn(async (remote: SharedStopwatchState) => {
    stopwatch = { ...stopwatch, ...remote };
  });

  const sync = createLiveTimerSync({
    isEnabled: () => true,
    getBackendUrl: () => 'http://localhost:8100',
    getUserId: async () => 'user-1',
    getOrCreateDeviceId: async () => deviceId,
    getMeta: async () => meta,
    saveMeta: async (next) => {
      meta = next;
    },
    fetchImpl,
  });

  sync.bind({
    getLocalTimerState: () => timer,
    applyRemoteTimerState,
    getLocalStopwatchState: () => stopwatch,
    applyRemoteStopwatchState,
  });

  await sync.hydrate();

  return {
    sync,
    getTimer: () => timer,
    setTimer: (next: TimerStateRecord) => {
      timer = next;
    },
    getStopwatch: () => stopwatch,
    setStopwatch: (next: StopwatchStateRecord) => {
      stopwatch = next;
    },
    getMeta: () => meta,
    applyRemoteTimerState,
    applyRemoteStopwatchState,
  };
};

describe('liveTimerSync (Timer & Stoppuhr)', () => {
  it('synchronisiert Stoppuhr-Start, Pause und Stopp zwischen zwei Geräten', async () => {
    const server = createFakeServer();
    const deviceA = await createDevice('dev-a', server.fetchImpl);
    const deviceB = await createDevice('dev-b', server.fetchImpl);

    // Gerät A startet die Stoppuhr.
    const started = makeStopwatch({
      status: 'running',
      phase: 'active',
      sessionStartedAt: '2026-12-17T02:00:00+01:00',
      phaseStartedAt: '2026-12-17T02:00:00+01:00',
    });
    deviceA.setStopwatch(started);
    deviceA.sync.publishStopwatch(started);
    await deviceA.sync.pull();

    // Gerät B holt den Stand ab: nur Stoppuhr ändert sich, Timer bleibt unberührt.
    await deviceB.sync.pull();
    expect(deviceB.getStopwatch().status).toBe('running');
    expect(deviceB.getStopwatch().phase).toBe('active');
    expect(deviceB.applyRemoteStopwatchState).toHaveBeenCalledTimes(1);
    expect(deviceB.applyRemoteTimerState).not.toHaveBeenCalled();

    // Gerät B wechselt in die Pause.
    const paused = makeStopwatch({
      status: 'running',
      phase: 'break',
      sessionStartedAt: '2026-12-17T02:00:00+01:00',
      phaseStartedAt: '2026-12-17T02:05:00+01:00',
      activeElapsedSeconds: 300,
    });
    deviceB.setStopwatch(paused);
    deviceB.sync.publishStopwatch(paused);
    await deviceB.sync.pull();

    await deviceA.sync.pull();
    expect(deviceA.getStopwatch().phase).toBe('break');
    expect(deviceA.getStopwatch().activeElapsedSeconds).toBe(300);

    // Gerät A beendet die Stoppuhr.
    const stopped = makeStopwatch();
    deviceA.setStopwatch(stopped);
    deviceA.sync.publishStopwatch(stopped);
    await deviceA.sync.pull();

    await deviceB.sync.pull();
    expect(deviceB.getStopwatch().status).toBe('idle');
    expect(deviceB.getStopwatch().activeElapsedSeconds).toBe(0);
  });

  it('behält die Timer-Zuständigkeit, wenn das andere Gerät nur die Stoppuhr bedient', async () => {
    const server = createFakeServer();
    const deviceA = await createDevice('dev-a', server.fetchImpl);
    const deviceB = await createDevice('dev-b', server.fetchImpl);

    const runningTimer = makeTimer({
      status: 'running',
      sessionStartedAt: '2026-12-17T02:00:00+01:00',
      startedAt: '2026-12-17T02:00:00+01:00',
      expectedEndAt: '2026-12-17T02:25:00+01:00',
    });
    deviceA.setTimer(runningTimer);
    deviceA.sync.publish(runningTimer);
    await deviceA.sync.pull();

    await deviceB.sync.pull();
    expect(deviceA.sync.isRemoteOwned()).toBe(false);
    expect(deviceB.sync.isRemoteOwned()).toBe(true);

    // Gerät B startet nun die Stoppuhr.
    const runningStopwatch = makeStopwatch({
      status: 'running',
      phase: 'active',
      sessionStartedAt: '2026-12-17T02:01:00+01:00',
      phaseStartedAt: '2026-12-17T02:01:00+01:00',
    });
    deviceB.setStopwatch(runningStopwatch);
    deviceB.sync.publishStopwatch(runningStopwatch);
    await deviceB.sync.pull();

    // Gerät A übernimmt die Stoppuhr, bleibt aber für den laufenden Timer zuständig.
    await deviceA.sync.pull();
    expect(deviceA.getStopwatch().status).toBe('running');
    expect(deviceA.applyRemoteTimerState).not.toHaveBeenCalled();
    expect(deviceA.sync.isRemoteOwned()).toBe(false);
    expect(deviceB.sync.isRemoteOwned()).toBe(true);
  });

  it('führt gleichzeitige Änderungen an Timer (Gerät A) und Stoppuhr (Gerät B) bei 409 zusammen', async () => {
    const server = createFakeServer();
    const deviceA = await createDevice('dev-a', server.fetchImpl);
    const deviceB = await createDevice('dev-b', server.fetchImpl);

    // Beide Geräte sind auf Revision 1 im Gleichstand.
    deviceA.sync.publish(deviceA.getTimer());
    await deviceA.sync.pull();
    await deviceB.sync.pull();

    // Gerät A startet Timer (Rev 1 -> 2), bevor Gerät B wieder gepollt hat.
    const runningTimer = makeTimer({
      status: 'running',
      startedAt: '2026-12-17T02:00:00+01:00',
      expectedEndAt: '2026-12-17T02:25:00+01:00',
    });
    deviceA.setTimer(runningTimer);
    deviceA.sync.publish(runningTimer);
    await deviceA.sync.pull();

    // Gerät B startet Stoppuhr auf Basis von Revision 1 -> 409, übernimmt Timer und sendet Stoppuhr neu (Rev 2 -> 3).
    const runningStopwatch = makeStopwatch({
      status: 'running',
      phase: 'active',
      sessionStartedAt: '2026-12-17T02:00:30+01:00',
      phaseStartedAt: '2026-12-17T02:00:30+01:00',
    });
    deviceB.setStopwatch(runningStopwatch);
    deviceB.sync.publishStopwatch(runningStopwatch);
    await deviceB.sync.pull();

    expect(server.getSnapshot().revision).toBe(3);
    expect(deviceB.getTimer().status).toBe('running');
    expect(deviceB.getStopwatch().status).toBe('running');
    expect(deviceB.sync.isRemoteOwned()).toBe(true);

    await deviceA.sync.pull();
    expect(deviceA.getTimer().status).toBe('running');
    expect(deviceA.getStopwatch().status).toBe('running');
    expect(deviceA.sync.isRemoteOwned()).toBe(false);
  });

  it('lässt bei Konflikt im selben Bereich (Stoppuhr vs. Stoppuhr) den Server gewinnen', async () => {
    const server = createFakeServer();
    const deviceA = await createDevice('dev-a', server.fetchImpl);
    const deviceB = await createDevice('dev-b', server.fetchImpl);

    deviceA.sync.publishStopwatch(deviceA.getStopwatch());
    await deviceA.sync.pull();
    await deviceB.sync.pull();

    // Gerät A startet Stoppuhr zuerst (Rev 1 -> 2).
    const swA = makeStopwatch({
      status: 'running',
      phase: 'active',
      sessionStartedAt: '2026-12-17T02:00:00+01:00',
      phaseStartedAt: '2026-12-17T02:00:00+01:00',
      selectedTagId: 'tag-a',
    });
    deviceA.setStopwatch(swA);
    deviceA.sync.publishStopwatch(swA);
    await deviceA.sync.pull();

    // Gerät B startet Stoppuhr zeitgleich auf Rev 1 -> 409, Stand von Gerät A gewinnt.
    const swB = makeStopwatch({
      status: 'running',
      phase: 'active',
      sessionStartedAt: '2026-12-17T02:00:01+01:00',
      phaseStartedAt: '2026-12-17T02:00:01+01:00',
      selectedTagId: 'tag-b',
    });
    deviceB.setStopwatch(swB);
    deviceB.sync.publishStopwatch(swB);
    await deviceB.sync.pull();

    expect(server.getSnapshot().revision).toBe(2);
    expect(deviceB.getStopwatch().selectedTagId).toBe('tag-a');
  });

  it('führt beim Einschalten (enable) lokalen laufenden Timer/Stoppuhr und Server-Stand zusammen', async () => {
    const server = createFakeServer({
      revision: 4,
      deviceId: 'dev-a',
      updatedAt: '2026-12-17T02:00:00Z',
      state: {
        ...makeTimer({
          status: 'running',
          startedAt: '2026-12-17T02:00:00+01:00',
          expectedEndAt: '2026-12-17T02:25:00+01:00',
        }),
        stopwatch: {
          status: 'idle',
          phase: 'active',
          sessionStartedAt: null,
          phaseStartedAt: null,
          activeElapsedSeconds: 0,
          breakElapsedSeconds: 0,
          selectedTaskId: null,
          selectedTagId: GENERAL_TAG_ID,
        },
        timerWriterDeviceId: 'dev-a',
      },
    });

    // Auf Gerät B läuft bereits lokal eine Stoppuhr, während auf dem Server ein Timer läuft.
    const deviceB = await createDevice('dev-b', server.fetchImpl, {
      timer: makeTimer(),
      stopwatch: makeStopwatch({
        status: 'running',
        phase: 'active',
        sessionStartedAt: '2026-12-17T01:55:00+01:00',
        phaseStartedAt: '2026-12-17T01:55:00+01:00',
      }),
    });

    await deviceB.sync.enable();

    expect(deviceB.getTimer().status).toBe('running');
    expect(deviceB.getStopwatch().status).toBe('running');
    expect(deviceB.sync.isRemoteOwned()).toBe(true);
    expect(server.getSnapshot().revision).toBe(5);
    expect(server.getSnapshot().state?.stopwatch?.status).toBe('running');
    expect(server.getSnapshot().state?.timerWriterDeviceId).toBe('dev-a');
  });

  it('bleibt abwärtskompatibel zu älteren Server-Snapshots ohne stopwatch-Feld', async () => {
    const server = createFakeServer({
      revision: 2,
      deviceId: 'dev-old',
      updatedAt: '2026-12-17T01:30:00Z',
      state: {
        activeMode: 'focus',
        status: 'running',
        sessionStartedAt: '2026-12-17T01:20:00+01:00',
        startedAt: '2026-12-17T01:20:00+01:00',
        expectedEndAt: '2026-12-17T01:45:00+01:00',
        pausedRemainingSeconds: null,
        extraSeconds: 0,
        selectedTaskId: null,
        selectedTagId: GENERAL_TAG_ID,
        completedFocusCountInCycle: 0,
        focusMinutes: 25,
        shortBreakMinutes: 5,
        longBreakMinutes: 15,
      },
    });

    const deviceB = await createDevice('dev-b', server.fetchImpl);
    await deviceB.sync.pull();

    expect(deviceB.getTimer().status).toBe('running');
    expect(deviceB.applyRemoteStopwatchState).not.toHaveBeenCalled();
    expect(deviceB.sync.isRemoteOwned()).toBe(true);
  });
});
