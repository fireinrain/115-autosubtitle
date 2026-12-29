import {m115VideoAdapter} from "../player/m115-video-adapter";
import {PlayerController} from "../player/player-controller";
import {SubtitlePanel} from "../ui/panel";
import {type GlobalSettings, type UploadSettings, settingsService} from "../settings/settings-service";
import {normalizeSubtitleCode, subtitleRepository} from "../storage/subtitle-repository";
import {subtitleSearchEngine} from "../search/search-engine";
import type {SearchProgress} from "../search/provider-manager";
import {providerManager} from "../search/provider-manager";
import {detectFormat, PARSER_VERSION, parseSubtitle} from "../subtitle/parsers";
import {decodeRawSubtitle, formatCuesWithTimestamps, limitPreviewText,} from "../subtitle/preview";
import {localFileProvider} from "../providers/local-provider";
import {avSubProvider} from "../providers/avsub-provider";
import {computeChecksum, uuid} from "../utils/hash";
import {logger} from "../utils/logger";
import type {SubtitleSearchResult} from "../providers/provider";
import type {SubtitleCue, SubtitleFormat} from "../subtitle/subtitle-model";
import type {SubtitleRecord} from "../storage/database";
import type {VideoIdentity} from "../identity/video-identity";
import {buildSubtitleZip} from "../storage/subtitle-zip";
import {fileIdFromVideoKey, metadataSync, type RemoteSubtitleMeta} from "../storage/metadata-sync";
import {autoSearchCache, buildAutoSearchCacheKey} from "../search/search-cache";
import {isSubtitleError} from "../utils/errors";
import {convertAssToVtt} from "../subtitle/ass-to-vtt";
import {uploadSubtitleTo115} from "../upload/m115-drive-upload";

interface NormalizedSubtitleSource {
  bytes: ArrayBuffer;
  fileName: string;
  format: SubtitleFormat;
  /** 原始格式；非 null 表示本次已经转换成 VTT。 */
  convertedFrom: "ass" | "ssa" | null;
}

/**
 * 统一字幕输入：ASS/SSA 默认提取为仅含文字与时间轴的 VTT。
 *
 * 转换后的 bytes 会作为新的 rawBlob 落库，后续解析、缓存和导出都按 VTT 处理；
 * 原始 ASS/SSA 样式、定位、动画和绘图不会保留。
 */
function normalizeSubtitleSource(
    bytes: ArrayBuffer,
    fileName: string,
    format: SubtitleFormat,
): NormalizedSubtitleSource {
  if (format !== "ass" && format !== "ssa") {
    return {bytes, fileName, format, convertedFrom: null};
  }

  const converted = convertAssToVtt(bytes, format);
  return {
    bytes: converted.bytes,
    fileName: withVttExtension(fileName),
    format: "vtt",
    convertedFrom: format,
  };
}

function withVttExtension(fileName: string): string {
  if (/\.(ass|ssa)$/i.test(fileName)) return fileName.replace(/\.(ass|ssa)$/i, ".vtt");
  if (/\.vtt$/i.test(fileName)) return fileName;
  return `${fileName}.vtt`;
}

function conversionNote(source: NormalizedSubtitleSource): string | undefined {
  return source.convertedFrom ? `已将 ${source.convertedFrom.toUpperCase()} 转换为 VTT` : undefined;
}

function joinNotes(...notes: Array<string | undefined>): string | undefined {
  const filtered = notes.filter((note): note is string => Boolean(note));
  return filtered.length > 0 ? filtered.join("；") : undefined;
}

export async function bootstrap(): Promise<void> {
  logger.info("115 AutoSubtitle 启动中...");

  const settings = await settingsService.load();
  logger.setEnabled(settings.debug);

  // 把已保存的 AVSub 账号同步给 Provider；留空则按访客请求。
  avSubProvider.setAccount(settings.accounts.avsub.username, settings.accounts.avsub.password);
  if (
      providerManager.isEnabled(avSubProvider, settings) &&
      settings.accounts.avsub.username &&
      settings.accounts.avsub.password
  ) {
    // 后台预登录，失败不影响启动；真正搜索/下载时会再尝试并把原因交给用户。
    void avSubProvider.loginNow().catch((e) => logger.debug("AVSub 启动预登录失败", e));
  }

  if (!settings.enabled) {
    logger.info("字幕助手已在设置中禁用");
    return;
  }

  const adapter = m115VideoAdapter;
  const panel = new SubtitlePanel({
    onImportFile: (file) => handleImportFile(file),
    onSearch: (code) => void handleManualSearch(code),
    onSelectResult: (result) => handleSelectResult(result),
    onPreviewResult: (result) => handlePreviewResult(result),
    onDownloadResult: (result) => handleDownloadResult(result),
    onSelectCachedSubtitle: (record) => handleSelectCachedSubtitle(record),
    onRestoreRemote: (meta) => void handleRestoreRemote(meta),
    onStyleChange: (patch) => handleStyleChange(patch),
    onOffsetChange: (offsetMs) => handleOffsetChange(offsetMs),
    onToggleSubtitle: (enabled) => {
      controller.setSubtitleVisible(enabled);
      panel.setSubtitleVisible(enabled);
    },
    onAutoSearchChange: (enabled) => void handleAutoSearchChange(enabled),
    onUploadSettingsChange: (patch) => void handleUploadSettingsChange(patch),
    onShortcutChange: (enabled) => void handleShortcutChange(enabled),
    onClearCache: () => handleClearCache(),
    onDeleteSubtitle: (id) => handleDeleteSubtitle(id),
    onCleanupCache: () => void handleCleanupCache(),
    onDeduplicateCache: () => void handleDeduplicateCache(),
    onExportAll: () => void handleExportAll(),
    onExportSubtitle: (record) => void handleExportSubtitle(record),
    onExportSubtitles: (records) => void handleExportSubtitles(records),
    onRefreshSync: () => void handleRefreshSync(),
    onClearRemoteSync: () => void handleClearRemoteSync(),
    onPositioningChange: (enabled) => handlePositioningChange(enabled),
    onCheckProviders: () => void handleCheckProviders(),
    onBackfillSources: () => void handleBackfillSources(),
    onProviderToggle: (providerId, enabled) => void handleProviderToggle(providerId, enabled),
    onReuseSameCodeSubtitle: (record) => void handleReuseSameCodeSubtitle(record),
    onAvsubAccountSave: (username, password) => handleAvsubAccountSave(username, password),
    getAvsubAuthState: () => avSubProvider.getAuthStatus(),
  });

  let lastAutoSearchKey = "";
  let autoSearchGeneration = 0;
  /** 每次真正切换文件都会自增；用于丢弃跨视频的旧搜索响应（即使又切回同一视频）。 */
  let searchEpoch = 0;
  let currentSettings = settings;
  /** 当前面板代表的具体文件；用于区分「同一视频身份补全」与「真的切换了视频」。 */
  let lastVideoToken = "";
  /** 用户为该视频手动修正的番号；切换视频时清空，不继承。 */
  let currentManualCode = "";
  let manualCodeLoadedFor = "";
  /** 当前视频本地缓存 ID，用于过滤远程索引中的重复项。 */
  let localSubtitleIds = new Set<string>();
  /** 已经尝试过跨播放域名恢复的文件，避免身份补全时重复下载。 */
  let lastRemoteRestoreToken = "";
  /** 当前搜索的 AbortController；切换视频/发起新搜索时取消旧请求。 */
  let activeSearchAbort: AbortController | null = null;
  let searchRequestId = 0;
  /** 所有在途下载；切换视频时统一取消，避免下载完成后挂到新视频上。 */
  const activeDownloads = new Set<AbortController>();
  /** 在途的 115 自动上传任务 key，避免重复点击「使用」并发上传同一文件。 */
  const activeUploads = new Set<string>();

  function beginDownload(): AbortController {
    const controller = new AbortController();
    activeDownloads.add(controller);
    return controller;
  }

  function endDownload(controller: AbortController): void {
    activeDownloads.delete(controller);
  }

  function abortActiveRequests(): void {
    activeSearchAbort?.abort();
    activeSearchAbort = null;
    for (const controller of activeDownloads) controller.abort();
    activeDownloads.clear();
  }

  /** 用户可见的错误统一走非阻塞 toast，避免 alert 阻断播放器与键盘操作。 */
  function showWarning(message: string): void {
    panel.showToast(message, "warn");
  }

  /** 读取当前 115 播放页 URL 里的数字文件 ID（fid）；非 115.com 页面返回 null。 */
  function current115VideoFid(): string | null {
    try {
      const url = new URL(window.location.href);
      if (url.hostname !== "115.com" && !url.hostname.endsWith(".115.com")) return null;
      const fid = url.searchParams.get("fid");
      return fid && /^\d+$/.test(fid) ? fid : null;
    } catch {
      return null;
    }
  }

  function is115PlayerHost(): boolean {
    try {
      const hostname = new URL(window.location.href).hostname;
      return hostname === "115.com" || hostname.endsWith(".115.com");
    } catch {
      return false;
    }
  }

  /**
   * 用户显式选用字幕（在线结果「使用」/ 已缓存「使用」/ 同番号「复用」）后的自动上传。
   *
   * 只在设置开启且当前页是 115.com 播放页时触发；上传失败只给出非阻塞提示，
   * 不影响字幕已经生效；切换视频不会把旧视频的字幕传到新目录（fid 在点击时捕获）。
   */
  async function maybeAutoUploadSubtitle(
      record: SubtitleRecord,
      identity: VideoIdentity | null,
  ): Promise<void> {
    if (!currentSettings.upload.enabled) return;
    // 旧版 115vod 播放页没有 115.com 的 fid 与登录态接口，直接跳过。
    if (!identity || !is115PlayerHost()) return;
    const fid = current115VideoFid();
    if (!fid) {
      panel.showToast("自动上传跳过：无法识别当前视频文件 ID", "warn");
      return;
    }

    const code = normalizeSubtitleCode(currentManualCode || record.code || identity.code || "");
    const uploadAllSameCode = currentSettings.upload.uploadAllSameCode;
    const fileName = subtitleExportFileName(record);
    const taskKey = `${fid}|${fileName}|${uploadAllSameCode ? "all" : "current"}|${code}`;
    if (activeUploads.has(taskKey)) return;
    activeUploads.add(taskKey);

    panel.showToast("正在上传字幕到 115…");
    try {
      const bytes = await record.rawBlob.arrayBuffer();
      const summary = await uploadSubtitleTo115({
        fid,
        fileName,
        bytes,
        code: code || undefined,
        uploadAllSameCode,
      });
      const uploaded = summary.results.filter((item) => item.status === "uploaded");
      const existing = summary.results.filter((item) => item.status === "exists");
      const failed = summary.results.filter((item) => item.status === "failed");
      if (failed.length > 0) {
        logger.warn(
            `自动上传字幕部分失败：${failed
                .map((item) => `${item.target.name}: ${item.error ?? "未知错误"}`)
                .join("；")}`,
        );
      }
      if (summary.searchError) {
        logger.warn(`同番号目录搜索失败：${summary.searchError}`);
      }

      let message = "";
      let tone: "success" | "warn" = "success";
      const notes: string[] = [];
      if (summary.searchError) notes.push("同番号目录搜索失败，仅上传当前目录");
      else if (uploadAllSameCode && !code) notes.push("未识别番号，仅上传当前目录");

      if (uploaded.length > 0) {
        message = uploaded.length === 1
            ? `已上传字幕到 115：${uploaded[0].target.name}`
            : `已上传字幕到 ${uploaded.length} 个 115 目录`;
        if (failed.length > 0) {
          message += `，${failed.length} 个目录失败`;
          tone = "warn";
        }
        if (notes.length > 0) {
          message += `（${notes.join("；")}）`;
          tone = "warn";
        }
      } else if (failed.length > 0) {
        message = `自动上传字幕失败：${failed[0].error ?? "未知错误"}`;
        tone = "warn";
      } else if (existing.length > 0) {
        message = "115 目录中已有同名字幕，跳过上传";
        if (notes.length > 0) {
          message += `（${notes.join("；")}）`;
          tone = "warn";
        }
      }

      if (message) panel.showToast(message, tone);
      logger.info(
          `自动上传字幕完成：上传 ${uploaded.length}，已存在 ${existing.length}，失败 ${failed.length}`,
      );
    } catch (e) {
      const message = isSubtitleError(e) ? e.message : "自动上传字幕失败";
      panel.showToast(message, "warn");
      logger.warn("自动上传字幕失败", e);
    } finally {
      activeUploads.delete(taskKey);
    }
  }

  /**
   * 下载文件名可能没有扩展名（例如在线来源标题），此时回退到搜索结果声明的格式。
   * 解析失败仍会由 parseSubtitle 返回明确错误，不会把未知内容静默当成 SRT。
   */
  function resolveDownloadFormat(fileName: string, fallback?: SubtitleFormat): SubtitleFormat {
    const detected = detectFormat(fileName);
    if (detected !== "unknown") return detected;
    return fallback && fallback !== "unknown" ? fallback : "unknown";
  }

  /** 视频文件身份 token：优先 115 文件 ID，缺失时退回 videoKey。 */
  function identityToken(identity: VideoIdentity | null): string {
    if (!identity) return "";
    return identity.fileId ? `id:${identity.fileId}` : identity.videoKey;
  }

  /** 把本地缓存索引写入 GM 存储，供另一个 115 播放域名读取。 */
  let publishTimer: number | null = null;
  let lastCacheCheckAt = 0;

  function publishMetadata(): void {
    // 连续操作（保存、选中、替换）合并成一次发布，避免重复扫描缓存和写 GM。
    if (publishTimer !== null) window.clearTimeout(publishTimer);
    publishTimer = window.setTimeout(() => {
      publishTimer = null;
      void metadataSync.publish();
    }, 300);
  }

  async function publishMetadataNow(): Promise<void> {
    if (publishTimer !== null) {
      window.clearTimeout(publishTimer);
      publishTimer = null;
    }
    await metadataSync.publish();
  }

  const controller = new PlayerController(adapter, {
    onVideoChange: (identity) => {
      autoSearchGeneration++;
      const token = identityToken(identity);
      if (token !== lastVideoToken) {
        lastVideoToken = token;
        lastAutoSearchKey = "";
        lastRemoteRestoreToken = "";
        currentManualCode = "";
        manualCodeLoadedFor = "";
        searchEpoch++;
        abortActiveRequests();
        controller.setPositioningMode(false);
        panel.setPositioning(false);
        // 上一个视频的在线结果不能带到新视频；即使旧请求还没结束，
        // handleSearch 的过期检查也会丢弃它后续的进度和结果。
        panel.setProgress(null);
      }
      panel.setIdentity(identity);
      if (currentManualCode) {
        panel.setIdentity({...identity, code: currentManualCode, source: "manual"});
      }
      void refreshCacheList();
      void loadManualCode(identity);
      // 自动搜索不在这里触发：必须等缓存恢复流程结束，
      // 否则「先恢复缓存 → 没有缓存才搜索」会变成每次进视频都先搜一遍。
    },
    onPlayerContextAttached: (ctx) => {
      panel.mountPlayerControls(ctx.playerRoot);
      panel.setSubtitleVisible(controller.getSubtitleVisible());
    },
    onSubtitleLoaded: (title, subtitleId) => {
      panel.setCurrentSubtitle(title, subtitleId);
      void refreshCacheList();
    },
    onSubtitleCleared: () => {
      panel.setCurrentSubtitle(null);
    },
    onCacheRestoreSettled: (identity, restored) => {
      if (!restored) void handleCacheMiss(identity);
    },
    resolveCachedSubtitle: (record) => ensureCurrentParser(record),
    onOverlayUnsupported: (reason) => {
      panel.showToast(`${reason}；请退出全屏或使用网页全屏`, "warn");
    },
    onPositionChange: (xPercent, yPercent) => {
      void handleStyleChange({
        xPercent: Math.round(xPercent * 10) / 10,
        yPercent: Math.round(yPercent * 10) / 10,
      }).then(() => panel.setSettings(currentSettings, true));
    },
  });

  controller.setSettings(settings);
  panel.setSettings(settings);
  panel.setSubtitleVisible(controller.getSubtitleVisible());
  panel.mount();
  controller.start();
  void refreshCacheList();
  publishMetadata();

  // 跨播放域名索引没有实时事件；面板打开时每 15s 轻量读取一次 GM。
  let syncWatchTimer: number | null = null;
  metadataSync.watch(() => {
    if (!panel.isOpen()) return;
    if (syncWatchTimer !== null) window.clearTimeout(syncWatchTimer);
    syncWatchTimer = window.setTimeout(() => {
      syncWatchTimer = null;
      refreshRemoteCache();
    }, 150);
  });
  window.setInterval(() => {
    if (document.visibilityState === "visible" && panel.isOpen()) refreshRemoteCache();
  }, 15000);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && panel.isOpen()) refreshRemoteCache();
  });

  /**
   * 统一的「使用字幕」入口。
   *
   * 字幕生效 ≠ 立刻看得见：如果用户正好暂停在两条字幕之间，overlay 会是空的。
   * 这里在应用后检查当前时间点是否命中 Cue，并用 toast 明确告知，
   * 避免用户误以为「点击使用没反应」。
   */
  function applySubtitle(
      title: string,
      subtitleId: string | null,
      cues: SubtitleCue[],
      note?: string,
      selectedResult?: SubtitleSearchResult | null,
  ): void {
    controller.selectSubtitle(subtitleId, cues);
    controller.setSubtitleVisible(true);
    panel.setSubtitleVisible(true);
    panel.setCurrentSubtitle(title, subtitleId);
    // 标记在线搜索结果高亮：只有由在线结果触发的应用才传 selectedResult，
    // 本地导入 / 自动恢复传 null 会清掉旧高亮。
    panel.setActiveResult(selectedResult ?? null);
    logger.info(`应用字幕：${title}（${cues.length} 条）`);

    const activeCount = controller.getActiveCueCount();
    const hasCueNow = activeCount > 0;
    const suffix = note ? `（${note}）` : "";
    panel.showToast(
      hasCueNow
          ? `已使用：${title}${suffix}`
          : `已使用：${title}${suffix}（当前时间点没有字幕，拖动进度条查看）`,
      hasCueNow ? "success" : "warn",
    );
  }

  /**
   * 缓存记录升级：
   * 1. 旧 ASS/SSA 记录先转换为 VTT，并替换 rawBlob/format/title；
   * 2. 其余记录在解析器版本落后时用 rawBlob 重新解析。
   * 解析失败时保留原记录，下一次使用还会再尝试，不会破坏用户数据。
   */
  async function ensureCurrentParser(record: SubtitleRecord): Promise<SubtitleRecord> {
    try {
      if (record.format === "ass" || record.format === "ssa") {
        const bytes = await record.rawBlob.arrayBuffer();
        const source = normalizeSubtitleSource(bytes, record.title, record.format);
        const parsed = parseSubtitle(source.bytes, source.format);
        const updated: SubtitleRecord = {
          ...record,
          title: source.fileName,
          format: source.format,
          rawBlob: new Blob([source.bytes]),
          cues: parsed.cues,
          cueCount: parsed.cues.length,
          encoding: parsed.encoding,
          checksum: await computeChecksum(source.bytes),
          parserVersion: PARSER_VERSION,
        };
        await subtitleRepository.save(updated);
        logger.info(`已将缓存字幕从 ${record.format.toUpperCase()} 转换为 VTT：${record.title}`);
        return updated;
      }

      if (record.parserVersion >= PARSER_VERSION) return record;

      const bytes = await record.rawBlob.arrayBuffer();
      const parsed = parseSubtitle(bytes, record.format, record.encoding);
      const updated: SubtitleRecord = {
        ...record,
        cues: parsed.cues,
        cueCount: parsed.cues.length,
        encoding: parsed.encoding,
        parserVersion: PARSER_VERSION,
      };
      await subtitleRepository.save(updated);
      logger.info(`已按解析器 v${PARSER_VERSION} 重新解析缓存字幕：${record.title}`);
      return updated;
    } catch (e) {
      logger.warn(`升级/重新解析缓存字幕失败，保留原记录：${record.title}`, e);
      return record;
    }
  }

  /**
   * 加载当前视频保存的手动番号。手动值优先于自动识别，但不跨视频继承。
   */
  async function loadManualCode(identity: VideoIdentity): Promise<void> {
    if (!identity.videoKey || manualCodeLoadedFor === identity.videoKey) return;
    manualCodeLoadedFor = identity.videoKey;
    try {
      const record = await subtitleRepository.getVideoRecord(identity.videoKey);
      const current = controller.getCurrentIdentity();
      if (!current || current.videoKey !== identity.videoKey) return;
      if (record?.codeSource === "manual" && record.code) {
        currentManualCode = record.code;
        panel.setIdentity({...current, code: record.code, source: "manual"});
        // 手动番号优先于自动识别，同番号可复用缓存按手动番号重新匹配。
        void refreshCacheList();
      }
    } catch (e) {
      logger.warn("读取手动番号失败", e);
    }
  }

  /** 等身份补全后把手动番号绑定到强 videoKey，避免写到弱 key 上。 */
  async function persistManualCode(identity: VideoIdentity, code: string): Promise<void> {
    const token = identityToken(identity);
    const stable = await waitForStableIdentity(token, 3000);
    if (!stable || identityToken(controller.getCurrentIdentity()) !== token) return;
    try {
      await subtitleRepository.setManualCode(stable.videoKey, code);
      manualCodeLoadedFor = stable.videoKey;
      publishMetadata();
    } catch (e) {
      logger.warn("保存手动番号失败", e);
    }
  }

  /**
   * 显式复用同番号（其他视频文件）已缓存的字幕。
   *
   * 不改变原视频的缓存归属：为当前 videoKey 复制一份带新 id 的记录并选中。
   * 同番号不同文件不会自动共享，必须由用户点击「复用」触发。
   */
  async function handleReuseSameCodeSubtitle(record: SubtitleRecord): Promise<void> {
    const identity = controller.getCurrentIdentity();
    if (!identity) {
      showWarning("未检测到视频");
      return;
    }
    const code = currentManualCode || identity.code || "";
    if (!code || normalizeSubtitleCode(record.code ?? "") !== normalizeSubtitleCode(code)) {
      showWarning("番号已变化，请重新确认同番号缓存");
      void refreshCacheList();
      return;
    }
    const epoch = searchEpoch;
    const token = identityToken(identity);
    try {
      const current = await ensureCurrentParser(record);
      if (epoch !== searchEpoch || identityToken(controller.getCurrentIdentity()) !== token) return;
      const now = Date.now();
      const copy: SubtitleRecord = {
        ...current,
        id: uuid(),
        videoKey: identity.videoKey,
        code,
        createdAt: now,
        lastUsedAt: now,
      };
      await subtitleRepository.save(copy);
      await subtitleRepository.setSelectedForVideo(identity.videoKey, copy.id);
      applySubtitle(copy.title, copy.id, copy.cues, "已复用同番号缓存", copy.sourceResult ?? null);
      void refreshCacheList();
      publishMetadata();
      void enforceCacheLimit();
      void maybeAutoUploadSubtitle(copy, identity);
      logger.info(`复用同番号缓存字幕：${copy.title}`);
    } catch (e) {
      showWarning(isSubtitleError(e) ? e.message : "复用同番号缓存失败");
      logger.error("复用同番号缓存失败", e);
    }
  }

  async function handleManualSearch(code: string): Promise<void> {
    const trimmed = code.trim();
    if (!trimmed) {
      showWarning("请输入番号");
      return;
    }
    const identity = controller.getCurrentIdentity();
    const autoCode = identity?.code ?? "";
    // 只是点“搜索”确认自动识别结果时，不把它误标成手动修正。
    const isManualCorrection = !autoCode || trimmed.toUpperCase() !== autoCode.toUpperCase();
    if (identity && isManualCorrection) {
      currentManualCode = trimmed;
      panel.setIdentity({...identity, code: trimmed, source: "manual"});
      void persistManualCode(identity, trimmed);
      // 手动改番号后，同番号可复用缓存也要跟着换。
      void refreshCacheList();
    }
    lastAutoSearchKey = "";
    // 手动搜索始终重新请求，并跳过来源失败冷却；成功结果会覆盖自动搜索 TTL。
    await handleSearch(trimmed, identity, {cacheResults: true, forceProviders: true});
  }

  /**
   * 使用新字幕后删除同番号旧缓存，保持「一个番号一份字幕」。
   * 替换失败不阻塞新字幕生效，只记录错误。
   */
  async function replaceCachedByCode(code: string, keepId: string): Promise<number> {
    if (!code) return 0;
    try {
      const result = await subtitleRepository.replaceByCode(code, keepId);
      if (result.removed > 0) {
        logger.info(`已替换同番号旧缓存：删除 ${result.removed} 条`);
      }
      return result.removed;
    } catch (e) {
      logger.error("替换同番号旧缓存失败", e);
      return 0;
    }
  }

  async function handleImportFile(file: File): Promise<void> {
    try {
      const { bytes, fileName } = await localFileProvider.fromFile(file);
      const detected = detectFormat(fileName);
      if (detected === "unknown") {
        showWarning("不支持的字幕格式");
        return;
      }
      const source = normalizeSubtitleSource(bytes, fileName, detected);
      const parsed = parseSubtitle(source.bytes, source.format);
      const identity = controller.getCurrentIdentity();
      if (!identity) {
        showWarning("未检测到视频");
        return;
      }

      const checksum = await computeChecksum(source.bytes);
      const duplicate = await subtitleRepository.findByChecksum(identity.videoKey, checksum);
      if (duplicate) {
        const current = await ensureCurrentParser(duplicate);
        await subtitleRepository.setSelectedForVideo(identity.videoKey, current.id);
        applySubtitle(current.title, current.id, current.cues, "缓存命中");
        void refreshCacheList();
        publishMetadata();
        return;
      }
      const record: SubtitleRecord = {
        id: uuid(),
        videoKey: identity.videoKey,
        code: currentManualCode || identity.code || "",
        providerId: "local",
        title: source.fileName,
        format: source.format,
        rawBlob: new Blob([source.bytes]),
        encoding: parsed.encoding,
        cues: parsed.cues,
        cueCount: parsed.cues.length,
        checksum,
        createdAt: Date.now(),
        lastUsedAt: Date.now(),
        parserVersion: PARSER_VERSION,
      };

      await subtitleRepository.save(record);
      const replaced = await replaceCachedByCode(record.code, record.id);
      await subtitleRepository.setSelectedForVideo(identity.videoKey, record.id);
      applySubtitle(
          source.fileName,
          record.id,
          parsed.cues,
          joinNotes(
              replaced > 0 ? `已替换同番号旧缓存 ${replaced} 条` : undefined,
              conversionNote(source),
          ),
      );
      void refreshCacheList();
      publishMetadata();
      void enforceCacheLimit();
      logger.info(`已加载本地字幕：${source.fileName}（${parsed.cues.length} 条）`);
    } catch (e) {
      const msg = isSubtitleError(e) ? e.message : "导入字幕失败";
      showWarning(msg);
      logger.error("导入字幕失败", e);
    }
  }

  /** 当前设置下参与在线搜索的来源 id（排序后用于自动搜索缓存 key）。 */
  function enabledOnlineProviderIds(): string[] {
    return providerManager
        .getEnabledOnline(currentSettings)
        .map((provider) => provider.id)
        .sort();
  }

  async function handleSearch(
      code: string,
      origin: VideoIdentity | null = controller.getCurrentIdentity(),
      options: { cacheResults?: boolean; forceProviders?: boolean } = {},
  ): Promise<SubtitleSearchResult[]> {
    if (!code) {
      showWarning("请输入番号");
      return [];
    }

    // 新搜索会取消旧搜索，避免两个请求同时回填面板。
    activeSearchAbort?.abort();
    const abort = new AbortController();
    activeSearchAbort = abort;
    const requestId = ++searchRequestId;
    // 每次搜索都从「全部」来源开始展示。
    panel.resetSourceFilter();
    // 以本次搜索实际启用的来源集合写入缓存 key，之后切换来源开关不会误用旧结果。
    const providerIds = enabledOnlineProviderIds();

    const identity = origin;
    // 搜索期间用户可能切换视频。用发起时的文件身份和代次做校验，
    // 避免旧视频的进度或结果渲染到新视频面板上（同一视频的时长补全不影响 token）。
    const originEpoch = searchEpoch;
    const originToken = identityToken(identity);
    const stillCurrent = () =>
        requestId === searchRequestId &&
        originEpoch === searchEpoch &&
        identityToken(controller.getCurrentIdentity()) === originToken;
    // 保留最后一次进度：搜索结束时各 Provider 的失败/无结果状态需要继续展示，
    // 之前这里用空对象覆盖，导致错误信息在界面上瞬间消失。
    let latest: SearchProgress = {
      code: code.toUpperCase(),
      providerStates: {},
      results: [],
      done: false,
    };
    try {
      const results = await subtitleSearchEngine.search(
          {
            code,
            normalizedCode: code.toUpperCase(),
            fileName: identity?.originalFileName,
            duration: identity?.duration,
            languagePreferences: currentSettings.preferredLanguages,
            force: options.forceProviders,
            signal: abort.signal,
          },
          currentSettings,
          {
            onProgress: (progress) => {
              latest = progress;
              if (stillCurrent()) panel.setProgress(progress);
            },
          },
      );
      if (stillCurrent()) {
        panel.setProgress({...latest, results, done: true});
        if (options.cacheResults) {
          const key = buildAutoSearchCacheKey({
            code,
            duration: identity?.duration,
            fileName: identity?.originalFileName,
            providerIds,
          });
          const hasFailure = Object.values(latest.providerStates).some(
              (state) => state.status === "error" || state.status === "timeout",
          );
          // 部分来源失败时不写入 TTL，避免在 15 分钟内一直看到不完整结果；
          // 全部成功（包括明确无结果）才缓存。
          if (key && !hasFailure) autoSearchCache.write(key, results);
        }
        return results;
      }
      return [];
    } finally {
      if (activeSearchAbort === abort) activeSearchAbort = null;
    }
  }

  /**
   * 缓存恢复失败后才调用。只搜索并提示，不自动下载/应用任何结果，
   * 避免匹配分不可靠时给用户挂上错误字幕。
   */
  async function handleAutoSearch(): Promise<void> {
    if (!currentSettings.autoSearch) return;
    // 所有在线来源都关闭时不发请求、也不读自动搜索缓存（缓存可能是开启来源时写入的）。
    if (enabledOnlineProviderIds().length === 0) return;

    // 115 的时长/标题通常晚于 video 元素就绪。先等一小段时间让 identity 补全，
    // 避免用弱 videoKey 查不到缓存就误发搜索请求；期间任何视频切换都会作废旧任务。
    const generation = ++autoSearchGeneration;
    const epoch = searchEpoch;
    await new Promise((resolve) => window.setTimeout(resolve, 700));
    if (generation !== autoSearchGeneration || epoch !== searchEpoch) return;
    if (!currentSettings.autoSearch) return;

    let currentIdentity = controller.getCurrentIdentity();
    if (!currentIdentity) return;
    // 手动修正的番号优先于自动识别结果。
    const code = currentManualCode || currentIdentity.code;
    if (!code) return;
    if (code === lastAutoSearchKey) return;

    // 115 切换视频时会先改 URL/标题，video.src 和 metadata 随后才就绪。
    // 这段窗口里 videoKey 可能对应旧视频或缺少时长，因此每 250ms 复查一次缓存，
    // 只有元数据就绪后才允许搜索；超时仍未就绪就放弃本次，等 loadedmetadata
    // 补全身份后由恢复流程重新触发，避免对已有缓存的视频误搜。
    const deadline = Date.now() + 3000;
    for (; ;) {
      if (controller.getCurrentSubtitleId()) return;
      const selected = await subtitleRepository.getSelectedForVideo(currentIdentity.videoKey);
      if (selected || controller.getCurrentSubtitleId()) return;
      if (generation !== autoSearchGeneration || epoch !== searchEpoch) return;
      if (controller.isMediaMetadataReady()) break;
      if (Date.now() >= deadline) return;
      await new Promise((resolve) => window.setTimeout(resolve, 250));
      if (generation !== autoSearchGeneration || epoch !== searchEpoch) return;
      currentIdentity = controller.getCurrentIdentity();
      if (!currentIdentity || (currentManualCode || currentIdentity.code) !== code) return;
    }

    const cacheKey = buildAutoSearchCacheKey({
      code,
      duration: currentIdentity.duration,
      fileName: currentIdentity.originalFileName,
      providerIds: enabledOnlineProviderIds(),
    });
    const cachedResults = autoSearchCache.read(cacheKey);
    if (cachedResults) {
      lastAutoSearchKey = code;
      panel.setProgress({code: code.toUpperCase(), providerStates: {}, results: cachedResults, done: true});
      panel.showToast(
          cachedResults.length > 0
              ? `使用 15 分钟内的自动搜索结果（${cachedResults.length} 条），请在列表中手动选择`
              : "最近一次自动搜索没有结果；可手动修改番号后搜索",
          cachedResults.length > 0 ? "success" : "warn",
      );
      return;
    }

    lastAutoSearchKey = code;
    const results = await handleSearch(code, currentIdentity, {cacheResults: true});
    // 用户在等待期间可能已经切到别的视频，此时只保留列表，不再提示。
    if (identityToken(controller.getCurrentIdentity()) !== identityToken(currentIdentity)) return;
    if (results.length > 0) {
      panel.showToast(`已自动搜索到 ${results.length} 条字幕，请在列表中手动选择`);
    }
  }

  /**
   * 本地缓存未命中后：
   * 1. 其他播放域名有可恢复的选中字幕 → 重新下载并恢复；
   * 2. 否则才进入自动搜索。
   */
  async function handleCacheMiss(identity: VideoIdentity): Promise<void> {
    if (!currentSettings.autoLoadCachedSubtitle) return;
    if (controller.getCurrentSubtitleId()) return;

    const token = identityToken(identity);
    if (token && token === lastRemoteRestoreToken) return;

    const remote = metadataSync.getRemoteForVideo(identity.videoKey, identity.fileId);
    if (!remote.selected) {
      void handleAutoSearch();
      return;
    }

    // 同一个文件只在首次恢复时尝试一次，避免身份补全后重复下载。
    lastRemoteRestoreToken = token;
    const restored = await restoreRemoteSubtitle(remote.selected, identity);
    if (restored) return;
    if (identityToken(controller.getCurrentIdentity()) !== token) return;
    if (controller.getCurrentSubtitleId()) return;
    void handleAutoSearch();
  }

  /**
   * 等待当前视频身份补全（拿到时长且媒体 metadata 就绪）。
   * 跨域恢复可能在 115 还没切换完 video.src 时就开始，若直接用当时的弱 videoKey
   * 落库，会导致缓存记录和当前视频对不上。
   */
  async function waitForStableIdentity(
      token: string,
      timeoutMs = 3000,
      signal?: AbortSignal,
  ): Promise<VideoIdentity | null> {
    const deadline = Date.now() + timeoutMs;
    for (; ;) {
      if (signal?.aborted) return null;
      const current = controller.getCurrentIdentity();
      if (!current || identityToken(current) !== token) return null;
      if (current.duration !== undefined && controller.isMediaMetadataReady()) return current;
      if (Date.now() >= deadline) return current;
      await new Promise((resolve) => window.setTimeout(resolve, 250));
    }
  }

  /**
   * 从另一个播放域名的缓存索引恢复字幕。
   *
   * 只同步了元数据与来源信息，因此必须重新下载；本地导入的字幕没有下载地址，
   * 无法跨域名恢复。
   */
  async function restoreRemoteSubtitle(
      meta: RemoteSubtitleMeta,
      identity: VideoIdentity,
      allowReplace = false,
  ): Promise<boolean> {
    const provider = providerManager.get(meta.providerId);
    const providerEnabled = currentSettings.providers[meta.providerId]?.enabled ?? true;
    if (!provider || !providerEnabled || !meta.sourceResult) return false;

    const token = identityToken(identity);
    const epoch = searchEpoch;
    const abort = beginDownload();
    try {
      panel.showToast(`正在从 ${meta.origin} 恢复缓存字幕…`);
      const download = await provider.download(meta.sourceResult, abort.signal);
      if (abort.signal.aborted || epoch !== searchEpoch || identityToken(controller.getCurrentIdentity()) !== token) {
        return false;
      }

      // 等 metadata 补全后再落库，避免把缓存写到只有 fileId 的弱 videoKey 上。
      const latestIdentity = await waitForStableIdentity(token, 3000, abort.signal);
      if (!latestIdentity) return false;
      if (!allowReplace && controller.getCurrentSubtitleId()) return false;

      const detected = resolveDownloadFormat(download.fileName, meta.format);
      if (detected === "unknown") {
        logger.warn(`跨播放域名恢复失败：不支持的字幕格式 ${download.fileName}`);
        return false;
      }
      const source = normalizeSubtitleSource(download.bytes, download.fileName, detected);
      const parsed = parseSubtitle(source.bytes, source.format);
      const checksum = source.convertedFrom ? await computeChecksum(source.bytes) : download.checksum;

      const duplicate = await subtitleRepository.findByChecksum(
          latestIdentity.videoKey,
          checksum,
      );
      if (duplicate) {
        let current = duplicate;
        if (!current.sourceResult && meta.sourceResult) {
          current = {...current, sourceResult: meta.sourceResult};
          await subtitleRepository.save(current);
        }
        current = await ensureCurrentParser(current);
        await subtitleRepository.setSelectedForVideo(latestIdentity.videoKey, current.id);
        applySubtitle(current.title, current.id, current.cues, `已从 ${meta.origin} 恢复`, meta.sourceResult);
        void refreshCacheList();
        publishMetadata();
        return true;
      }

      // 复用另一域名的记录 ID，便于两个域名对同一条字幕保持一致的选中引用。
      // 如果本地已有同 ID 但属于其他视频的记录，则改用新的 ID，避免覆盖。
      const existingById = await subtitleRepository.getById(meta.id);
      const recordId =
          existingById && existingById.videoKey !== latestIdentity.videoKey ? uuid() : meta.id;

      const record: SubtitleRecord = {
        id: recordId,
        videoKey: latestIdentity.videoKey,
        code: currentManualCode || meta.code || latestIdentity.code || "",
        providerId: meta.providerId,
        sourceId: meta.sourceId,
        title: source.convertedFrom ? withVttExtension(meta.title) : meta.title,
        language: meta.language,
        format: source.format,
        rawBlob: new Blob([source.bytes]),
        encoding: parsed.encoding,
        cues: parsed.cues,
        cueCount: parsed.cues.length,
        checksum,
        createdAt: meta.createdAt,
        lastUsedAt: Date.now(),
        parserVersion: PARSER_VERSION,
        sourceResult: meta.sourceResult,
      };

      await subtitleRepository.save(record);
      const replaced = await replaceCachedByCode(record.code, record.id);
      await subtitleRepository.setSelectedForVideo(latestIdentity.videoKey, record.id);
      const note = joinNotes(
          replaced > 0
              ? `已从 ${meta.origin} 恢复，替换 ${replaced} 条旧缓存`
              : `已从 ${meta.origin} 恢复`,
          conversionNote(source),
      );
      applySubtitle(record.title, record.id, parsed.cues, note, meta.sourceResult);
      void refreshCacheList();
      publishMetadata();
      void enforceCacheLimit();
      return true;
    } catch (e) {
      if (!abort.signal.aborted) logger.warn("跨播放域名恢复字幕失败", e);
      return false;
    } finally {
      endDownload(abort);
    }
  }

  /** 面板中手动点击「恢复」。 */
  async function handleRestoreRemote(meta: RemoteSubtitleMeta): Promise<void> {
    const identity = controller.getCurrentIdentity();
    if (!identity) {
      showWarning("未检测到视频");
      return;
    }
    if (!meta.sourceResult) {
      panel.showToast("这条字幕来自本地导入，无法在另一播放域名自动恢复", "warn");
      return;
    }
    const restored = await restoreRemoteSubtitle(meta, identity, true);
    if (!restored && identityToken(controller.getCurrentIdentity()) === identityToken(identity)) {
      panel.showToast("跨播放域名恢复失败，请重试或手动搜索", "warn");
    }
  }

  async function handleSelectResult(result: SubtitleSearchResult): Promise<void> {
    const abort = beginDownload();
    try {
      const provider = providerManager.get(result.providerId);
      if (!provider) {
        showWarning(`未找到字幕来源：${result.providerId}`);
        return;
      }
      const identity = controller.getCurrentIdentity();

      // 同一视频、同一来源、同一 sourceId 已经缓存过，就不再重复下载。
      if (identity) {
        const cached = await subtitleRepository.findBySource(
            identity.videoKey,
            result.providerId,
            result.sourceId,
        );
        if (cached) {
          let current = cached;
          try {
            // 旧版本缓存可能没有来源快照，导致跨播放域名无法恢复。这里只补写
            // 当前在线结果的元数据，不改变 Blob/Cues，也不需要重新下载。
            if (!current.sourceResult) {
              current = {...current, sourceResult: result, lastUsedAt: Date.now()};
              await subtitleRepository.save(current);
            }
            current = await ensureCurrentParser(current);
            await subtitleRepository.setSelectedForVideo(identity.videoKey, current.id);
          } catch (e) {
            logger.warn("更新字幕缓存失败，仍使用已解析内容", e);
          }
          applySubtitle(current.title, current.id, current.cues, "缓存命中，无需重复下载", result);
          void refreshCacheList();
          publishMetadata();
          void maybeAutoUploadSubtitle(current, identity);
          return;
        }
      }

      logger.info(`开始使用在线字幕：${result.providerId}/${result.title}`);
      panel.showToast("正在下载并解析字幕…");
      const download = await provider.download(result, abort.signal);
      const detected = resolveDownloadFormat(download.fileName, result.format);
      if (detected === "unknown") {
        showWarning("暂不支持该字幕格式，当前仅支持 SRT/VTT/ASS/SSA。");
        return;
      }
      const source = normalizeSubtitleSource(download.bytes, download.fileName, detected);
      const parsed = parseSubtitle(source.bytes, source.format);
      const checksum = source.convertedFrom ? await computeChecksum(source.bytes) : download.checksum;
      const title = source.convertedFrom ? withVttExtension(result.title) : result.title;

      if (identity) {
        // 不同来源可能提供内容完全相同的字幕，下载后用 checksum 再判一次。
        const duplicate = await subtitleRepository.findByChecksum(
            identity.videoKey,
            checksum,
        );
        if (duplicate) {
          let current = duplicate;
          try {
            if (!current.sourceResult) {
              current = {...current, sourceResult: result, lastUsedAt: Date.now()};
              await subtitleRepository.save(current);
            }
            current = await ensureCurrentParser(current);
            await subtitleRepository.setSelectedForVideo(identity.videoKey, current.id);
          } catch (e) {
            logger.warn("更新字幕缓存失败，仍使用已解析内容", e);
          }
          applySubtitle(current.title, current.id, current.cues, "内容相同，已复用缓存", result);
          void refreshCacheList();
          publishMetadata();
          void maybeAutoUploadSubtitle(current, identity);
          return;
        }

        const record: SubtitleRecord = {
          id: uuid(),
          videoKey: identity.videoKey,
          code: currentManualCode || result.code || identity.code || "",
          providerId: result.providerId,
          sourceId: result.sourceId,
          title,
          language: result.language,
          format: source.format,
          rawBlob: new Blob([source.bytes]),
          encoding: parsed.encoding,
          cues: parsed.cues,
          cueCount: parsed.cues.length,
          checksum,
          createdAt: Date.now(),
          lastUsedAt: Date.now(),
          parserVersion: PARSER_VERSION,
          sourceResult: result,
        };

        let replaced = 0;
        let cacheFailed = false;
        try {
          await subtitleRepository.save(record);
          replaced = await replaceCachedByCode(record.code, record.id);
          await subtitleRepository.setSelectedForVideo(identity.videoKey, record.id);
        } catch (e) {
          // 字幕已经下载并解析成功；即使 IndexedDB 暂时不可写，也应先显示字幕，
          // 否则用户点击「使用」会看起来毫无效果。
          cacheFailed = true;
          logger.warn("写入字幕缓存失败，但仍应用字幕", e);
        }
        applySubtitle(
            title,
            record.id,
            parsed.cues,
            joinNotes(
                cacheFailed
                    ? "字幕已生效，但缓存写入失败"
                    : replaced > 0 ? `已替换同番号旧缓存 ${replaced} 条` : undefined,
                conversionNote(source),
            ),
            result,
        );
        void refreshCacheList();
        if (!cacheFailed) {
          publishMetadata();
          void enforceCacheLimit();
        }
        void maybeAutoUploadSubtitle(record, identity);
      } else {
        applySubtitle(title, null, parsed.cues, conversionNote(source), result);
        logger.info("已加载字幕但未检测到视频，无法关联缓存");
      }
    } catch (e) {
      if (abort.signal.aborted) return;
      showWarning(isSubtitleError(e) ? e.message : "下载字幕失败");
      logger.error("下载字幕失败", e);
    } finally {
      endDownload(abort);
    }
  }

  async function handlePreviewResult(result: SubtitleSearchResult): Promise<void> {
    const abort = beginDownload();
    try {
      const provider = providerManager.get(result.providerId);
      if (!provider) {
        showWarning(`未找到字幕来源：${result.providerId}`);
        return;
      }
      const download = await provider.download(result, abort.signal);
      const detected = resolveDownloadFormat(download.fileName, result.format);
      if (detected === "unknown") {
        showWarning("暂不支持该字幕格式，当前仅支持 SRT/VTT/ASS/SSA。");
        return;
      }
      const source = normalizeSubtitleSource(download.bytes, download.fileName, detected);
      const parsed = parseSubtitle(source.bytes, source.format);
      // 预览保留时间轴：序号与时间轴同一行，字幕正文另起一行。
      let content = formatCuesWithTimestamps(parsed.cues);
      if (!content.trim()) {
        content = decodeRawSubtitle(source.bytes, parsed.encoding);
      }
      const title = source.convertedFrom ? withVttExtension(result.title) : result.title;
      panel.showPreview(title, limitPreviewText(content.trim() ? content : "（无字幕内容）"));
    } catch (e) {
      if (abort.signal.aborted) return;
      showWarning(isSubtitleError(e) ? e.message : "预览字幕失败");
      logger.error("预览字幕失败", e);
    } finally {
      endDownload(abort);
    }
  }

  async function handleDownloadResult(result: SubtitleSearchResult): Promise<void> {
    const abort = beginDownload();
    try {
      const provider = providerManager.get(result.providerId);
      if (!provider) {
        showWarning(`未找到字幕来源：${result.providerId}`);
        return;
      }
      const download = await provider.download(result, abort.signal);
      const detected = resolveDownloadFormat(download.fileName, result.format);
      let source: NormalizedSubtitleSource;
      try {
        source = normalizeSubtitleSource(download.bytes, download.fileName, detected);
      } catch (e) {
        // 下载是用户显式导出动作：转换失败时退回原始文件，避免什么都拿不到。
        if (detected !== "ass" && detected !== "ssa") throw e;
        logger.warn("ASS/SSA 转换失败，回退下载原始文件", e);
        source = {bytes: download.bytes, fileName: download.fileName, format: detected, convertedFrom: null};
      }
      const blob = new Blob([source.bytes], {type: "text/plain;charset=utf-8"});
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = source.fileName;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      if (source.convertedFrom) panel.showToast(`已将 ${source.convertedFrom.toUpperCase()} 转换为 VTT 下载`);
      logger.info(`已下载字幕：${source.fileName}`);
    } catch (e) {
      if (abort.signal.aborted) return;
      showWarning(isSubtitleError(e) ? e.message : "下载字幕失败");
      logger.error("下载字幕失败", e);
    } finally {
      endDownload(abort);
    }
  }

  async function handleStyleChange(patch: Partial<GlobalSettings["style"]>): Promise<void> {
    const newStyle = { ...currentSettings.style, ...patch };
    currentSettings = await settingsService.update({ style: newStyle });
    controller.setSettings(currentSettings);
    // 更新来自面板自身的滑块：不重建面板，避免拖动被中断。
    panel.setSettings(currentSettings, false);
  }

  async function handleOffsetChange(offsetMs: number): Promise<void> {
    currentSettings = await settingsService.update({
      sync: { ...currentSettings.sync, offsetMs },
    });
    controller.setOffset(offsetMs);
    panel.setSettings(currentSettings, false);
  }

  async function handleAutoSearchChange(enabled: boolean): Promise<void> {
    currentSettings = await settingsService.update({autoSearch: enabled});
    panel.setSettings(currentSettings, false);
    if (enabled) {
      // 用户刚打开开关时，如果当前视频还没有字幕，立即补一次自动搜索。
      lastAutoSearchKey = "";
      void handleAutoSearch();
    }
  }

  async function handleUploadSettingsChange(patch: Partial<UploadSettings>): Promise<void> {
    currentSettings = await settingsService.update({
      upload: {...currentSettings.upload, ...patch},
    });
    panel.setSettings(currentSettings, false);
  }

  async function handleShortcutChange(enabled: boolean): Promise<void> {
    currentSettings = await settingsService.update({
      shortcuts: {...currentSettings.shortcuts, enabled},
    });
    panel.setSettings(currentSettings, false);
  }

  /**
   * 保存/清除 AVSub 账号：持久化到本机设置后同步给 Provider；
   * 账号密码都填写时立即登录验证，两项都留空则回到访客模式。
   */
  async function handleAvsubAccountSave(
      username: string,
      password: string,
  ): Promise<{ok: boolean; message?: string}> {
    const nextUsername = username.trim();
    if (Boolean(nextUsername) !== Boolean(password)) {
      return {ok: false, message: "请同时填写账号和密码；两项都留空表示访客模式"};
    }
    const avsub = nextUsername ? {username: nextUsername, password} : {username: "", password: ""};
    try {
      currentSettings = await settingsService.update({
        accounts: {...currentSettings.accounts, avsub},
      });
    } catch (e) {
      logger.debug("保存 AVSub 账号失败", e);
      return {ok: false, message: "保存账号失败，请检查浏览器存储权限"};
    }
    avSubProvider.setAccount(avsub.username, avsub.password);
    // 按钮已经就地反馈状态，这里只同步设置对象，不重建设置页 DOM。
    panel.setSettings(currentSettings, false);
    if (!nextUsername) {
      return {ok: true, message: "已清除账号，将按访客请求"};
    }
    try {
      await avSubProvider.loginNow();
      return {ok: true, message: `已登录：${nextUsername}`};
    } catch (e) {
      return {ok: false, message: isSubtitleError(e) ? e.message : "AVSub 登录失败"};
    }
  }

  /** 开启/关闭某个字幕来源：持久化到设置，下一次搜索只请求已开启的来源。 */
  async function handleProviderToggle(providerId: string, enabled: boolean): Promise<void> {
    currentSettings = await settingsService.update({
      providers: {
        ...currentSettings.providers,
        [providerId]: {enabled},
      },
    });
    // 面板按钮已经就地更新，这里不整块重建 DOM，避免打断点击焦点。
    panel.setSettings(currentSettings, false);
    logger.debug(`字幕来源 ${providerId} 已${enabled ? "开启" : "关闭"}`);
  }

  /**
   * 选用已缓存的字幕。
   * 与在线结果不同，这里不重新下载，直接复用已解析的 cues。
   */
  async function handleSelectCachedSubtitle(record: SubtitleRecord): Promise<void> {
    try {
      const current = await ensureCurrentParser(record);
      const identity = controller.getCurrentIdentity();
      if (identity) {
        try {
          await subtitleRepository.setSelectedForVideo(identity.videoKey, current.id);
          // 选中的记录如果还是弱 videoKey（历史数据或跨域恢复竞态），顺手归一到当前视频。
          await subtitleRepository.save({
            ...current,
            videoKey: current.videoKey === identity.videoKey ? current.videoKey : identity.videoKey,
            lastUsedAt: Date.now(),
          });
        } catch (e) {
          // 缓存写失败不影响本次播放。
          logger.warn("更新缓存选中状态失败，仍应用字幕", e);
        }
      }
      applySubtitle(current.title, current.id, current.cues, undefined, current.sourceResult ?? null);
      void refreshCacheList();
      publishMetadata();
      void maybeAutoUploadSubtitle(current, identity);
    } catch (e) {
      showWarning(isSubtitleError(e) ? e.message : "加载缓存字幕失败");
      logger.error("加载缓存字幕失败", e);
    }
  }

  async function handleDeduplicateCache(): Promise<void> {
    try {
      const result = await subtitleRepository.deduplicateByCode();

      // 当前播放中的字幕可能正好被合掉。优先切换到去重后保留下来的选中项，
      // 没有可用的保留项时清空，避免 overlay 继续显示已删除的 Cue。
      const currentId = controller.getCurrentSubtitleId();
      if (currentId) {
        const stillExists = await subtitleRepository.getById(currentId);
        if (!stillExists) {
          const identity = controller.getCurrentIdentity();
          const selected = identity
              ? await subtitleRepository.getSelectedForVideo(identity.videoKey)
              : null;
          if (selected) {
            const current = await ensureCurrentParser(selected);
            controller.selectSubtitle(current.id, current.cues);
            controller.setSubtitleVisible(true);
            panel.setSubtitleVisible(true);
            panel.setCurrentSubtitle(current.title, current.id);
          } else {
            controller.clearSubtitle();
            panel.setCurrentSubtitle(null);
          }
        }
      }

      await refreshCacheList();
      publishMetadata();
      panel.showToast(
          result.removed > 0
              ? `去重完成：合并 ${result.groups} 组，删除 ${result.removed} 条重复字幕`
              : "没有需要去重的字幕",
          result.removed > 0 ? "success" : "warn",
      );
      logger.info(`缓存去重完成：删除 ${result.removed} 条`);
    } catch (e) {
      showWarning(isSubtitleError(e) ? e.message : "缓存去重失败");
      logger.error("缓存去重失败", e);
    }
  }

  /** 触发浏览器下载并稍后释放 Object URL。 */
  function triggerDownload(blob: Blob, fileName: string): void {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  /** 单条字幕导出文件名：去掉非法字符，扩展名按缓存中的实际格式统一。 */
  function subtitleExportFileName(record: SubtitleRecord): string {
    const raw = (record.title || record.code || "subtitle").trim();
    // 去掉控制字符（文件名安全）并替换文件系统非法字符，扩展名按缓存实际格式统一。
    const cleaned = [...raw]
        .filter((ch) => ch.charCodeAt(0) >= 0x20 && ch.charCodeAt(0) !== 0x7f)
        .join("");
    const base =
        cleaned
            .replace(/[\\/:*?"<>|]/g, "_")
            .replace(/\.(srt|vtt|ass|ssa)$/i, "")
            .trim() || "subtitle";
    return `${base}.${record.format}`;
  }

  /** 导出单条缓存字幕为原始字幕文件（不打包 ZIP）。 */
  async function handleExportSubtitle(record: SubtitleRecord): Promise<void> {
    try {
      const bytes = await record.rawBlob.arrayBuffer();
      const fileName = subtitleExportFileName(record);
      triggerDownload(new Blob([bytes], {type: "application/octet-stream"}), fileName);
      panel.showToast(`已导出：${fileName}`);
      logger.info(`已导出单条字幕：${record.title}`);
    } catch (e) {
      showWarning("导出字幕失败");
      logger.error("导出单条字幕失败", e);
    }
  }

  /** 将缓存 Tab 中勾选的字幕打包为 ZIP 导出；以数据库最新记录为准，忽略已删除的勾选项。 */
  async function handleExportSubtitles(records: SubtitleRecord[]): Promise<void> {
    try {
      if (records.length === 0) {
        panel.showToast("请先勾选要导出的字幕", "warn");
        return;
      }
      const ids = new Set(records.map((record) => record.id));
      const latest = await subtitleRepository.getAll();
      const picked = latest.filter((record) => ids.has(record.id));
      if (picked.length === 0) {
        panel.showToast("选中的字幕已不在缓存中", "warn");
        void refreshCacheList();
        return;
      }
      const blob = await buildSubtitleZip(picked);
      triggerDownload(blob, "115autosubtitle-selected.zip");
      panel.showToast(`已导出所选 ${picked.length} 条字幕`);
      logger.info(`已导出所选字幕压缩包（${picked.length} 条）`);
    } catch (e) {
      showWarning("导出字幕失败");
      logger.error("导出所选字幕失败", e);
    }
  }

  async function handleExportAll(): Promise<void> {
    try {
      const records = await subtitleRepository.getAll();
      if (records.length === 0) {
        panel.showToast("本地没有可导出的字幕", "warn");
        return;
      }

      const blob = await buildSubtitleZip(records);
      triggerDownload(blob, "115autosubtitle.zip");
      panel.showToast(`已导出 ${records.length} 条字幕`);
      logger.info(`已导出字幕压缩包（${records.length} 条）`);
    } catch (e) {
      showWarning("导出字幕失败");
      logger.error("导出字幕失败", e);
    }
  }

  function handlePositioningChange(enabled: boolean): void {
    controller.setPositioningMode(enabled);
    panel.setPositioning(enabled);
    if (enabled) {
      panel.showToast("拖动字幕到目标位置；按 Esc 或再次点击「完成定位」退出");
    }
  }

  async function handleCheckProviders(): Promise<void> {
    const providers = providerManager.getAll().filter((provider) => provider.id !== "local");
    const checks = await Promise.allSettled(
        providers.map(async (provider) => {
          if (!provider.healthCheck) return {name: provider.name, ok: true, message: "未提供检测"};
          const result = await provider.healthCheck();
          return {name: provider.name, ...result};
        }),
    );
    const failed: string[] = [];
    const passed: string[] = [];
    checks.forEach((check, index) => {
      const fallbackName = providers[index]?.name ?? "未知来源";
      if (check.status === "fulfilled" && check.value.ok) passed.push(check.value.name);
      else {
        const reason = check.status === "fulfilled"
            ? check.value.message ?? "不可用"
            : check.reason instanceof Error ? check.reason.message : "检测失败";
        failed.push(`${fallbackName}：${reason}`);
      }
    });
    panel.showToast(
        failed.length === 0
            ? `来源检测通过：${passed.join("、")}`
            : `可用：${passed.join("、") || "无"}；失败：${failed.join("；")}`,
        failed.length === 0 ? "success" : "warn",
    );
  }

  /**
   * 给当前视频缺 sourceResult 的在线缓存补来源信息。
   *
   * 只匹配 providerId + sourceId 完全一致的在线结果，不按标题猜测；
   * 本地导入记录（providerId=local）没有下载地址，不参与。
   */
  async function handleBackfillSources(): Promise<void> {
    const identity = controller.getCurrentIdentity();
    if (!identity) {
      panel.showToast("未检测到视频", "warn");
      return;
    }
    const code = currentManualCode || identity.code;
    if (!code) {
      panel.showToast("当前视频没有可搜索的番号", "warn");
      return;
    }
    const records = await subtitleRepository.getByVideoKey(identity.videoKey);
    const missing = records.filter(
        (record) => record.providerId !== "local" && record.sourceId && !record.sourceResult,
    );
    if (missing.length === 0) {
      panel.showToast("当前视频没有需要补齐来源信息的缓存", "warn");
      return;
    }

    const results = await handleSearch(code, identity, {forceProviders: true});
    const bySource = new Map(
        results.map((result) => [`${result.providerId}:${result.sourceId}`, result]),
    );
    let filled = 0;
    for (const record of missing) {
      const result = bySource.get(`${record.providerId}:${record.sourceId}`);
      if (!result) continue;
      await subtitleRepository.save({...record, sourceResult: result, lastUsedAt: Date.now()});
      filled++;
    }
    await refreshCacheList();
    if (filled > 0) publishMetadata();
    panel.showToast(
        filled > 0
            ? `已补齐 ${filled} 条字幕的来源信息，可在其他播放域名恢复`
            : "本次搜索结果中没有匹配的来源条目",
        filled > 0 ? "success" : "warn",
    );
  }

  async function handleClearRemoteSync(): Promise<void> {
    try {
      const origins = metadataSync.clearRemoteOrigins();
      await refreshCacheList();
      panel.showToast(
          origins.length > 0
              ? `已清理 ${origins.length} 个其他播放域名的同步索引`
              : "没有可清理的远程同步索引",
          origins.length > 0 ? "success" : "warn",
      );
    } catch (e) {
      logger.error("清理远程同步索引失败", e);
      panel.showToast("清理远程同步索引失败", "warn");
    }
  }

  async function handleRefreshSync(): Promise<void> {
    try {
      await publishMetadataNow();
      await refreshCacheList();
      panel.showToast("已刷新跨播放域名缓存索引");
    } catch (e) {
      logger.error("刷新同步索引失败", e);
      panel.showToast("刷新同步索引失败", "warn");
    }
  }

  async function handleClearCache(): Promise<void> {
    try {
      await subtitleRepository.clearAll();
      controller.clearSubtitle();
      panel.setCurrentSubtitle(null);
      void refreshCacheList();
      publishMetadata();
      panel.showToast("已清空所有字幕缓存");
    } catch (e) {
      logger.error("清空缓存失败", e);
      panel.showToast("清空缓存失败", "warn");
    }
  }

  async function handleDeleteSubtitle(id: string): Promise<void> {
    await subtitleRepository.delete(id);
    if (controller.getCurrentSubtitleId() === id) {
      controller.clearSubtitle();
      panel.setCurrentSubtitle(null);
    }
    void refreshCacheList();
    publishMetadata();
  }

  function formatByteSize(bytes: number): string {
    if (bytes < 1024) return `${bytes}B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
  }

  function protectedSubtitleIds(): string[] {
    const current = controller.getCurrentSubtitleId();
    return current ? [current] : [];
  }

  async function handleCleanupCache(): Promise<void> {
    try {
      const result = await subtitleRepository.cleanup({
        maxBytes: 0,
        olderThanDays: currentSettings.cache.cleanupAfterDays,
        protectIds: protectedSubtitleIds(),
      });
      lastCacheCheckAt = Date.now();
      if (result.removed > 0) {
        await refreshCacheList();
        publishMetadata();
        panel.showToast(`清理完成：删除 ${result.removed} 条，释放 ${formatByteSize(result.freedBytes)}`);
      } else {
        panel.showToast("没有可清理的未使用缓存", "warn");
      }
    } catch (e) {
      logger.error("清理缓存失败", e);
      panel.showToast("清理缓存失败", "warn");
    }
  }

  /** 超出容量上限时按最近使用时间自动清理，当前播放字幕受保护。 */
  async function enforceCacheLimit(force = false): Promise<void> {
    const now = Date.now();
    if (!force && now - lastCacheCheckAt < 60_000) return;
    lastCacheCheckAt = now;
    try {
      const result = await subtitleRepository.cleanup({
        maxBytes: currentSettings.cache.maxBytes,
        olderThanDays: 0,
        protectIds: protectedSubtitleIds(),
      });
      if (result.removed > 0) {
        await refreshCacheList();
        publishMetadata();
        panel.showToast(
            `缓存超出上限，已自动清理 ${result.removed} 条旧字幕，释放 ${formatByteSize(result.freedBytes)}`,
            "warn",
        );
      }
    } catch (e) {
      logger.warn("自动清理缓存失败", e);
    }
  }

  async function refreshCacheList(): Promise<void> {
    const all = await subtitleRepository.getAll();
    const bytes = all.reduce((sum, record) => sum + record.rawBlob.size, 0);
    panel.setCacheSummary({count: all.length, bytes});
    // 缓存 Tab 的完整列表不依赖当前视频身份：任何页面都能查看/导出/删除全部缓存。
    panel.setAllCachedSubtitles(all);

    const identity = controller.getCurrentIdentity();
    if (!identity) {
      localSubtitleIds = new Set();
      panel.setCachedSubtitles([]);
      panel.setSameCodeSubtitles([]);
      refreshRemoteCache();
      return;
    }

    const local = all.filter(
        (record) =>
            record.videoKey === identity.videoKey ||
            (identity.fileId !== undefined &&
                fileIdFromVideoKey(record.videoKey) === identity.fileId),
    );
    panel.setCachedSubtitles(local);

    // 同番号但不属于当前文件（也不是同一 fileId 的别名 key）的缓存：仅作为显式「复用」候选，
    // 绝不自动应用。当前视频已经选中字幕时不再提示。
    const localIds = new Set(local.map((record) => record.id));
    const code = normalizeSubtitleCode(currentManualCode || identity.code || "");
    const sameCode: SubtitleRecord[] = [];
    if (code && !controller.getCurrentSubtitleId()) {
      const seen = new Set<string>();
      const sorted = all
          .filter((record) => !localIds.has(record.id) && normalizeSubtitleCode(record.code ?? "") === code)
          .sort(
              (a, b) =>
                  Math.max(b.lastUsedAt ?? 0, b.createdAt ?? 0) -
                  Math.max(a.lastUsedAt ?? 0, a.createdAt ?? 0),
          );
      for (const record of sorted) {
        // 内容相同的记录只留最近使用的一条，避免同一字幕多次转存后刷屏。
        const fingerprint = record.checksum ?? record.id;
        if (seen.has(fingerprint)) continue;
        seen.add(fingerprint);
        sameCode.push(record);
      }
    }
    panel.setSameCodeSubtitles(sameCode);

    // 同一条字幕可能在两个域名都缓存过（恢复后会复用 ID），按 ID 去重，
    // 避免本地列表和「其他播放域名」列表重复出现。
    localSubtitleIds = new Set(local.map((record) => record.id));

    refreshRemoteCache();
  }

  /**
   * 只刷新 GM 中的远程索引，不重新读取 IndexedDB。
   * 面板打开时定时调用，作为跨播放域名的轻量“准实时”同步。
   */
  function refreshRemoteCache(): void {
    panel.setRemoteSummary(metadataSync.getRemoteSummary());
    const identity = controller.getCurrentIdentity();
    if (!identity) {
      panel.setRemoteSubtitles([]);
      return;
    }
    const remote = metadataSync.getRemoteForVideo(identity.videoKey, identity.fileId);
    panel.setRemoteSubtitles(remote.subtitles.filter((item) => !localSubtitleIds.has(item.id)));
  }
}