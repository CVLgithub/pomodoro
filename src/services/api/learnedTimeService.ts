import { getUserIdSetting } from '../../db/repositories/settingsRepository';
import { useSettingsStore } from '../../store/settingsStore';

const REQUEST_TIMEOUT_MS = 15000;

/**
 * Stößt am Backend den Home-Assistant-Webhook mit den Lernzeiten der letzten 7 Tage an
 * (LaMetric-Chart). Das Backend antwortet erst, wenn Home Assistant den Webhook angenommen hat.
 */
export const triggerLaMetricChart = async (): Promise<void> => {
  const backendUrl = useSettingsStore.getState().backendUrl;
  const userId = await getUserIdSetting();
  if (!userId) {
    throw new Error('Keine userId eingerichtet.');
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(`${backendUrl}/learned-time/lametric`, {
      method: 'POST',
      headers: { 'X-User-Id': userId },
      signal: controller.signal,
    });

    if (!response.ok) {
      const body = await response.text();
      throw new Error(body || `LaMetric-Trigger fehlgeschlagen (${response.status}).`);
    }
  } finally {
    clearTimeout(timeout);
  }
};
