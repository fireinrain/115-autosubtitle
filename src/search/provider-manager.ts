import type {SubtitleProvider, SubtitleSearchResult} from "../providers/provider";
import { localFileProvider } from "../providers/local-provider";
import { xunleiProvider } from "../providers/xunlei-provider";
import { subtitleCatProvider } from "../providers/subtitlecat-provider";
import { avSubProvider } from "../providers/avsub-provider";
import type { GlobalSettings } from "../settings/settings-service";
import type {SubtitleErrorCode} from "../utils/errors";

export type ProviderStatus = "pending" | "searching" | "success" | "no-results" | "error" | "timeout";

export interface ProviderState {
  providerId: string;
  status: ProviderStatus;
  errorMessage?: string;
    /** 失败原因的错误码，用于区分「来源没结果」和「当前环境根本发不出请求」。 */
    errorCode?: SubtitleErrorCode;
  resultCount: number;
}

export interface SearchProgress {
  /** 本次搜索使用的番号；结果展示时用于按番号过滤字幕标题（缺省时不过滤）。 */
  code?: string;
  providerStates: Record<string, ProviderState>;
  results: SubtitleSearchResult[];
  done: boolean;
}

export class ProviderManager {
  private providers: Map<string, SubtitleProvider> = new Map();

  constructor() {
    this.register(localFileProvider);
    this.register(xunleiProvider);
    this.register(subtitleCatProvider);
    this.register(avSubProvider);
  }

  /** 在线字幕来源（排除本地文件），顺序即来源 Tab 与设置开关的展示顺序。 */
  getOnlineProviders(): SubtitleProvider[] {
    return this.getAll().filter((p) => p.id !== "local");
  }

  /** 用户没有显式设置过时回退到 Provider 的 enabledByDefault（当前三个来源默认开启）。 */
  isEnabled(provider: SubtitleProvider, settings: GlobalSettings | null): boolean {
    if (!settings) return provider.enabledByDefault;
    const ps = settings.providers[provider.id];
    return ps ? ps.enabled : provider.enabledByDefault;
  }

  /** 当前设置下启用的在线来源；搜索只请求这些来源，结果区也只展示它们。 */
  getEnabledOnline(settings: GlobalSettings | null): SubtitleProvider[] {
    return this.getOnlineProviders().filter((p) => this.isEnabled(p, settings));
  }

  register(provider: SubtitleProvider): void {
    this.providers.set(provider.id, provider);
  }

  get(id: string): SubtitleProvider | undefined {
    return this.providers.get(id);
  }

  getAll(): SubtitleProvider[] {
    return Array.from(this.providers.values());
  }

  getEnabled(settings: GlobalSettings): SubtitleProvider[] {
    return this.getAll().filter((p) => this.isEnabled(p, settings));
  }
}

export const providerManager = new ProviderManager();