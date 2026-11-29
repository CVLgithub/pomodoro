import { describe, expect, it } from 'vitest';

import { toLocalIsoString } from './date';
import {
  createLocalDate,
  resolveDraftRange,
  toSessionEditDraft,
  validateManualSession,
  validateSessionEdit,
} from './sessionInput';

const now = new Date(2026, 10, 12, 15, 0, 0);
const draft = { title: 'Lesen', date: '2026-11-12', startTime: '09:00', endTime: '09:25' };

describe('createLocalDate', () => {
  it('baut ein lokales Datum', () => {
    expect(createLocalDate('2026-11-12', '09:05')).toEqual(new Date(2026, 10, 12, 9, 5));
  });

  it('lehnt falsche Formate und nicht existierende Zeitpunkte ab', () => {
    expect(createLocalDate('12.11.2026', '09:05')).toBeNull();
    expect(createLocalDate('2026-02-31', '09:05')).toBeNull();
    expect(createLocalDate('2026-11-12', '24:00')).toBeNull();
    expect(createLocalDate('2026-11-12', '9:5')).toBeNull();
  });
});

describe('validateManualSession', () => {
  it('akzeptiert einen vergangenen Zeitraum', () => {
    expect(validateManualSession(draft, now)).toEqual({
      start: new Date(2026, 10, 12, 9, 0),
      end: new Date(2026, 10, 12, 9, 25),
    });
  });

  it('meldet fehlenden Namen, vertauschte Zeiten und Zeiträume in der Zukunft', () => {
    expect(validateManualSession({ ...draft, title: '  ' }, now)).toHaveProperty('error');
    expect(validateManualSession({ ...draft, endTime: '08:00' }, now)).toHaveProperty('error');
    expect(validateManualSession({ ...draft, endTime: '16:00' }, now)).toHaveProperty('error');
  });
});

describe('validateSessionEdit', () => {
  // Stoppuhr-Session mit Sekunden und 10 Minuten Pause.
  const session = {
    title: 'Mathe',
    date: '2026-11-12',
    startTime: toLocalIsoString(new Date(2026, 10, 12, 9, 0, 40)),
    endTime: toLocalIsoString(new Date(2026, 10, 12, 10, 0, 20)),
    durationMinutes: 50,
  };
  const edit = toSessionEditDraft(session);

  it('füllt den Entwurf aus der Session', () => {
    expect(edit).toEqual({
      title: 'Mathe',
      date: '2026-11-12',
      startTime: '09:00',
      endTime: '10:00',
      focusMinutes: '50',
      pauseMinutes: '10',
    });
  });

  it('behält Zeitstempel und Lernzeit, wenn nur der Name geändert wird', () => {
    expect(validateSessionEdit(session, { ...edit, title: ' Physik ' }, now)).toEqual({
      title: 'Physik',
      date: session.date,
      startTime: session.startTime,
      endTime: session.endTime,
      durationMinutes: 50,
    });
  });

  it('übernimmt neue Zeiten und Lernzeit', () => {
    expect(
      validateSessionEdit(
        session,
        {
          ...edit,
          date: '2026-11-11',
          startTime: '14:00',
          endTime: '15:30',
          focusMinutes: '80',
          pauseMinutes: '10',
        },
        now,
      ),
    ).toEqual({
      title: 'Mathe',
      date: '2026-11-11',
      startTime: toLocalIsoString(new Date(2026, 10, 11, 14, 0)),
      endTime: toLocalIsoString(new Date(2026, 10, 11, 15, 30)),
      durationMinutes: 80,
    });
  });

  it('ändert nur die Lernzeit und lässt den Zeitraum unberührt', () => {
    expect(
      validateSessionEdit(session, { ...edit, focusMinutes: '40', pauseMinutes: '20' }, now),
    ).toMatchObject({
      startTime: session.startTime,
      endTime: session.endTime,
      durationMinutes: 40,
    });
  });

  it('akzeptiert eine Session ohne Pause', () => {
    expect(
      validateSessionEdit(session, { ...edit, focusMinutes: '60', pauseMinutes: '0' }, now),
    ).toMatchObject({ durationMinutes: 60 });
  });

  it('meldet Pausen, die nicht zum Zeitraum passen', () => {
    expect(validateSessionEdit(session, { ...edit, pauseMinutes: '' }, now)).toHaveProperty('error');
    expect(
      validateSessionEdit(session, { ...edit, focusMinutes: '1', pauseMinutes: '60' }, now),
    ).toHaveProperty('error');
    expect(
      validateSessionEdit(session, { ...edit, focusMinutes: '40', pauseMinutes: '10' }, now),
    ).toHaveProperty('error');
  });

  it('legt ein Ende vor dem Start auf den Folgetag', () => {
    const range = resolveDraftRange(session, { date: '2026-11-10', startTime: '23:30', endTime: '00:15' });
    expect(range).toEqual({
      start: new Date(2026, 10, 10, 23, 30),
      end: new Date(2026, 10, 11, 0, 15),
      isChanged: true,
    });
  });

  it('meldet ungültige Lernzeiten, Zukunft und gleiche Uhrzeiten', () => {
    expect(validateSessionEdit(session, { ...edit, focusMinutes: '61' }, now)).toHaveProperty('error');
    expect(validateSessionEdit(session, { ...edit, focusMinutes: '0' }, now)).toHaveProperty('error');
    expect(validateSessionEdit(session, { ...edit, focusMinutes: '' }, now)).toHaveProperty('error');
    expect(validateSessionEdit(session, { ...edit, endTime: '16:00' }, now)).toHaveProperty('error');
    expect(validateSessionEdit(session, { ...edit, endTime: '09:00' }, now)).toHaveProperty('error');
    expect(validateSessionEdit(session, { ...edit, date: '12.11.2026' }, now)).toHaveProperty('error');
  });
});
