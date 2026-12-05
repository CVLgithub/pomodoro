export interface NotificationPreferences {
  notifyOnFocusEnd: boolean;
  notifyOnBreakEnd: boolean;
  dailyFocusGoalHours: number | null;
  /** Löst beim Erreichen des Tagesziels den LaMetric-Chart (Home-Assistant-Webhook) aus. */
  triggerLaMetricOnDailyGoal: boolean;
}

export interface NotificationCapability {
  isSupported: boolean;
  isPermissionGranted: boolean;
}
