import { useState } from 'react';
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
  parseMinutes,
  resolveDraftRange,
  toSessionEditDraft,
  validateSessionEdit,
} from '../../../src/utils/sessionInput';

type TimePatch = Partial<Pick<SessionEditDraft, 'date' | 'startTime' | 'endTime'>>;

/** Ändert Name, Zeitraum, Lernzeit, Pause und Tag einer erfassten Session oder löscht sie. */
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

  // Lernzeit und Pause teilen sich den Zeitraum zwischen Start und Ende.
  // Verschiebt man Start oder Ende, bleibt die Pause gleich und die Lernzeit
  // wandert mit. Ändert man eines der beiden Minutenfelder, folgt das andere.
  const range = resolveDraftRange(session, draft);
  const rangeMinutes = range && range.end > range.start ? getRangeMinutes(range) : null;
  const focusMinutes = parseMinutes(draft.focusMinutes);
  const rangeHint = [
    rangeMinutes !== null ? `Zeitraum ${formatMinutesLong(rangeMinutes)}` : null,
    focusMinutes ? `Lernzeit ${formatMinutesLong(focusMinutes)}` : null,
    range && formatDateKey(range.end) !== draft.date ? 'endet am Folgetag' : null,
  ]
    .filter(Boolean)
    .join(' · ');

  const update = (next: SessionEditDraft) => {
    setDraft(next);
    setError(null);
  };

  const updateTimes = (patch: TimePatch) => {
    const next = { ...draft, ...patch };
    const nextRange = resolveDraftRange(session, next);
    const pause = parseMinutes(next.pauseMinutes);

    if (nextRange && nextRange.end > nextRange.start && pause !== null) {
      next.focusMinutes = String(Math.max(1, getRangeMinutes(nextRange) - pause));
    }

    update(next);
  };

  const updateFocus = (value: string) => {
    const minutes = parseMinutes(value);
    const next = { ...draft, focusMinutes: value };

    if (minutes !== null && rangeMinutes !== null) {
      next.pauseMinutes = String(Math.max(0, rangeMinutes - minutes));
    }

    update(next);
  };

  const updatePause = (value: string) => {
    const minutes = parseMinutes(value);
    const next = { ...draft, pauseMinutes: value };

    if (minutes !== null && rangeMinutes !== null) {
      next.focusMinutes = String(Math.max(0, rangeMinutes - minutes));
    }

    update(next);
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
        onChangeText={(title) => update({ ...draft, title })}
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
      <View style={styles.minutes}>
        <View style={styles.row}>
          <View style={styles.minutesField}>
            <TextField
              label="Lernzeit (Min.)"
              value={draft.focusMinutes}
              onChangeText={updateFocus}
              placeholder="25"
              keyboardType="number-pad"
              accessibilityHint="Zeit ohne Pausen, die in die Statistik eingeht"
            />
          </View>
          <View style={styles.minutesField}>
            <TextField
              label="Pause (Min.)"
              value={draft.pauseMinutes}
              onChangeText={updatePause}
              placeholder="0"
              keyboardType="number-pad"
              accessibilityHint="Gesamte Pausenzeit zwischen Start und Ende"
            />
          </View>
        </View>
        {rangeHint ? <Text style={styles.hint}>{rangeHint}</Text> : null}
      </View>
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
  minutes: {
    gap: 8,
  },
  minutesField: {
    flex: 1,
  },
  hint: {
    paddingHorizontal: 4,
    color: colors.textMuted,
    fontSize: 13,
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
