# Pomodoro – Regeln für Agents

## Keine sensiblen Daten (harte Regel)

Dieses Repo ist öffentlich. Es darf **nie** etwas Sensibles gepusht oder in Tests verwendet werden, auch nicht
kurz oder auf einem Nebenbranch: Gelöschtes bleibt über Historie, Actions-Ergebnisse und Kopien abrufbar.

- Sensibel sind Passwörter, Tokens, Schlüssel, `.env`-Dateien, echte Dokumente, Datenbanken, Exporte, Screenshots
  mit echten Daten, Namen, Adressen, Mailadressen, Nutzer-IDs und Gesundheits- oder Studiendaten.
- Tests nutzen ausschließlich erfundene Daten und nie einen echten Server oder ein echtes Konto.
- Vor jedem Push den kompletten Diff lesen. `scripts/ios-sim.sh` prüft zusätzlich automatisch
  (`scripts/ios-sim/check-public.sh`). Die Prüfung erkennt nur typische Muster, sie ersetzt das Lesen nicht.
  Schlägt sie an, die Daten entfernen und nicht die Prüfung umgehen.
- Im Zweifel nicht pushen und nachfragen.

## iPhone-Simulator (für Agents)

Auf dem Lifebook gibt es keinen iOS-Simulator. `scripts/ios-sim.sh` startet die App stattdessen auf
einem Mac bei GitHub Actions, bedient sie mit [Maestro](https://docs.maestro.dev) und lädt Screenshots
und Logs nach `.ios-sim/<run-id>/`.

```sh
scripts/ios-sim.sh                                    # alle Flows in .maestro/
scripts/ios-sim.sh .maestro/mein-test.yaml            # nur dieser Flow
scripts/ios-sim.sh --device "iPhone 17 Pro Max"       # anderes Gerät
scripts/ios-sim.sh --video …                          # zusätzlich Video (langsamer)
scripts/ios-sim.sh --no-wait …                        # nur starten, gibt die Run-ID aus
scripts/ios-sim.sh --fetch <run-id>                   # später warten und Ergebnisse holen
```

1. Flow in `.maestro/` schreiben (Vorlage: `smoke.yaml`), mit `takeScreenshot` an jeder wichtigen Stelle.
   Elemente über sichtbaren Text oder `accessibilityLabel` ansprechen. Der Text muss ganz passen (Regex);
   bei Knöpfen mit Icon gehört das Icon-Zeichen dazu, also z. B. `".*, Start"`.
2. Skript im Hintergrund starten. Es dauert etwa 15 Minuten, nach Änderungen an Paketen, `app.json` oder
   Icons 25 bis 35, weil die App dann neu gebaut wird.
3. Screenshots ansehen, nicht nur auf „success" achten. Bei Fehlern helfen `maestro.log`, `app.log`,
   `screenshots/*-FAILED-*.png` und `*-FAILED-elements.json` (Elemente auf diesem Bildschirm).

**Alles daran ist öffentlich.** Der aktuelle Arbeitsstand (versionierte und mit `git add` vorgemerkte Dateien
sowie `.maestro/`) wird auf den Branch `sim/run` im öffentlichen Repo gepusht, auch ohne Commit. Ergebnisse
liegen 3 Tage öffentlich bei GitHub. Es gilt „Keine sensiblen Daten".
`sim/run` nicht löschen, daran hängt der Build-Cache.

Die App läuft im Simulator ohne Backend (`localhost:3000` antwortet dort nicht). Der Sync-Dialog beim ersten
Start wird mit „Später“ geschlossen.
