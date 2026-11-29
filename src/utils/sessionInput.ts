import { addDays, formatDateKey, formatTimeLabel, toLocalIsoString } from './date';
import { formatMinutesLong } from './duration';

const DATE_INPUT_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const TIME_INPUT_PATTERN = /^\d{2}:\d{2}$/;

/**
 * Baut aus `YYYY-MM-DD` und `HH:MM` ein lokales Datum. Liefert `null`, wenn das
 * Format nicht stimmt oder der Zeitpunkt nicht existiert (z. B. 31. Februar).
 */
export const createLocalDate = (dateInput: string, timeInput: string): Date | null => {
  if (!DATE_INPUT_PATTERN.test(dateInput) || !TIME_INPUT_PATTERN.test(timeInput)) {
    return null;
  }

  const [year, month, day] = dateInput.split('-').map(Number);
  const [hours, minutes] = timeInput.split(':').map(Number);
  const date = new Date(year, month - 1, day, hours, minutes, 0, 0);

  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day ||
    date.getHours() !== hours ||
    date.getMinutes() !== minutes
  ) {
    return null;
  }

  return date;
};

export interface ManualSessionDraft {
  title: string;
  date: string;
  startTime: string;
  endTime: string;
}

/** Prüft einen manuell nachgetragenen Zeitraum und liefert ihn oder eine Fehlermeldung. */
export const validateManualSession = (
  draft: ManualSessionDraft,
  now = new Date(),
): { start: Date; end: Date } | { error: string } => {
  if (!draft.title.trim()) {
    return { error: 'Bitte gib einen Namen für die Session ein.' };
  }

  const start = createLocalDate(draft.date, draft.startTime);
  const end = createLocalDate(draft.date, draft.endTime);

  if (!start || !end) {
    return { error: 'Bitte nutze JJJJ-MM-TT für das Datum und HH:MM für die Uhrzeiten.' };
  }

  if (end <= start) {
    return { error: 'Die Endzeit muss nach der Startzeit liegen.' };
  }

  if (end > now) {
    return { error: 'Es können nur vergangene Sessions nachgetragen werden.' };
  }

  return { start, end };
};

/** Gespeicherte Zeitangaben einer Session, wie sie das Bearbeiten-Sheet vorfindet. */
export interface SessionTimes {
  title: string;
  date: string;
  startTime: string;
  endTime: string;
  durationMinutes: number;
}

/** Eingaben im Bearbeiten-Sheet: Datum als `YYYY-MM-DD`, Uhrzeiten als `HH:MM`. */
export interface SessionEditDraft {
  title: string;
  date: string;
  startTime: string;
  endTime: string;
  focusMinutes: string;
  /** Gesamte Pause; Lernzeit und Pause ergeben zusammen den Zeitraum. */
  pauseMinutes: string;
}

export interface SessionRange {
  start: Date;
  end: Date;
  /** `false`, solange Datum, Start und Ende den gespeicherten Werten entsprechen. */
  isChanged: boolean;
}

export const getRangeMinutes = (range: Pick<SessionRange, 'start' | 'end'>): number =>
  Math.round((range.end.getTime() - range.start.getTime()) / 60000);

export const toSessionEditDraft = (session: SessionTimes): SessionEditDraft => {
  const recorded = { start: new Date(session.startTime), end: new Date(session.endTime) };

  return {
    title: session.title,
    date: session.date,
    startTime: formatTimeLabel(session.startTime),
    endTime: formatTimeLabel(session.endTime),
    focusMinutes: String(session.durationMinutes),
    pauseMinutes: String(Math.max(0, getRangeMinutes(recorded) - session.durationMinutes)),
  };
};

/** Ganze Minuten aus einem Minutenfeld, sonst `null`. */
export const parseMinutes = (value: string): number | null => {
  const trimmed = value.trim();
  return /^\d{1,4}$/.test(trimmed) ? Number(trimmed) : null;
};

/**
 * Zeitraum eines Entwurfs. Unveränderte Angaben behalten die gespeicherten
 * Zeitstempel samt Sekunden. Liegt das Ende vor dem Start, endet die Session
 * am Folgetag. Liefert `null`, wenn Datum oder Uhrzeit nicht lesbar sind.
 */
export const resolveDraftRange = (
  session: SessionTimes,
  draft: Pick<SessionEditDraft, 'date' | 'startTime' | 'endTime'>,
): SessionRange | null => {
  if (
    draft.date === session.date &&
    draft.startTime === formatTimeLabel(session.startTime) &&
    draft.endTime === formatTimeLabel(session.endTime)
  ) {
    return { start: new Date(session.startTime), end: new Date(session.endTime), isChanged: false };
  }

  const start = createLocalDate(draft.date, draft.startTime);
  const sameDayEnd = createLocalDate(draft.date, draft.endTime);

  if (!start || !sameDayEnd) {
    return null;
  }

  const end =
    sameDayEnd < start
      ? createLocalDate(formatDateKey(addDays(draft.date, 1)), draft.endTime)
      : sameDayEnd;

  return end ? { start, end, isChanged: true } : null;
};

export interface SessionEditResult {
  title: string;
  date: string;
  startTime: string;
  endTime: string;
  durationMinutes: number;
}

/**
 * Prüft die Eingaben des Bearbeiten-Sheets. Ändert der Entwurf weder Zeitraum
 * noch Lernzeit oder Pause, bleiben die gespeicherten Werte unverändert erhalten.
 */
export const validateSessionEdit = (
  session: SessionTimes,
  draft: SessionEditDraft,
  now = new Date(),
): SessionEditResult | { error: string } => {
  const title = draft.title.trim();

  if (!title) {
    return { error: 'Bitte gib einen Namen für die Session ein.' };
  }

  const range = resolveDraftRange(session, draft);

  if (!range) {
    return { error: 'Bitte nutze JJJJ-MM-TT für das Datum und HH:MM für die Uhrzeiten.' };
  }

  const durationMinutes = parseMinutes(draft.focusMinutes);
  const pauseMinutes = parseMinutes(draft.pauseMinutes);

  if (
    !range.isChanged &&
    durationMinutes === session.durationMinutes &&
    draft.pauseMinutes === toSessionEditDraft(session).pauseMinutes
  ) {
    return {
      title,
      date: session.date,
      startTime: session.startTime,
      endTime: session.endTime,
      durationMinutes: session.durationMinutes,
    };
  }

  if (range.end <= range.start) {
    return { error: 'Die Endzeit muss nach der Startzeit liegen.' };
  }

  if (range.isChanged && range.end > now) {
    return { error: 'Die Session kann nicht in der Zukunft enden.' };
  }

  if (durationMinutes === null || durationMinutes < 1) {
    return { error: 'Bitte gib die Lernzeit in ganzen Minuten an (mindestens 1).' };
  }

  if (pauseMinutes === null) {
    return { error: 'Bitte gib die Pause in ganzen Minuten an (0 für keine Pause).' };
  }

  const rangeMinutes = getRangeMinutes(range);
  const rangeLabel = formatMinutesLong(rangeMinutes);

  if (pauseMinutes >= rangeMinutes) {
    return { error: `Die Pause muss kürzer sein als der Zeitraum (${rangeLabel}).` };
  }

  if (durationMinutes > rangeMinutes) {
    return { error: `Die Lernzeit kann höchstens so lang sein wie der Zeitraum (${rangeLabel}).` };
  }

  if (durationMinutes + pauseMinutes !== rangeMinutes) {
    return { error: `Lernzeit und Pause müssen zusammen den Zeitraum ergeben (${rangeLabel}).` };
  }

  return {
    title,
    date: draft.date,
    startTime: range.isChanged ? toLocalIsoString(range.start) : session.startTime,
    endTime: range.isChanged ? toLocalIsoString(range.end) : session.endTime,
    durationMinutes,
  };
};
