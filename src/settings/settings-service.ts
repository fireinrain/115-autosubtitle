import type { SubtitleFormat } from "../subtitle/subtitle-model";
import {DEFAULT_SUBTITLE_FONT} from "./font-presets";
import { readStoredValue, writeStoredValue } from "../storage/gm-storage";

export interface SubtitleStyleSettings {
  fontFamily: string;
  fontSize: number;
  fontWeight: number;
  color: string;
  outlineColor: string;
  outlineWidth: number;
  shadow: boolean;
  backgroundColor: string;
  backgroundOpacity: number;
  horizontal: "left" | "center" | "right";
  xPercent: number;
  yPercent: number;
  maxWidthPercent: number;
  lineHeight: number;
}

export interface SubtitleSyncSettings {
  offsetMs: number;
  stepMs: number;
}

export interface CacheSettings {
  maxBytes: number;
  cleanupAfterDays: number;
}

export interface ProviderSettings {
  enabled: boolean;
}

export interface ShortcutSettings {
  enabled: boolean;
}

/**
 * 字幕来源账号（目前仅 AVSub）。仅保存在本机浏览器（Tampermonkey/GM 存储），
 * 不参与跨播放域名同步，也不会写入日志。留空时按访客请求。
 */
export interface AvsubAccountSettings {
  username: string;
  password: string;
}

export interface AccountSettings {
  avsub: AvsubAccountSettings;
}

/**
 * 自动上传字幕到 115 目录（仅 115.com 播放页生效）。
 * - enabled：在「字幕」页点击「使用」/「复用」后，把字幕文件上传到当前视频所在目录；
 * - uploadAllSameCode：额外按番号搜索 115 中的目录，贪婪匹配目录名包含番号的文件夹并逐个上传。
 */
export interface UploadSettings {
  enabled: boolean;
  uploadAllSameCode: boolean;
}

export interface GlobalSettings {
    /** 设置结构版本，用于区分「旧默认值」与用户显式选择。 */
    settingsVersion: number;
  enabled: boolean;
  autoSearch: boolean;
  autoLoadCachedSubtitle: boolean;
  preferredLanguages: string[];
  defaultFormatOrder: SubtitleFormat[];
  style: SubtitleStyleSettings;
  sync: SubtitleSyncSettings;
  cache: CacheSettings;
  providers: Record<string, ProviderSettings>;
  shortcuts: ShortcutSettings;
  accounts: AccountSettings;
  upload: UploadSettings;
  debug: boolean;
}

export const SETTINGS_VERSION = 2;

export const DEFAULT_SETTINGS: GlobalSettings = {
    settingsVersion: SETTINGS_VERSION,
  enabled: true,
    // 先恢复缓存；没有缓存时自动搜索并提示结果，但绝不自动应用第一条。
    autoSearch: true,
  autoLoadCachedSubtitle: true,
  preferredLanguages: ["zh-CN", "zh-TW", "en"],
  defaultFormatOrder: ["srt", "vtt", "ass", "ssa"],
  style: {
      fontFamily: DEFAULT_SUBTITLE_FONT,
    fontSize: 32,
    fontWeight: 600,
    color: "#FFFFFF",
    outlineColor: "#000000",
    outlineWidth: 2,
    shadow: true,
    backgroundColor: "#000000",
    backgroundOpacity: 0,
    horizontal: "center",
    xPercent: 50,
    yPercent: 88,
    maxWidthPercent: 90,
    lineHeight: 1.2,
  },
  sync: { offsetMs: 0, stepMs: 500 },
  cache: { maxBytes: 200 * 1024 * 1024, cleanupAfterDays: 90 },
  providers: {},
  shortcuts: { enabled: true },
  accounts: { avsub: { username: "", password: "" } },
  upload: { enabled: false, uploadAllSameCode: false },
  debug: false,
};

const STORAGE_KEY = "115-subtitle-assistant-settings";

export class SettingsService {
  private cache: GlobalSettings | null = null;

  async load(): Promise<GlobalSettings> {
    if (this.cache) return this.cache;
    try {
      const raw = await this.readValue<Partial<GlobalSettings>>(STORAGE_KEY);
      const merged = this.mergeDefaults(raw);
      this.cache = merged;
      return merged;
    } catch {
      this.cache = { ...DEFAULT_SETTINGS };
      return this.cache;
    }
  }

  async save(settings: GlobalSettings): Promise<void> {
    this.cache = settings;
    await this.writeValue(STORAGE_KEY, settings);
  }

  async update(patch: Partial<GlobalSettings>): Promise<GlobalSettings> {
    const current = await this.load();
    const merged = { ...current, ...patch };
    await this.save(merged);
    return merged;
  }

  private mergeDefaults(raw?: Partial<GlobalSettings>): GlobalSettings {
    if (!raw) return { ...DEFAULT_SETTINGS };
      const style = {...DEFAULT_SETTINGS.style, ...raw.style};
      // 旧版本默认是 `Arial, sans-serif`，中文会回退到系统默认字形。
      // 仅迁移这个旧默认值，保留用户自己选过的字体。
      if (!style.fontFamily || style.fontFamily === "Arial, sans-serif") {
          style.fontFamily = DEFAULT_SUBTITLE_FONT;
      }

      // v1 没有自动搜索开关，存下来的 false 只可能是旧默认值，不是用户选择。
      // 升级到 v2 时把这类配置迁移为开启，之后用户手动关闭会带 settingsVersion=2，
      // 不会被再次改写。
      const storedVersion =
          typeof raw.settingsVersion === "number" ? raw.settingsVersion : 1;
      const autoSearch =
          storedVersion < 2 && raw.autoSearch === false
              ? DEFAULT_SETTINGS.autoSearch
              : raw.autoSearch ?? DEFAULT_SETTINGS.autoSearch;

    return {
      ...DEFAULT_SETTINGS,
      ...raw,
        settingsVersion: SETTINGS_VERSION,
        autoSearch,
        style,
      sync: { ...DEFAULT_SETTINGS.sync, ...raw.sync },
      cache: { ...DEFAULT_SETTINGS.cache, ...raw.cache },
      shortcuts: { ...DEFAULT_SETTINGS.shortcuts, ...raw.shortcuts },
      providers: raw.providers ?? {},
      accounts: {
        ...DEFAULT_SETTINGS.accounts,
        ...raw.accounts,
        avsub: {
          ...DEFAULT_SETTINGS.accounts.avsub,
          ...raw.accounts?.avsub,
        },
      },
      upload: {
        ...DEFAULT_SETTINGS.upload,
        ...raw.upload,
        // 两个开关都必须是显式 true 才生效。
        enabled: raw.upload?.enabled === true,
        uploadAllSameCode: raw.upload?.uploadAllSameCode === true,
      },
    };
  }

  private readValue<T>(key: string): Promise<T | undefined> {
    return new Promise((resolve) => {
      try {
        resolve(readStoredValue<T | undefined>(key, undefined));
      } catch {
        resolve(undefined);
      }
    });
  }

  private writeValue(key: string, value: unknown): Promise<void> {
    return new Promise((resolve, reject) => {
      try {
        writeStoredValue(key, value);
        resolve();
      } catch (e) {
        reject(e);
      }
    });
  }
}

export const settingsService = new SettingsService();