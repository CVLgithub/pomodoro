import { useRef, useState } from 'react';
import { Alert, Text, View } from 'react-native';
import { useLocalSearchParams } from 'expo-router';

import { Button } from '../../../src/components/ui/Button';
import { Sheet } from '../../../src/components/ui/Sheet';
import { TagChips } from '../../../src/components/ui/TagChips';
import { TextField } from '../../../src/components/ui/TextField';
import { colors } from '../../../src/constants/colors';
import { useSheetClose } from '../../../src/hooks/useSheet';
import { useSessionsStore } from '../../../src/store/sessionsStore';
import { useTagsStore } from '../../../src/store/tagsStore';
import { themedStyles } from '../../../src/theme/runtime';
import { Session } from '../../../src/types/session';
import { confirmAction } from '../../../src/utils/confirm';
import { formatDateKey } from '../../../src/utils/date';
import { formatMinutesLong } from '../../../src/utils/duration';
import { haptics } from '../../../src/utils/haptics';
import {
  SessionEditDraft,
  getRangeMinutes,
  parseFocusMinutes,
  resolveDraftRange,
  toSessionEditDraft,
  validateSessionEdit,
} from '../../../src/utils/sessionInput';

type TimePatch = Partial<Pick<SessionEditDraft, 'date' | 'startTime' | 'endTime'>>;

/** Ändert Name, Zeitraum, Lernzeit und Tag einer erfassten Session oder löscht sie. */
export default function SessionSheet() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const sessionId = Array.isArray(id) ? id[0] : id;
  // Stand beim Öffnen: Löscht oder ändert das Sheet die Session selbst, soll
  // sein Inhalt während des Schließens nicht mehr umspringen.
  const [session] = useState(
    () => useSessionsStore.getState().sessions.find((entry) => entry.id === sessionId) ?? null,
  );

  if (!session) {
    return (
      <Sheet title="Session bearbeiten">
        <Text style={styles.meta}>Diese Session existiert nicht mehr.</Text>
      </Sheet>
    );
  }

  return <SessionEditor session={session} />;
}

const SessionEditor = ({ session }: { session: Session }) => {
  const close = useSheetClose();
  const tags = useTagsStore((state) => state.tags);
  const updateSessionEntry = useSessionsStore((state) => state.updateSessionEntry);
  const deleteSessionEntry = useSessionsStore((state) => state.deleteSessionEntry);
  const [draft, setDraft] = useState(() => toSessionEditDraft(session));
  const [tagId, setTagId] = useState(session.tagId);
  const [error, setError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  // Pausen der Stoppuhr und des Timers zählen nicht zur Lernzeit. Verschiebt
  // man Start oder Ende, bleibt die Pause gleich und die Lernzeit wandert mit.
  const [initialPause] = useState(() => {
    const recorded = { start: new Date(session.startTime), end: new Date(session.endTime) };
    return Math.max(0, getRangeMinutes(recorded) - session.durationMinutes);
  });
  const pauseMinutes = useRef(initialPause);

  const range = resolveDraftRange(session, draft);
  const rangeMinutes = range && range.end > range.start ? getRangeMinutes(range) : null;
  const focusMinutes = parseFocusMinutes(draft.focusMinutes);
  const focusHint = [
    focusMinutes ? formatMinutesLong(focusMinutes) : null,
    rangeMinutes !== null && focusMinutes !== null && focusMinutes <= rangeMinutes
      ? rangeMinutes > focusMinutes
        ? `${formatMinutesLong(rangeMinutes - focusMinutes)} Pause`
        : 'ohne Pause'
      : null,
    range && formatDateKey(range.end) !== draft.date ? 'endet am Folgetag' : null,
  ]
    .filter(Boolean)
    .join(' · ');

  const updateTimes = (patch: TimePatch) => {
    const next = { ...draft, ...patch };
    const nextRange = resolveDraftRange(session, next);

    if (nextRange && nextRange.end > nextRange.start) {
      next.focusMinutes = String(Math.max(1, getRangeMinutes(nextRange) - pauseMinutes.current));
    }

    setDraft(next);
    setError(null);
  };

  const updateFocus = (value: string) => {
    const minutes = parseFocusMinutes(value);

    if (minutes !== null && rangeMinutes !== null) {
      pauseMinutes.current = Math.max(0, rangeMinutes - minutes);
    }

    setDraft({ ...draft, focusMinutes: value });
    setError(null);
  };

  const save = async () => {
    if (!tagId || isSaving) {
      return;
    }

    const result = validateSessionEdit(session, draft);

    if ('error' in result) {
      setError(result.error);
      return;
    }

    setIsSaving(true);

    try {
      await updateSessionEntry(session.id, { ...result, tagId });
      haptics.success();
      close();
    } catch (saveError) {
      setIsSaving(false);
      Alert.alert(
        'Session konnte nicht gespeichert werden',
        saveError instanceof Error ? saveError.message : 'Unbekannter Fehler',
      );
    }
  };

  const remove = async () => {
    const confirmed = await confirmAction({
      title: 'Session löschen?',
      message: `„${session.title}“ wird aus der Statistik entfernt. Unter Einstellungen › Sync lässt sie sich wiederherstellen.`,
      confirmLabel: 'Löschen',
    });

    if (!confirmed) {
      return;
    }

    try {
      await deleteSessionEntry(session.id);
      close();
    } catch (deleteError) {
      Alert.alert(
        'Session konnte nicht gelöscht werden',
        deleteError instanceof Error ? deleteError.message : 'Unbekannter Fehler',
      );
    }
  };

  return (
    <Sheet title="Session bearbeiten">
      <TextField
        label="Name"
        value={draft.title}
        onChangeText={(title) => {
          setDraft({ ...draft, title });
          setError(null);
        }}
        placeholder="Session benennen"
      />
      <View style={styles.row}>
        <View style={styles.dateField}>
          <TextField
            label="Datum"
            value={draft.date}
            onChangeText={(date) => updateTimes({ date })}
            placeholder="2026-04-04"
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="numbers-and-punctuation"
          />
        </View>
        <View style={styles.timeField}>
          <TextField
            label="Start"
            value={draft.startTime}
            onChangeText={(startTime) => updateTimes({ startTime })}
            placeholder="09:00"
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="numbers-and-punctuation"
          />
        </View>
        <View style={styles.timeField}>
          <TextField
            label="Ende"
            value={draft.endTime}
            onChangeText={(endTime) => updateTimes({ endTime })}
            placeholder="09:25"
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="numbers-and-punctuation"
          />
        </View>
      </View>
      <TextField
        label="Lernzeit in Minuten"
        value={draft.focusMinutes}
        onChangeText={updateFocus}
        placeholder="25"
        keyboardType="number-pad"
        helperText={focusHint || undefined}
        accessibilityHint="Zeit ohne Pausen, die in die Statistik eingeht"
      />
      <View style={styles.tags}>
        <Text style={styles.label}>Tag</Text>
        <TagChips tags={tags} selectedTagId={tagId} onSelect={setTagId} />
      </View>
      {error ? (
        <Text style={styles.error} accessibilityRole="alert">
          {error}
        </Text>
      ) : null}
      <View style={styles.actions}>
        <View style={styles.action}>
          <Button label="Löschen" variant="danger" onPress={() => void remove()} />
        </View>
        <View style={styles.action}>
          <Button
            label="Sichern"
            onPress={() => void save()}
            disabled={!draft.title.trim() || !tagId || isSaving}
          />
        </View>
      </View>
    </Sheet>
  );
};

const styles = themedStyles(() => ({
  meta: {
    color: colors.textSecondary,
    fontSize: 14,
  },
  row: {
    flexDirection: 'row',
    gap: 8,
  },
  dateField: {
    flex: 1.5,
  },
  timeField: {
    flex: 1,
  },
  tags: {
    gap: 8,
  },
  label: {
    paddingHorizontal: 4,
    color: colors.textSecondary,
    fontSize: 13,
    fontWeight: '600',
  },
  error: {
    color: colors.danger,
    fontSize: 14,
    fontWeight: '600',
  },
  actions: {
    flexDirection: 'row',
    gap: 10,
  },
  action: {
    flex: 1,
  },
}));
