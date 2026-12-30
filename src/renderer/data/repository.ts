import {
  SettingsSchema,
  type AppSettings,
  type SettingsRepository,
} from '../../shared/protocol';

const SETTINGS_KEY = 'localdrop_settings_v1';
const LEGACY_HISTORY_KEY = 'localdrop_history_v1';

/**
 * Removes any legacy browser history key on startup and persists settings only.
 */
export const browserSettingsRepository: SettingsRepository = {
  loadSettings(): AppSettings | null {
    try {
      // Delete legacy saved history from earlier builds
      window.localStorage.removeItem(LEGACY_HISTORY_KEY);
      const raw = window.localStorage.getItem(SETTINGS_KEY);
      if (!raw) return null;
      const parsed = SettingsSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  },

  saveSettings(settings: AppSettings): void {
    try {
      window.localStorage.removeItem(LEGACY_HISTORY_KEY);
      window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch {
      // Storage unavailable
    }
  },
};
