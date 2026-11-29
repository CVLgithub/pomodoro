# Pomodoro Local-First

## 1. Architekturuebersicht

- Expo Router fuer Navigation mit 5 Tabs (Stoppuhr, Timer, Aufgaben, Statistik, Einstellungen) und Detail-Screens.
- SQLite (`expo-sqlite`) als primaere Datenquelle fuer Tasks, Tags, Sessions, Sync-Queue und Timer-State.
- Zustand fuer modulare Stores (`tasks`, `tags`, `sessions`, `timer`, `stopwatch`, `sync`, `settings`, `ui`).
- Push- und Downsync ueber `fetch`: lokale Aenderungen werden ueber die Sync-Queue an das Backend gesendet, gespeicherte Eintraege koennen ueber `/entries` zurueckgeladen werden.
- Timer mit persistiertem State, Resume-basierter Restzeitberechnung und lokaler Session-Speicherung.
- Fuenf Farbwelten (Nebel als Standard, Graphit, Schwarz, Glut, Wald), waehlbar unter Einstellungen > App > Darstellung und nur lokal gespeichert.
- Glasflaechen ueber `expo-glass-effect`: natives Liquid Glass ab iOS 26, sonst eine halbtransparente Ersatzdarstellung (im Web mit `backdrop-filter`).

### Design-System

- `src/theme/palettes.ts`: die fuenf Farbwelten mit allen Farb-Tokens.
- `src/theme/runtime.ts`: aktive Farbwelt und `themedStyles(() => ({...}))` als Ersatz fuer `StyleSheet.create` auf Modulebene.
- `src/constants/colors.ts`: `colors.*` liest immer die aktive Farbwelt. Nur zur Renderzeit oder in `themedStyles` lesen.
- Nach einem Wechsel der Farbwelt baut `app/_layout.tsx` den Baum ueber `key={theme}` neu auf.
- Bausteine in `src/components/ui/`: `Glass`, `Backdrop`, `Screen`/`ScreenShell`, `GlassTabBar`, `Segmented`, `CircleButton`, `Button`, `TagChips`, `Sheet`, `TextField`, `Toast`.
- Rückmeldungen ohne Unterbrechung laufen über `showToast()` aus `src/store/uiStore.ts` (auch aus Stores aufrufbar). Gespeicherte Sessions meldet `announceSavedSession()` mit der Aktion „Bearbeiten“.

## 2. Verwendete Pakete mit Installationsbefehlen

```bash
npm install
```

Falls du das Projekt lieber manuell aufsetzen willst:

```bash
npm install expo expo-router expo-sqlite expo-clipboard expo-status-bar react react-native react-native-calendars react-native-get-random-values react-native-safe-area-context react-native-screens zustand uuid @expo/vector-icons @react-native-picker/picker @react-native-community/datetimepicker
npm install -D typescript @types/react @babel/core
```

## 3. Projektstruktur

```text
app/
  _layout.tsx
  index.tsx
  (tabs)/
    _layout.tsx
    today.tsx
    timer.tsx
    tasks.tsx
    stats.tsx
    settings.tsx
  prefs/
    notifications.tsx
    tags.tsx
    deleted-sessions.tsx
    sync-queue.tsx
    connection.tsx
  task/
    [id].tsx
  tag/
    [id].tsx
  downsync.tsx

src/
  components/
    ui/
    timer/
    tasks/
    calendar/
    stats/
    sync/
  constants/
    config.ts
    colors.ts
    spacing.ts
  db/
    client.ts
    schema.ts
    migrations.ts
    repositories/
      tasksRepository.ts
      tagsRepository.ts
      sessionsRepository.ts
      syncQueueRepository.ts
      timerStateRepository.ts
  hooks/
    useAppResume.ts
    useTodayData.ts
    useTimer.ts
  services/
    api/
      client.ts
      entriesService.ts
      pushService.ts
    sync/
      downsyncService.ts
      payloads.ts
      syncManager.ts
    timer/
      timerEngine.ts
      timerResume.ts
  store/
    sessionsStore.ts
    settingsStore.ts
    timerStore.ts
    tasksStore.ts
    tagsStore.ts
    syncStore.ts
    uiStore.ts
  theme/
    index.ts
    palettes.ts
    runtime.ts
  types/
    api.ts
    settings.ts
    session.ts
    sync.ts
    tag.ts
    task.ts
    timer.ts
  utils/
    clipboard.ts
    date.ts
    duration.ts
    uuid.ts
```

## 4. Zentrale Dateien

- `app/_layout.tsx`: App-Bootstrap, DB-Initialisierung, Store-Hydration, Resume-Refresh.
- `app/(tabs)/timer.tsx`: Timer-UI, Modus und Dauer, Session-Zuordnung, Verlaengerung.
- `src/store/timerStore.ts`: Persistenter Timer-State, Resume-Abschluss, Session-Erzeugung.
- `src/services/timer/timerEngine.ts`: Reine Timer-Logik fuer Start/Pause/Resume/Extend/Reset/Complete.
- `src/services/sync/syncManager.ts`: Queue-Eintrag anlegen, Push ausfuehren, Status aktualisieren und fehlgeschlagene Eintraege erneut senden.
- `src/services/sync/downsyncService.ts`: Eintraege ueber `/entries` laden und mit der lokalen SQLite-Datenbank abgleichen.

## 5. SQLite-Schema + Migrationen

- `src/db/schema.ts` erzeugt alle Tabellen und Indizes.
- `src/db/migrations.ts` nutzt `PRAGMA user_version` fuer einfache Versionierung.
- Es werden automatisch `Allgemein` und ein initialer `timer_state` angelegt.

## 6. Repositories

- `tasksRepository.ts`: CRUD, Tagesabfragen, Delete mit Rueckgabe betroffener Sessions.
- `tagsRepository.ts`: CRUD, Schutz fuer `Allgemein`, Reassignment auf Default-Tag.
- `sessionsRepository.ts`: Session-Anlage, Neu-Zuordnung, Sync-Status.
- `syncQueueRepository.ts`: Queue-Historie und Retry-Status.
- `timerStateRepository.ts`: Singleton-Persistenz fuer Timer-Konfiguration und Laufzustand.

## 7. Zustand-Stores

- `tasksStore.ts`: lokale Task-Aktionen plus Push und Session-Nachpflege bei Deletes.
- `tagsStore.ts`: lokale Tag-Aktionen plus Reassignment-/Push-Folgen.
- `sessionsStore.ts`: Session-Historie und nachtraegliche Task-Zuordnung.
- `timerStore.ts`: Herzstueck fuer Timer-Status, Persistenz und Resume-Finalisierung.
- `syncStore.ts`: Queue-Ansicht und manuelle Retries.

## 8. Timer-Engine + Resume-Logik

- Beim Start werden `sessionStartedAt`, `startedAt` und `expectedEndAt` persistiert.
- Beim Resume prueft `reconcileWithClock`, ob die Session logisch schon abgelaufen ist.
- Fokus-Sessions werden lokal gespeichert und anschliessend gepusht.
- Nach 4 Fokus-Sessions wird eine lange Pause angeboten, aber nie automatisch gestartet.

## 9. API-Client + Push-Service + Sync-Queue

- `src/services/api/client.ts` kapselt die Backend-Anfragen per `fetch`.
- `src/services/api/entriesService.ts` laedt den Backend-Bestand ueber `GET /entries`.
- `src/services/api/pushService.ts` mappt auf `/push/task`, `/push/tag`, `/push/tag-groups`, `/push/session`.
- `src/services/sync/downsyncService.ts` verarbeitet den manuellen und automatischen Downsync.
- `src/services/sync/syncManager.ts` legt fuer jeden Push einen Queue-Eintrag an und markiert `synced` oder `failed`.
- Delete-Operationen fuer Tags und Tasks werden als Tombstone-JSON gepusht.

## 10. Screens und zentrale UI-Komponenten

- `today.tsx` (Stoppuhr): Zeit gross in der Mitte, Zuordnung und Bedienung in einer Glasflaeche, heutige Fokuszeit im Kopf.
- `timer.tsx`: gleicher Aufbau; Modus und Dauer in einem gemeinsamen Blatt, `+5` verlaengert eine laufende oder pausierte Session. Vorzeitiges Beenden einer Fokus-Session fragt nach Speichern oder Verwerfen; in Pausen wird daraus „Pause ueberspringen“.
- `tasks.tsx`: Liste nach Faelligkeit (Ueberfaellig, Heute, Demnaechst, Wiederkehrend, Ohne Datum, Erledigt) mit Tag-Filter und Schnelleingabe. Der Kalender ist eine zweite Ansicht im selben Tab.
- `stats.tsx`: Zeitraum (Tag, Woche, Monat, Gesamt), Summe mit Vergleich zum Vorzeitraum und Serie, antippbares Balkendiagramm, Verteilung nach Tags, Sessions zum Bearbeiten (Name, Tag, Datum, Start, Ende, Lernzeit und gesamte Pause); `+` traegt eine vergangene Session nach.
- `settings.tsx`: Darstellung, Startseite, Pausenwechsel, Synchronisieren und Verweise auf die Unterseiten.
- `prefs/notifications.tsx`, `prefs/tags.tsx`, `prefs/deleted-sessions.tsx`, `prefs/sync-queue.tsx`, `prefs/connection.tsx`: Unterseiten der Einstellungen.
- `task/[id].tsx`: Aufgabe bearbeiten; Tag als Chips, Datum mit Schnellauswahl, woechentliche Wiederholung, "Im Timer verwenden".
- `tag/[id].tsx`: Tag bearbeiten. Tags werden nur hier angelegt, Gruppen nur ueber das Sheet `sheet/new-group.tsx`.
- `sheet/*.tsx`: Sheets als eigene Routen (Zuordnung, Modus und Dauer, Session nachtragen, Session bearbeiten, neue Gruppe). iOS und Android zeigen sie als natives Sheet des Systems in Hoehe des Inhalts; Aufbau ueber `Sheet`, Stack-Optionen ueber `sheetScreenOptions`, Oeffnen und Schliessen ueber `src/hooks/useSheet.ts`.
- `downsync.tsx`: Manueller Abruf und Abgleich der Eintraege vom Backend.

### Gemeinsame Logik

- `src/services/sync/fullSync.ts`: `syncAndReload()` fuer Start, Rueckkehr in die App, Onboarding und den Knopf in den Einstellungen.
- `src/services/notifications/applyPreferences.ts`: speichert Benachrichtigungs-Einstellungen inklusive Berechtigung und laufendem Timer.
- `src/utils/stats.ts`, `src/utils/sessionInput.ts`: Auswertung der Statistik und Pruefung nachgetragener und bearbeiteter Sessions (mit Tests).
- `src/utils/timerCycle.ts`, `src/utils/timerDurations.ts`: Rundenanzeige und Schrittweite der Dauer (mit Tests).
- `docs/UX-BERICHT.md`: UX-/UI-Analyse mit Befunden, Feature-Ideen und Stand der Umsetzung.
- `src/constants/routes.ts`: alle Routen an einer Stelle.

## 11. Startanleitung

```bash
npm install
npm run start
```

Dann in Expo fuer iOS starten, z. B. mit `i`.

Optional:

```bash
$env:EXPO_PUBLIC_BACKEND_URL='http://localhost:8000'
npm run start
```

Die Standardadresse des Frontends ist aktuell `http://localhost:3000`. Fuer das mitgelieferte
Backend auf dem Standardport muss die Backend-Adresse in den Einstellungen auf
`http://localhost:8000` gesetzt werden. Eine gesetzte `EXPO_PUBLIC_BACKEND_URL` wird als
Startwert verwendet.

## 12. Synchronisation

Lokale Aenderungen werden direkt beziehungsweise ueber die lokale Sync-Queue an das Backend
gepusht. Unterstuetzte Push-Endpunkte sind:

- `POST /push/tag`
- `POST /push/tag-groups`
- `POST /push/task`
- `POST /push/session`

Die App startet immer mit dem lokalen Stand und gleicht danach im Hintergrund ab. Beim
App-Start, beim Zurueckkehren in die App und ueber "Jetzt synchronisieren" wird der gesamte
Bestand mit `GET /entries` geladen und lokal eingepflegt.
Fehlerhafte Pushes bleiben in der Queue und koennen in den Einstellungen erneut versucht werden.

## 13. Sinnvolle naechste Schritte

- Tests fuer Timer-Resume, Tag-Delete-Reassignment und Sync-Queue ergaenzen.
- Error-Handling pro Screen mit Toast oder Inline-Feedback verfeinern.
- Optional E2E-Flows fuer iPhone-Layout und Edge Cases einfuehren.
