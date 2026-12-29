import type {VideoIdentity} from "../identity/video-identity";
import type {SubtitleProvider, SubtitleSearchResult} from "../providers/provider";
import type {AvsubAuthStatus} from "../providers/avsub-provider";
import {providerManager, type ProviderState, type SearchProgress} from "../search/provider-manager";
import {filterResultsByCode} from "../search/code-title-filter";
import type {GlobalSettings, SubtitleStyleSettings, UploadSettings} from "../settings/settings-service";
import {findFontPreset, FONT_PRESETS, normalizeFontFamily} from "../settings/font-presets";
import type {SubtitleRecord} from "../storage/database";
import type {RemoteCacheSummary, RemoteSubtitleMeta} from "../storage/metadata-sync";
import {throttle} from "../utils/debounce";
import {logger} from "../utils/logger";
import {decodeRawSubtitle, formatCuesWithTimestamps, limitPreviewText,} from "../subtitle/preview";
import {buildSubtitleCss} from "../renderer/subtitle-css";

export interface PanelCallbacks {
  onImportFile: (file: File) => void;
  onSearch: (code: string) => void;
  onSelectResult: (result: SubtitleSearchResult) => void;
  onPreviewResult: (result: SubtitleSearchResult) => void;
  onDownloadResult: (result: SubtitleSearchResult) => void;
  onSelectCachedSubtitle: (record: SubtitleRecord) => void;
  onRestoreRemote: (meta: RemoteSubtitleMeta) => void;
  onStyleChange: (style: Partial<SubtitleStyleSettings>) => void;
  onOffsetChange: (offsetMs: number) => void;
  onToggleSubtitle: (enabled: boolean) => void;
  onAutoSearchChange: (enabled: boolean) => void;
  onUploadSettingsChange: (patch: Partial<UploadSettings>) => void;
  onShortcutChange: (enabled: boolean) => void;
  onClearCache: () => void;
  onDeleteSubtitle: (id: string) => void;
  onCleanupCache: () => void;
  onDeduplicateCache: () => void;
  onExportAll: () => void;
  /** 导出单条缓存字幕为原始字幕文件。 */
  onExportSubtitle: (record: SubtitleRecord) => void;
  /** 将勾选的多条缓存字幕打包为 ZIP。 */
  onExportSubtitles: (records: SubtitleRecord[]) => void;
  onRefreshSync: () => void;
  onClearRemoteSync: () => void;
  onPositioningChange: (enabled: boolean) => void;
  onCheckProviders: () => void;
  onBackfillSources: () => void;
  onProviderToggle: (providerId: string, enabled: boolean) => void;
  /** 显式复用同番号（其他视频文件）已缓存的字幕。 */
  onReuseSameCodeSubtitle: (record: SubtitleRecord) => void;
  /** 保存或清除 AVSub 账号；账号密码都填写时会立即登录验证。 */
  onAvsubAccountSave: (
    username: string,
    password: string,
  ) => Promise<{ ok: boolean; message?: string }>;
  getAvsubAuthState: () => AvsubAuthStatus;
}

type PanelTab = "subs" | "style" | "settings" | "cache";

/**
 * 顶层 Tab 按「使用频率」划分（2026-12 重排；缓存与设置已互换位置）：
 * - 字幕：当前视频相关的搜索、结果、本视频已缓存字幕（最高频）；
 * - 外观：所有影响字幕显示效果与同步的设置；
 * - 缓存：缓存概况、缓存字幕管理入口与维护操作（全部缓存列表在独立侧边窗口）；
 * - 设置：全局低频配置（字幕来源、AVSub 账号、搜索、快捷键）与跨播放域名同步。
 */
/**
 * 外观页实时预览的缩小比例：预览框按 320px 宽渲染，相当于把 800px 宽的视频等比缩小。
 * 与尺寸相关的属性（字号、描边、阴影、内边距）都会乘上这个系数，保持比例一致。
 */
const STYLE_PREVIEW_SCALE = 0.4;
const STYLE_PREVIEW_SAMPLE = "这是一行中文字幕预览\n第二行：拖动下方滑块查看效果";
/** 缓存字幕管理窗口每页条数。 */
const CACHE_PAGE_SIZE = 20;

const TABS: Array<{ id: PanelTab; label: string }> = [
  { id: "subs", label: "字幕" },
  { id: "style", label: "外观" },
  { id: "cache", label: "缓存" },
  { id: "settings", label: "设置" },
];

const PANEL_CSS = `
  :host {
    all: initial;
    --ink-0: #15171a;
    --ink-1: #1b1e22;
    --ink-2: #23272d;
    --ink-3: #2c3138;
    --rule: rgba(255, 255, 255, 0.07);
    --rule-strong: rgba(255, 255, 255, 0.14);
    --text-1: #ece9e4;
    --text-2: #9aa0a8;
    --text-3: #676e77;
    --amber: #e0a458;
    --amber-dim: rgba(224, 164, 88, 0.13);
    --amber-line: rgba(224, 164, 88, 0.42);
    --sage: #8daf83;
    --sage-dim: rgba(141, 175, 131, 0.13);
    --brick: #d07a6e;
    --brick-dim: rgba(208, 122, 110, 0.13);
    --font: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", sans-serif;
  }
  * { box-sizing: border-box; }
  .panel {
    position: fixed; display: none; flex-direction: column;
    width: min(400px, calc(100vw - 16px)); max-height: min(64vh, 640px);
    background: var(--ink-0); color: var(--text-1);
    border: 1px solid var(--rule-strong); border-radius: 10px;
    box-shadow: 0 18px 48px rgba(0, 0, 0, .5), 0 2px 6px rgba(0, 0, 0, .35);
    font: 13px/1.55 var(--font);
    color-scheme: dark;
    overflow: hidden;
    -webkit-font-smoothing: antialiased;
  }
  .panel.open { display: flex; }
  .header { display: flex; align-items: center; gap: 10px; padding: 12px 14px 10px; }
  .title { flex: 1; display: flex; align-items: center; gap: 8px; font-size: 13px; font-weight: 600; letter-spacing: .02em; }
  .title::before { content: ""; width: 6px; height: 6px; border-radius: 2px; background: var(--amber); }
  .pill {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 3px 10px 3px 8px; border: 1px solid var(--rule); border-radius: 999px;
    background: transparent; color: var(--text-2);
    font: 11px/1.5 var(--font); cursor: pointer;
    transition: color .15s, border-color .15s, background .15s;
  }
  .pill::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: var(--text-3); }
  .pill.on { color: var(--text-1); border-color: var(--rule-strong); }
  .pill.on::before { background: var(--amber); }
  .pill.off::before { background: transparent; box-shadow: inset 0 0 0 1px var(--text-3); }
  .pill:hover { background: var(--ink-1); }
  .close {
    display: inline-flex; align-items: center; justify-content: center;
    width: 24px; height: 24px; padding: 0; border: none; border-radius: 5px;
    background: none; color: var(--text-3); font: 17px/1 var(--font); cursor: pointer;
    transition: color .15s, background .15s;
  }
  .close:hover { color: var(--text-1); background: var(--ink-2); }
  .tabs { display: flex; gap: 22px; padding: 0 14px; border-bottom: 1px solid var(--rule); }
  .tab {
    position: relative; flex: none; padding: 6px 0 9px;
    background: none; border: none; color: var(--text-3);
    font: 12.5px/1.4 var(--font); letter-spacing: .02em; cursor: pointer;
    transition: color .15s;
  }
  .tab:hover { color: var(--text-2); }
  .tab.active { color: var(--text-1); }
  .tab.active::after {
    content: ""; position: absolute; left: 0; right: 0; bottom: -1px; height: 2px;
    border-radius: 1px 1px 0 0; background: var(--amber);
  }
  .body {
    flex: 1; padding: 14px 14px 16px; overflow-y: auto; overscroll-behavior: contain;
    scrollbar-width: thin; scrollbar-color: rgba(255, 255, 255, .16) transparent;
  }
  .body::-webkit-scrollbar { width: 8px; }
  .body::-webkit-scrollbar-track { background: transparent; }
  .body::-webkit-scrollbar-thumb { background: rgba(255, 255, 255, .13); border-radius: 4px; border: 2px solid var(--ink-0); }
  .section { margin-bottom: 18px; }
  .section:last-child { margin-bottom: 0; }
  .section-title {
    display: flex; align-items: center; justify-content: space-between;
    margin-bottom: 8px; font-size: 11px; font-weight: 600; letter-spacing: .06em;
    color: var(--text-3);
  }
  .remote-group { margin-top: 12px; }
  .remote-summary {
    display: flex; align-items: center; gap: 6px; padding: 4px 0;
    list-style: none; cursor: pointer; user-select: none;
    font-size: 11px; font-weight: 600; letter-spacing: .06em; color: var(--text-3);
    transition: color .15s;
  }
  .remote-summary::-webkit-details-marker { display: none; }
  .remote-summary::before {
    content: "▸"; display: inline-block; font-size: 10px; line-height: 1;
    transition: transform .12s;
  }
  .remote-group[open] .remote-summary::before { transform: rotate(90deg); }
  .remote-summary:hover { color: var(--text-2); }
  .remote-summary:focus-visible { outline: 2px solid var(--amber); outline-offset: 2px; }
  .remote-group > .info { margin-top: 6px; }
  .cache-toolbar { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }
  .cache-select-all {
    display: flex; align-items: center; gap: 6px; flex: 1; min-width: 0;
    font-size: 12px; color: var(--text-2); cursor: pointer; user-select: none;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .cache-check {
    -webkit-appearance: none; appearance: none; position: relative;
    width: 14px; height: 14px; margin: 0; flex: 0 0 14px;
    background: var(--ink-1); border: 1px solid var(--rule-strong); border-radius: 4px;
    cursor: pointer; transition: background .12s, border-color .12s;
  }
  .cache-check:hover { border-color: var(--amber-line); }
  .cache-check:checked { background: var(--amber); border-color: var(--amber); }
  .cache-check:checked::after {
    content: ""; position: absolute; left: 4px; top: 1px;
    width: 4px; height: 8px; border: solid #1c1509; border-width: 0 1.5px 1.5px 0;
    transform: rotate(45deg);
  }
  .cache-check:focus-visible { outline: 2px solid var(--amber); outline-offset: 2px; }
  .cache-check:indeterminate { background: var(--amber-dim); border-color: var(--amber); }
  .cache-check:indeterminate::after {
    content: ""; position: absolute; left: 2.5px; top: 5px; width: 7px; height: 1.5px;
    background: var(--amber);
  }
  .cache-result { padding-left: 6px; padding-right: 4px; }
  .cache-result .result-title-wrap { max-width: 42%; }
  .cache-result .result-meta { padding-left: 22px; }
  /* 缓存字幕管理：紧挨主面板弹出的独立侧边窗口，列表独立滚动，搜索框与分页固定在上下。 */
  .cache-drawer {
    position: fixed; display: none; flex-direction: column;
    width: min(440px, calc(100vw - 16px)); max-height: min(64vh, 640px);
    background: var(--ink-0); color: var(--text-1);
    border: 1px solid var(--rule-strong); border-radius: 10px;
    box-shadow: 0 18px 48px rgba(0, 0, 0, .5), 0 2px 6px rgba(0, 0, 0, .35);
    font: 13px/1.55 var(--font);
    color-scheme: dark;
    overflow: hidden;
    -webkit-font-smoothing: antialiased;
  }
  .cache-drawer.open { display: flex; }
  .cache-search-row { display: flex; align-items: center; gap: 8px; padding: 0 14px 10px; }
  .cache-search-row .input { flex: 1; }
  .cache-drawer-content {
    display: flex; flex-direction: column; flex: 1; min-height: 0;
    padding: 0 14px 12px;
  }
  .cache-drawer-info { margin-bottom: 8px; }
  .cache-drawer-list {
    flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain;
    scrollbar-width: thin; scrollbar-color: rgba(255, 255, 255, .16) transparent;
  }
  .cache-drawer-list::-webkit-scrollbar { width: 8px; }
  .cache-drawer-list::-webkit-scrollbar-track { background: transparent; }
  .cache-drawer-list::-webkit-scrollbar-thumb { background: rgba(255, 255, 255, .13); border-radius: 4px; border: 2px solid var(--ink-0); }
  .cache-drawer .cache-result .result-title-wrap { max-width: 52%; }
  .cache-drawer-pagination {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    margin-top: 6px; padding-top: 10px; border-top: 1px solid var(--rule);
  }
  .cache-page-info { font-size: 12px; color: var(--text-2); font-variant-numeric: tabular-nums; }
  .source-tabs { display: flex; flex-wrap: wrap; gap: 2px 18px; margin: -2px 0 10px; }
  .source-tab {
    position: relative; flex: none; padding: 3px 0 6px;
    background: none; border: none; color: var(--text-3);
    font: 12px/1.4 var(--font); cursor: pointer; font-variant-numeric: tabular-nums;
    transition: color .15s;
  }
  .source-tab:hover { color: var(--text-2); }
  .source-tab.active { color: var(--text-1); font-weight: 500; }
  .source-tab.active::after {
    content: ""; position: absolute; left: 0; right: 0; bottom: 0; height: 1.5px;
    border-radius: 1px; background: var(--amber);
  }
  .source-tab .source-count { margin-left: 2px; color: var(--text-3); font-weight: 400; }
  .source-tab.active .source-count { color: var(--amber); }
  .info {
    padding: 8px 10px; margin-bottom: 8px; border-radius: 7px;
    background: var(--ink-1); font-size: 12px; line-height: 1.65;
    color: var(--text-2); word-break: break-all;
  }
  .info b { color: var(--text-1); font-weight: 500; }
  .row { display: flex; gap: 8px; align-items: center; }
  .row + .row { margin-top: 8px; }
  .field-label { flex: 0 0 auto; min-width: 62px; white-space: nowrap; font-size: 12px; color: var(--text-2); }
  .value {
    flex: 0 0 58px; text-align: right; font-size: 12px; color: var(--text-2);
    font-variant-numeric: tabular-nums;
  }
  .slider {
    -webkit-appearance: none; appearance: none;
    flex: 1; min-width: 0; height: 18px; margin: 0;
    background: transparent; cursor: pointer;
  }
  .slider::-webkit-slider-runnable-track { height: 3px; border-radius: 2px; background: rgba(255, 255, 255, .13); }
  .slider::-webkit-slider-thumb {
    -webkit-appearance: none; appearance: none;
    width: 12px; height: 12px; margin-top: -4.5px; border: none; border-radius: 50%;
    background: var(--amber); box-shadow: 0 0 0 3px transparent;
    transition: box-shadow .15s;
  }
  .slider:hover::-webkit-slider-thumb { box-shadow: 0 0 0 3px var(--amber-dim); }
  .slider:focus-visible { outline: none; }
  .slider:focus-visible::-webkit-slider-thumb { box-shadow: 0 0 0 3px var(--amber-line); }
  .slider::-moz-range-track { height: 3px; border-radius: 2px; background: rgba(255, 255, 255, .13); }
  .slider::-moz-range-thumb { width: 12px; height: 12px; border: none; border-radius: 50%; background: var(--amber); }
  .input {
    flex: 1; min-width: 0; height: 30px; padding: 0 10px;
    background: var(--ink-1); border: 1px solid var(--rule); border-radius: 6px;
    color: var(--text-1); font: 13px/1.4 var(--font);
    transition: border-color .15s, background .15s;
  }
  .input::placeholder { color: var(--text-3); }
  .input:hover { border-color: var(--rule-strong); }
  .input:focus { outline: none; border-color: var(--amber); }
  .input:focus-visible, .btn:focus-visible, .tab:focus-visible, .source-tab:focus-visible, .pill:focus-visible, .close:focus-visible {
    outline: 2px solid var(--amber); outline-offset: 2px;
  }
  .input:focus-visible { outline: none; }
  select.input { cursor: pointer; padding-right: 6px; }
  .color-input {
    width: 44px; height: 26px; padding: 0; cursor: pointer;
    background: var(--ink-1); border: 1px solid var(--rule-strong); border-radius: 6px;
  }
  .btn {
    display: inline-flex; align-items: center; justify-content: center;
    height: 30px; padding: 0 12px;
    background: var(--amber); color: #1c1509;
    border: 1px solid transparent; border-radius: 6px;
    font: 500 12.5px/1 var(--font); white-space: nowrap; cursor: pointer;
    transition: filter .15s, background .15s, border-color .15s, color .15s;
  }
  .btn:hover { filter: brightness(1.07); }
  .btn:active { filter: brightness(.94); }
  .btn:disabled { opacity: .42; cursor: default; filter: none; }
  .btn-ghost { background: transparent; color: var(--text-1); border-color: var(--rule-strong); }
  .btn-ghost:hover { background: var(--ink-2); border-color: rgba(255, 255, 255, .22); filter: none; }
  .btn-sm { height: 26px; padding: 0 10px; border-radius: 5px; font-size: 12px; }
  .btn-danger { background: transparent; color: var(--brick); border-color: rgba(208, 122, 110, .38); }
  .btn-danger:hover { background: var(--brick-dim); border-color: var(--brick); filter: none; }
  .result {
    position: relative; padding: 9px 9px 9px 11px; margin-bottom: 2px;
    border-radius: 7px; transition: background .12s;
  }
  .result:hover { background: rgba(255, 255, 255, .035); }
  .result.active { background: var(--amber-dim); }
  .result.active::before {
    content: ""; position: absolute; left: 0; top: 9px; bottom: 9px; width: 2px;
    border-radius: 1px; background: var(--amber);
  }
  .result-head { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .result-title-wrap { display: flex; align-items: center; gap: 6px; min-width: 0; max-width: 55%; }
  .result-title {
    min-width: 0; font-size: 12.5px; font-weight: 500; color: var(--text-1);
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .result.active .result-title { color: var(--amber); }
  .result-meta {
    margin-top: 3px; font-size: 11px; color: var(--text-3);
    font-variant-numeric: tabular-nums;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .result-actions { display: flex; gap: 4px; margin-left: auto; flex-shrink: 0; }
  .badge-active {
    flex-shrink: 0; display: inline-block; padding: 0 6px; border-radius: 3px;
    border: 1px solid var(--amber-line); color: var(--amber);
    font-size: 10px; font-weight: 500; line-height: 1.6;
  }
  .btn.btn-active {
    background: transparent; color: var(--sage); border-color: rgba(141, 175, 131, .45);
    opacity: 1; cursor: default; filter: none;
  }
  .empty {
    padding: 14px 12px; text-align: center; font-size: 12px; color: var(--text-3);
    background: transparent; border: 1px dashed var(--rule-strong); border-radius: 8px;
  }
  /* 紧跟在空态下面的补充提示不再套一层虚线框，避免两个框叠在一起。 */
  .empty + .empty { padding: 0 4px; border: none; border-radius: 0; }
  .chip {
    display: inline-flex; align-items: center; gap: 4px;
    padding: 2px 8px; border-radius: 4px; border: 1px solid transparent;
    font-size: 11px; line-height: 1.5;
  }
  .chip-success { color: var(--sage); background: var(--sage-dim); border-color: rgba(141, 175, 131, .2); }
  .chip-error { color: var(--brick); background: var(--brick-dim); border-color: rgba(208, 122, 110, .24); }
  .chip-busy { color: var(--text-2); background: rgba(255, 255, 255, .05); border-color: var(--rule); }
  .toast {
    position: fixed; left: 50%; bottom: 96px; transform: translate(-50%, 8px); z-index: 2147483001;
    max-width: 380px; padding: 10px 14px; border-radius: 8px;
    background: #20232a; color: var(--text-1);
    border: 1px solid var(--rule-strong); border-left: 3px solid var(--sage);
    box-shadow: 0 10px 30px rgba(0, 0, 0, .45);
    font: 13px/1.5 var(--font);
    opacity: 0; transition: opacity .16s ease, transform .16s ease;
    pointer-events: none; word-break: break-all;
  }
  .toast.show { opacity: 1; transform: translate(-50%, 0); }
  .toast.warn { border-left-color: var(--amber); }
  .modal-overlay {
    position: fixed; inset: 0; display: flex; align-items: center; justify-content: center;
    padding: 24px; background: rgba(8, 9, 11, .72);
  }
  .modal {
    display: flex; flex-direction: column; width: 640px; max-width: 92vw; max-height: 78vh;
    background: var(--ink-0); color: var(--text-1);
    border: 1px solid var(--rule-strong); border-radius: 12px;
    box-shadow: 0 24px 64px rgba(0, 0, 0, .55); overflow: hidden;
    font: 13px/1.55 var(--font);
    -webkit-font-smoothing: antialiased;
  }
  .modal-header { display: flex; align-items: center; gap: 8px; padding: 12px 14px; border-bottom: 1px solid var(--rule); }
  .modal-title { flex: 1; font-size: 13px; font-weight: 600; color: var(--text-1); word-break: break-all; }
  .modal-body {
    flex: 1; overflow-y: auto; padding: 12px 14px;
    scrollbar-width: thin; scrollbar-color: rgba(255, 255, 255, .16) transparent;
  }
  .confirm-modal { width: 400px; }
  .confirm-text { padding: 18px 16px 8px; color: var(--text-1); font-size: 13px; line-height: 1.75; white-space: pre-wrap; }
  .modal-actions { display: flex; justify-content: flex-end; gap: 8px; padding: 10px 14px 14px; }
  .preview-line { padding: 4px 0; border-bottom: 1px solid var(--rule); font-size: 12px; line-height: 1.65; color: var(--text-1); }
  .preview-line:last-child { border-bottom: none; }
  .preview-line:empty { border-bottom: none; padding: 0; height: 8px; }
  .preview-time { color: var(--text-3); font-variant-numeric: tabular-nums; }
  .preview-text { color: var(--text-1); }
  /* 外观页顶部固定的实时预览：滚动调整下方滑块时仍能看到字幕效果。 */
  .style-preview-wrap {
    position: sticky; top: -14px; z-index: 3;
    margin: -14px -14px 14px; padding: 10px 14px 12px;
    background: var(--ink-0); border-bottom: 1px solid var(--rule);
  }
  .style-preview-head {
    display: flex; align-items: baseline; justify-content: space-between;
    margin-bottom: 6px;
  }
  .style-preview-head .section-title { margin-bottom: 0; }
  .style-preview-hint { font-size: 11px; color: var(--text-3); }
  .style-preview {
    position: relative; width: 320px; max-width: 100%; aspect-ratio: 16 / 9;
    margin: 0 auto; border-radius: 8px; overflow: hidden;
    border: 1px solid var(--rule);
    background:
      radial-gradient(120% 90% at 28% 18%, rgba(255, 255, 255, .16), rgba(255, 255, 255, 0) 55%),
      linear-gradient(160deg, #3a414b 0%, #262a31 45%, #14161a 100%);
    box-shadow: inset 0 0 0 1px rgba(0, 0, 0, .35), 0 6px 18px rgba(0, 0, 0, .35);
  }
  @media (max-width: 520px) {
    .tabs { gap: 16px; }
    .result-head { flex-wrap: wrap; }
    .result-title-wrap { max-width: 100%; flex: 1 1 100%; }
    .result-actions { margin-left: 0; flex-wrap: wrap; }
    .modal { width: 96vw; max-width: 96vw; max-height: 86vh; }
    .modal-overlay { padding: 8px; }
    .cache-drawer { max-height: min(72vh, 640px); }
  }
`;

function div(className: string, text?: string): HTMLDivElement {
  const el = document.createElement("div");
  el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function btn(className: string, text: string, onClick: () => void): HTMLButtonElement {
  const el = document.createElement("button");
  el.type = "button";
  el.className = className;
  el.textContent = text;
  el.addEventListener("click", onClick);
  return el;
}

export class SubtitlePanel {
  private host: HTMLElement | null = null;
  private container: HTMLElement | null = null;
  private root: ShadowRoot | null = null;
  private callbacks: PanelCallbacks;

  private panelEl: HTMLDivElement | null = null;
  private bodyEl: HTMLDivElement | null = null;
  private tabEls = new Map<PanelTab, HTMLButtonElement>();
  private statusPill: HTMLButtonElement | null = null;
  private modalEl: HTMLElement | null = null;
  /** 缓存字幕管理侧边窗口。 */
  private cacheDrawerEl: HTMLDivElement | null = null;
  private cacheDrawerContentEl: HTMLDivElement | null = null;
  private cacheSearchInputEl: HTMLInputElement | null = null;
  private cacheManagerOpen = false;
  private cacheSearchQuery = "";
  private cachePage = 1;

  private visible = false;
  private activeTab: PanelTab = "subs";
  /** 在线结果来源筛选："all" 或某个 provider id。新搜索开始时重置为全部。 */
  private sourceFilter = "all";
  /** 当前选中的在线结果（providerId + sourceId），用于在结果列表里高亮背景。 */
  private activeResultKey: string | null = null;

  private identity: VideoIdentity | null = null;
  private progress: SearchProgress | null = null;
  private currentSubtitle: string | null = null;
  private currentSubtitleId: string | null = null;
  private cachedSubtitles: SubtitleRecord[] = [];
  /** 缓存 Tab 的完整本地缓存列表（全部视频），按最近使用排序。 */
  private allCachedSubtitles: SubtitleRecord[] = [];
  /** 缓存 Tab 中勾选待导出（ZIP）的字幕 id。 */
  private selectedCacheIds = new Set<string>();
  /** 同番号但属于其他视频文件的缓存：仅展示为可复用候选，不自动应用。 */
  private sameCodeSubtitles: SubtitleRecord[] = [];
  private remoteSubtitles: RemoteSubtitleMeta[] = [];
  private remoteSummary: RemoteCacheSummary = {count: 0, bytes: 0, origins: []};
  private cacheSummary = {count: 0, bytes: 0};
  private settings: GlobalSettings | null = null;
  private codeDraft: string | null = null;
  private toastEl: HTMLElement | null = null;
  private toastTimer: number | null = null;
  private confirmEl: HTMLElement | null = null;
  private confirmResolve: ((value: boolean) => void) | null = null;
  private lastFocusedElement: HTMLElement | null = null;
  private renderScheduled = false;
  private positioning = false;
  /** 外观页实时预览的 <style> 与尚未落盘的本地样式补丁。 */
  private stylePreviewStyleEl: HTMLStyleElement | null = null;
  private stylePreviewPatch: Partial<SubtitleStyleSettings> | null = null;

  private playerRoot: HTMLElement | null = null;
  private playerBarObserver: MutationObserver | null = null;
  private scheduleNativeToggle = throttle(() => this.ensureNativeToggle(), 100);
  private nativeToggleWarned = false;
  private nativeToggle: { container: HTMLElement; anchor: HTMLElement } | null = null;
  private subtitleVisible = true;
  /** 控制栏自动隐藏时锚点 rect 会退化为 0，用最近一次有效位置兜底。 */
  private lastAnchorRect: { right: number; top: number; bottom: number } | null = null;

  constructor(callbacks: PanelCallbacks) {
    this.callbacks = callbacks;
  }

  mount(): void {
    if (this.root) return;
    this.host = document.body;
    const container = document.createElement("div");
    container.className = "userscript-panel-host";
    container.style.cssText = "position:fixed;top:0;left:0;width:0;height:0;z-index:2147483000;";
    this.root = container.attachShadow({ mode: "open" });
    this.host.appendChild(container);
    this.container = container;

    this.buildShell();
    this.syncHostAttachment();

    document.addEventListener("pointerdown", this.handleDocumentPointerDown, true);
    document.addEventListener("keydown", this.handleDocumentKeyDown, true);
    document.addEventListener("fullscreenchange", this.handleFullscreenChange);
    window.addEventListener("resize", this.handleViewportChange);
    window.addEventListener("scroll", this.handleViewportChange, true);
  }

  /**
   * 面板宿主应挂载的位置。
   *
   * Fullscreen API 进入元素全屏后，浏览器只渲染全屏元素的子树（top layer）；
   * 挂在 document.body 下的面板/弹窗/toast 不会显示，即使全屏内仍能看到 CC 按钮。
   * 实测路径：115.com/players/video/* 播放器全屏时全屏元素包含控制栏，
   * 所以把宿主移动进 document.fullscreenElement 即可恢复显示。
   * 全屏元素若是 video 本身或 <html>/<body>，则无需（也无法）移动。
   */
  private resolveHostTarget(): HTMLElement {
    const fs = document.fullscreenElement;
    if (
        fs instanceof HTMLElement &&
        !(fs instanceof HTMLMediaElement) &&
        fs !== document.documentElement &&
        fs !== document.body &&
        fs !== this.container
    ) {
      return fs;
    }
    return document.body;
  }

  /** 全屏切换或播放器重绘移除宿主后，把宿主重新挂到可渲染的父节点。 */
  private syncHostAttachment(): void {
    const container = this.container;
    if (!container) return;
    const target = this.resolveHostTarget();
    if (container.parentElement !== target) target.appendChild(container);
  }

  private handleFullscreenChange = (): void => {
    this.syncHostAttachment();
    if (this.visible) this.positionPanel();
  };

  setIdentity(identity: VideoIdentity | null): void {
    if (this.identity?.videoKey !== identity?.videoKey) {
      this.codeDraft = null;
      // 切换视频先清空上一个视频的同番号缓存候选，等应用层按新身份重新计算。
      this.sameCodeSubtitles = [];
      this.activeResultKey = null;
    }
    this.identity = identity;
    this.requestRender(["subs"]);
  }

  setProgress(progress: SearchProgress | null): void {
    // 清空进度（切换视频）或新一轮搜索开始时回到「全部」，避免沿用上一次的来源筛选。
    if (progress === null || (!progress.done && (this.progress === null || this.progress.done))) {
      this.sourceFilter = "all";
    }
    if (progress === null) this.activeResultKey = null;
    this.progress = progress;
    this.requestRender(["subs"]);
  }

  /** 供应用层在发起新搜索时调用，保证来源筛选回到「全部」。 */
  resetSourceFilter(): void {
    this.sourceFilter = "all";
  }

  setCurrentSubtitle(title: string | null, subtitleId: string | null = null): void {
    // 切换到另一条字幕后先清掉旧高亮；在线结果使用成功时应用层会紧接着再 setActiveResult。
    if (this.currentSubtitleId !== subtitleId) this.activeResultKey = null;
    this.currentSubtitle = title;
    this.currentSubtitleId = subtitleId;
    this.updateCacheManager();
    this.requestRender(["subs"]);
  }

  /**
   * 标记当前正在使用的在线搜索结果；面板据此高亮对应行的背景并显示「使用中」。
   * 不传或传 null 表示当前字幕不是在线结果（例如本地导入或未选中）。
   */
  setActiveResult(result: SubtitleSearchResult | null): void {
    const next = result ? resultIdentityKey(result) : null;
    if (next === this.activeResultKey) return;
    this.activeResultKey = next;
    this.requestRender(["subs"]);
  }

  setCachedSubtitles(subtitles: SubtitleRecord[]): void {
    this.cachedSubtitles = subtitles;
    this.requestRender(["subs", "cache"]);
  }

  setSameCodeSubtitles(subtitles: SubtitleRecord[]): void {
    this.sameCodeSubtitles = subtitles;
    this.requestRender(["subs"]);
  }

  setAllCachedSubtitles(subtitles: SubtitleRecord[]): void {
    this.allCachedSubtitles = [...subtitles].sort(
        (a, b) =>
            Math.max(b.lastUsedAt ?? 0, b.createdAt ?? 0) -
            Math.max(a.lastUsedAt ?? 0, a.createdAt ?? 0),
    );
    // 已经不在缓存里的勾选项要清掉，避免导出所选时数量对不上。
    const ids = new Set(this.allCachedSubtitles.map((item) => item.id));
    for (const id of this.selectedCacheIds) {
      if (!ids.has(id)) this.selectedCacheIds.delete(id);
    }
    this.updateCacheManager();
    this.requestRender(["cache"]);
  }

  setRemoteSubtitles(subtitles: RemoteSubtitleMeta[]): void {
    this.remoteSubtitles = subtitles;
    this.requestRender(["subs", "cache"]);
  }

  setRemoteSummary(summary: RemoteCacheSummary): void {
    this.remoteSummary = summary;
    this.requestRender(["cache"]);
  }

  setCacheSummary(summary: { count: number; bytes: number }): void {
    const changed =
        this.cacheSummary.count !== summary.count || this.cacheSummary.bytes !== summary.bytes;
    this.cacheSummary = summary;
    // 缓存数量和列表通常一起更新；这里只在摘要真的变化时重绘，避免重复重建 DOM。
    if (changed) {
      this.updateCacheManager();
      this.requestRender(["cache"]);
    }
  }

  /**
   * 更新设置。
   * @param updateView 为 false 时只记录新值、不重建界面——用于由面板自身滑块触发的更新，
   *                   避免拖动过程中 DOM 被替换导致滑块中断。
   */
  setSettings(settings: GlobalSettings, updateView = true): void {
    this.settings = settings;
    // 当前筛选的来源被关闭后回到「全部」，避免选中一个已不参与搜索的来源。
    if (this.sourceFilter !== "all") {
      const provider = providerManager.get(this.sourceFilter);
      if (provider && !providerManager.isEnabled(provider, settings)) {
        this.sourceFilter = "all";
      }
    }
    if (updateView) {
      this.requestRender(["subs", "style", "settings"]);
    } else {
      // 样式滑块触发的更新不重建 DOM，但要让外观页的实时预览立即跟上。
      this.settlePreviewPatch();
      this.updateStylePreview();
    }
  }

  /** 丢弃已经落盘的本地预览补丁；未落盘的（例如并发拖动中）保留，避免预览回跳。 */
  private settlePreviewPatch(): void {
    const patch = this.stylePreviewPatch;
    const style = this.settings?.style;
    if (!patch || !style) {
      this.stylePreviewPatch = null;
      return;
    }
    const target = style as unknown as Record<string, unknown>;
    const settled = Object.entries(patch).every(([key, value]) => target[key] === value);
    if (settled) this.stylePreviewPatch = null;
  }

  show(tab: PanelTab = this.activeTab): void {
    this.visible = true;
    // 打开前先确认宿主仍在可渲染的父节点里（全屏元素可能被 115 重绘替换）。
    this.syncHostAttachment();
    this.setActiveTab(tab);
    this.panelEl?.classList.add("open");
    this.positionPanel();
  }

  hide(): void {
    if (this.positioning) {
      this.positioning = false;
      this.callbacks.onPositioningChange(false);
    }
    this.closeCacheManager();
    this.visible = false;
    this.panelEl?.classList.remove("open");
  }

  /** 打开紧挨主面板的缓存字幕管理侧边窗口。每次打开都回到空搜索、第一页。 */
  openCacheManager(): void {
    if (!this.cacheDrawerEl) return;
    this.cacheManagerOpen = true;
    this.cacheSearchQuery = "";
    this.cachePage = 1;
    if (this.cacheSearchInputEl) this.cacheSearchInputEl.value = "";
    this.cacheDrawerEl.classList.add("open");
    this.updateCacheManager();
    this.positionPanel();
  }

  closeCacheManager(): void {
    if (!this.cacheManagerOpen) return;
    this.cacheManagerOpen = false;
    this.cacheDrawerEl?.classList.remove("open");
  }

  isOpen(): boolean {
    return this.visible;
  }

  showPreview(title: string, content: string): void {
    this.modalEl?.remove();
    this.modalEl = null;
    if (!this.root) return;

    this.lastFocusedElement =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const overlay = div("modal-overlay");
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) this.closePreview();
    });

    const modal = div("modal");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    modal.setAttribute("aria-label", `字幕预览：${title}`);
    const header = div("modal-header");
    header.appendChild(div("modal-title", title));
    const closeButton = btn("close", "×", () => this.closePreview());
    closeButton.setAttribute("aria-label", "关闭字幕预览");
    header.appendChild(closeButton);

    const body = div("modal-body");
    const lines = content.split("\n");
    for (const line of lines) {
      // 时间轴行（`1. 00:00:00,000 --> 00:00:10,000`）单独着色，方便快速定位。
      const className = line.includes("-->") ? "preview-line preview-time" : "preview-line preview-text";
      body.appendChild(div(className, line));
    }

    modal.appendChild(header);
    modal.appendChild(body);
    overlay.appendChild(modal);
    this.root.appendChild(overlay);
    this.modalEl = overlay;
    closeButton.focus();
  }

  /**
   * 非阻塞确认弹层。替代 window.confirm()，避免阻塞播放器线程与键盘事件。
   * 返回 Promise，用户确认/取消/按 Escape/点击遮罩都会结束。
   */
  showConfirm(message: string): Promise<boolean> {
    if (!this.root) return Promise.resolve(false);
    if (this.confirmEl) this.closeConfirm(false);

    this.lastFocusedElement =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const overlay = div("modal-overlay");
    const modal = div("modal confirm-modal");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    modal.setAttribute("aria-label", "确认操作");
    const text = div("confirm-text", message);
    const actions = div("modal-actions");
    const cancel = btn("btn btn-ghost", "取消", () => this.closeConfirm(false));
    const confirm = btn("btn btn-danger", "确定", () => this.closeConfirm(true));
    cancel.type = "button";
    confirm.type = "button";
    actions.append(cancel, confirm);
    modal.append(text, actions);
    overlay.appendChild(modal);
    overlay.addEventListener("click", (event) => {
      if (event.target === overlay) this.closeConfirm(false);
    });
    this.root.appendChild(overlay);
    this.confirmEl = overlay;
    confirm.focus();

    return new Promise<boolean>((resolve) => {
      this.confirmResolve = resolve;
    });
  }

  private closeConfirm(value: boolean): void {
    if (!this.confirmEl) return;
    this.confirmEl.remove();
    this.confirmEl = null;
    const resolve = this.confirmResolve;
    this.confirmResolve = null;
    resolve?.(value);
    this.lastFocusedElement?.focus();
    this.lastFocusedElement = null;
  }

  private closePreview(): void {
    const hadFocus = this.lastFocusedElement;
    this.modalEl?.remove();
    this.modalEl = null;
    hadFocus?.focus();
    this.lastFocusedElement = null;
  }

  /**
   * 把助手开关插入 115 原生播放器底栏。
   *
   * 实测依据：docs/115-player-inspection.md
   * - 旧播放页（115vod.com）：原生字幕按钮位于
   *   `#js-video_box .operate-bar .bar-side > ul` 的第 4 个 `li`，
   *   结构为 `<li><a class="btn-cle"><s>字幕</s></a><div class="tooltip">…</div></li>`。
   * - 新播放页（115.com/players/video/*）：控制栏按钮没有 id/class 语义，只能按文本与结构定位。
   *   2026-12 实测 DOM：`div.flex.items-center.gap-4` 同时包含 字幕 / 1080P / 倍速 / 图标按钮，
   *   「字幕」是它的直接子 `<button>`（早期版本外层是单独的 `<div class="relative">`）。
   *   因此插入锚点由 resolveModernControlItem 判定，保证 CC 紧跟在「字幕」之后而不是整组末尾。
   * 这里把 CC 插到原生字幕控件后面，并观察播放器根节点，防止 SPA 重绘后按钮丢失。
   */
  mountPlayerControls(playerRoot: HTMLElement): void {
    if (this.playerRoot === playerRoot) {
      this.scheduleNativeToggle();
      return;
    }
    this.teardownPlayerControls();
    this.playerRoot = playerRoot;
    this.nativeToggleWarned = false;
    this.scheduleNativeToggle();
    this.playerBarObserver = new MutationObserver(() => this.scheduleNativeToggle());
    this.playerBarObserver.observe(playerRoot, { childList: true, subtree: true });
  }

  setSubtitleVisible(visible: boolean): void {
    this.subtitleVisible = visible;
    this.updateStatusPill();
    this.requestRender(["subs"]);
  }

  /** 同步「调整位置」按钮的视觉状态（定位模式由 PlayerController 执行）。 */
  setPositioning(active: boolean): void {
    if (this.positioning === active) return;
    this.positioning = active;
    this.requestRender(["style"]);
  }

  /**
   * 新版播放器里「字幕」按钮可能直接挂在整组控件容器里（例如 115.com 当前 DOM：
   * `div.flex.items-center.gap-4` 同时包含 字幕 / 1080P / 倍速 / 截图 / 全屏 / 关闭），
   * 也可能被单独包一层（`div.relative > button`）。
   * 返回 CC 按钮应插在哪个元素之后：父节点里只有这一个可交互控件时用父节点（保留包裹层），
   * 否则用按钮本身，避免 `container.after()` 把 CC 插到整组控件的末尾。
   */
  private resolveModernControlItem(button: HTMLElement): HTMLElement {
    const parent = button.parentElement;
    if (!parent || parent === this.playerRoot) return button;
    const interactive = parent.querySelectorAll("button, a, [role=button]");
    return interactive.length <= 1 ? parent : button;
  }

  private findNativeSubtitleControl(
      root: HTMLElement,
  ): { container: HTMLElement; button: HTMLElement; mode: "legacy" | "modern" } | null {
    // 旧播放器：li > a.btn-cle > s:字幕
    const items = root.querySelectorAll<HTMLLIElement>(".operate-bar .bar-side > ul > li");
    for (const li of items) {
      const anchor = li.firstElementChild;
      if (!(anchor instanceof HTMLAnchorElement)) continue;
      if (!anchor.classList.contains("btn-cle")) continue;
      if (anchor.textContent?.trim() !== "字幕") continue;
      return {container: li, button: anchor, mode: "legacy"};
    }

    // 新播放器：控制栏里的 <button>字幕</button>，外层是 <div class="relative">。
    // 按钮类名是构建时生成的 utility class，不能作为长期选择器，只按文本定位。
    const buttons = [...root.querySelectorAll<HTMLButtonElement>("button")]
        .filter((button) => !button.closest('[data-userscript="subtitle-toggle"]'))
        .filter((button) => button.getBoundingClientRect().width > 0);
    for (const button of buttons) {
      if (button.textContent?.trim() === "字幕") {
        return {container: this.resolveModernControlItem(button), button, mode: "modern"};
      }
    }

    // 结构 fallback：115 改版后按钮文本可能带空格/图标，优先看无障碍标签。
    // 只接受包含「字幕/subtitle」且可见的控件，避免误绑到其他功能。
    for (const button of buttons) {
      const label = `${button.getAttribute("aria-label") ?? ""} ${button.title ?? ""}`.toLowerCase();
      if (!label.includes("字幕") && !label.includes("subtitle")) continue;
      return {container: this.resolveModernControlItem(button), button, mode: "modern"};
    }

    return null;
  }

  private ensureNativeToggle(): void {
    if (!this.playerRoot) return;
    const native = this.findNativeSubtitleControl(this.playerRoot);
    if (!native) {
      if (!this.nativeToggleWarned) {
        this.nativeToggleWarned = true;
        const buttons = [...this.playerRoot.querySelectorAll<HTMLElement>("button, a")]
            .slice(0, 12)
            .map((el) => `${el.tagName.toLowerCase()}:${(el.textContent ?? "").trim().slice(0, 16)}`);
        logger.warn("未找到 115 原生字幕按钮，CC 入口暂不可用", {
          buttons,
          root: this.playerRoot.className,
        });
      }
      return;
    }
    this.nativeToggleWarned = false;

    if (
        this.nativeToggle &&
        this.nativeToggle.container.isConnected &&
        this.nativeToggle.container.previousElementSibling === native.container
    ) {
      return;
    }

    this.nativeToggle?.container.remove();
    this.nativeToggle = null;

    if (native.mode === "legacy") {
      const li = document.createElement("li");
      li.className = "userscript-subtitle-toggle";
      li.dataset.userscript = "subtitle-toggle";

      const anchor = document.createElement("a");
      anchor.href = "javascript:;";
      anchor.className = "btn-cle";
      anchor.setAttribute("role", "button");
      anchor.setAttribute("aria-label", "打开字幕助手列表");
      anchor.title = "字幕助手";

      const label = document.createElement("s");
      label.textContent = "CC";
      anchor.appendChild(label);

      const tooltip = div("tooltip");
      tooltip.textContent = "字幕助手";

      li.appendChild(anchor);
      li.appendChild(tooltip);
      anchor.addEventListener("click", this.handleNativeToggleClick);
      native.container.after(li);

      this.nativeToggle = {container: li, anchor};
      return;
    }

    const wrapper = document.createElement("div");
    // 锚点是按钮本身时（按钮在工具栏分组内），不能复用按钮的 class；用中性的相对定位包裹层。
    wrapper.className = native.container === native.button
        ? "relative"
        : native.container.className || "relative";
    wrapper.dataset.userscript = "subtitle-toggle";

    const button = document.createElement("button");
    button.type = "button";
    // 与新版控制栏「倍速」等按钮保持一致；「字幕」的 text-blue-400 表示开启态，
    // 这里使用普通的白色/悬停蓝色。
    button.className = "p-1 text-sm whitespace-nowrap transition-colors text-white hover:text-blue-400";
    button.dataset.userscript = "subtitle-toggle";
    button.setAttribute("role", "button");
    button.setAttribute("aria-label", "打开字幕助手列表");
    button.title = "字幕助手";
    button.textContent = "CC";
    button.addEventListener("click", this.handleNativeToggleClick);

    wrapper.appendChild(button);
    native.container.after(wrapper);
    this.nativeToggle = {container: wrapper, anchor: button};
  }

  private handleNativeToggleClick = (event: Event): void => {
    event.preventDefault();
    event.stopPropagation();
    if (this.visible && this.activeTab === "subs") {
      this.hide();
    } else {
      this.show("subs");
    }
  };

  private handleDocumentPointerDown = (event: PointerEvent): void => {
    if (!this.visible) return;
    const path = event.composedPath();
    if (this.container && path.includes(this.container)) return;
    if (this.nativeToggle && path.includes(this.nativeToggle.container)) return;
    // 拖动定位时字幕 overlay 在面板外部；点击/拖动它不能被当成“点击面板外”而退出定位。
    const inSubtitleOverlay = path.some(
        (node) => node instanceof HTMLElement && node.classList.contains("userscript-subtitle-root"),
    );
    if (inSubtitleOverlay) return;
    if (this.positioning) {
      this.setPositioning(false);
      this.callbacks.onPositioningChange(false);
    }
    this.hide();
  };

  private handleDocumentKeyDown = (event: KeyboardEvent): void => {
    if (this.confirmEl) {
      if (event.key === "Escape") {
        event.preventDefault();
        this.closeConfirm(false);
      }
      return;
    }
    if (this.handleShortcut(event)) return;
    if (event.key !== "Escape") return;
    if (this.modalEl) {
      this.closePreview();
      return;
    }
    if (this.cacheManagerOpen) {
      this.closeCacheManager();
      return;
    }
    if (this.positioning) {
      this.setPositioning(false);
      this.callbacks.onPositioningChange(false);
      return;
    }
    if (this.visible) this.hide();
  };

  /**
   * Alt 组合键，避免与 115 原生快捷键冲突。
   * 输入框、文本域、下拉框和 contenteditable 中不生效。
   */
  private handleShortcut(event: KeyboardEvent): boolean {
    if (!this.settings?.shortcuts.enabled) return false;
    if (this.modalEl || this.confirmEl) return false;
    if (!event.altKey || event.ctrlKey || event.metaKey) return false;
    if (this.isEditableTarget(event.target)) return false;

    const sync = this.settings.sync;
    switch (event.key) {
      case ",": {
        const next = sync.offsetMs - sync.stepMs;
        this.callbacks.onOffsetChange(next);
        this.showToast(`字幕偏移 ${formatOffset(next)}`);
        event.preventDefault();
        return true;
      }
      case ".": {
        const next = sync.offsetMs + sync.stepMs;
        this.callbacks.onOffsetChange(next);
        this.showToast(`字幕偏移 ${formatOffset(next)}`);
        event.preventDefault();
        return true;
      }
      case "0":
        this.callbacks.onOffsetChange(0);
        this.showToast("字幕偏移已重置");
        event.preventDefault();
        return true;
      case "c":
      case "C":
        this.callbacks.onToggleSubtitle(!this.subtitleVisible);
        event.preventDefault();
        return true;
      default:
        return false;
    }
  }

  private isEditableTarget(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;
    const tag = target.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
    return target.isContentEditable || target.closest('[contenteditable="true"]') !== null;
  }

  private handleViewportChange = (): void => {
    if (this.visible) this.positionPanel();
  };

  private buildShell(): void {
    if (!this.root) return;

    const style = document.createElement("style");
    style.textContent = PANEL_CSS;
    this.root.appendChild(style);

    const panel = div("panel");
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", "115 字幕助手");

    const header = div("header");
    header.appendChild(div("title", "115 字幕助手"));

    const pill = document.createElement("button");
    pill.type = "button";
    pill.className = "pill on";
    pill.addEventListener("click", () => {
      this.subtitleVisible = !this.subtitleVisible;
      this.updateStatusPill();
      this.callbacks.onToggleSubtitle(this.subtitleVisible);
      this.requestRender(["subs"]);
    });
    header.appendChild(pill);
    this.statusPill = pill;

    const closeButton = btn("close", "×", () => this.hide());
    closeButton.setAttribute("aria-label", "关闭字幕助手面板");
    header.appendChild(closeButton);
    panel.appendChild(header);

    const tabs = div("tabs");
    tabs.setAttribute("role", "tablist");
    tabs.setAttribute("aria-label", "字幕助手面板");
    tabs.addEventListener("keydown", this.handleTabKeyDown);
    for (const tab of TABS) {
      const el = btn("tab", tab.label, () => this.setActiveTab(tab.id));
      el.id = `userscript-tab-${tab.id}`;
      el.setAttribute("role", "tab");
      el.setAttribute("aria-controls", "userscript-tabpanel");
      el.setAttribute("aria-selected", "false");
      el.tabIndex = -1;
      tabs.appendChild(el);
      this.tabEls.set(tab.id, el);
    }
    panel.appendChild(tabs);

    const body = div("body");
    body.id = "userscript-tabpanel";
    body.setAttribute("role", "tabpanel");
    body.tabIndex = 0;
    panel.appendChild(body);

    this.root.appendChild(panel);
    this.panelEl = panel;
    this.bodyEl = body;
    this.buildCacheDrawer();

    this.updateStatusPill();
    this.setActiveTab(this.activeTab);
  }

  private buildCacheDrawer(): void {
    if (!this.root) return;
    const drawer = div("cache-drawer");
    drawer.setAttribute("role", "dialog");
    drawer.setAttribute("aria-label", "缓存字幕管理");

    const header = div("header");
    header.appendChild(div("title", "缓存字幕管理"));
    const closeButton = btn("close", "×", () => this.closeCacheManager());
    closeButton.setAttribute("aria-label", "关闭缓存字幕管理");
    header.appendChild(closeButton);
    drawer.appendChild(header);

    const searchRow = div("cache-search-row");
    const searchInput = document.createElement("input");
    searchInput.type = "search";
    searchInput.className = "input";
    searchInput.placeholder = "搜索标题 / 番号 / 来源";
    searchInput.setAttribute("aria-label", "搜索缓存字幕");
    searchInput.addEventListener("input", () => {
      this.cacheSearchQuery = searchInput.value;
      this.cachePage = 1;
      this.updateCacheManager();
    });
    searchRow.appendChild(searchInput);
    const clearButton = btn("btn btn-ghost btn-sm", "清空", () => {
      searchInput.value = "";
      this.cacheSearchQuery = "";
      this.cachePage = 1;
      this.updateCacheManager();
      searchInput.focus();
    });
    clearButton.setAttribute("aria-label", "清空缓存搜索");
    searchRow.appendChild(clearButton);
    drawer.appendChild(searchRow);

    const content = div("cache-drawer-content");
    drawer.appendChild(content);

    this.root.appendChild(drawer);
    this.cacheDrawerEl = drawer;
    this.cacheDrawerContentEl = content;
    this.cacheSearchInputEl = searchInput;
  }

  /** 缓存字幕管理窗口：搜索（不区分大小写）+ 每页 20 条分页。 */
  private updateCacheManager(): void {
    const content = this.cacheDrawerContentEl;
    if (!content || !this.cacheManagerOpen) return;

    const all = this.allCachedSubtitles;
    const query = this.cacheSearchQuery.trim();
    const filtered = this.filterCacheSubtitles(query);
    const totalPages = Math.max(1, Math.ceil(filtered.length / CACHE_PAGE_SIZE));
    this.cachePage = Math.min(Math.max(1, this.cachePage), totalPages);
    const pageItems = filtered.slice(
        (this.cachePage - 1) * CACHE_PAGE_SIZE,
        this.cachePage * CACHE_PAGE_SIZE,
    );
    content.replaceChildren();

    const toolbar = div("cache-toolbar");
    const selectAllLabel = document.createElement("label");
    selectAllLabel.className = "cache-select-all";
    const selectAll = document.createElement("input");
    selectAll.type = "checkbox";
    selectAll.className = "cache-check";
    selectAll.setAttribute("aria-label", "全选当前缓存筛选结果");
    selectAllLabel.appendChild(selectAll);
    const selectText = document.createElement("span");
    selectAllLabel.appendChild(selectText);
    toolbar.appendChild(selectAllLabel);

    const exportSelectedBtn = btn("btn btn-ghost btn-sm", "导出所选", () => {
      this.callbacks.onExportSubtitles(
          all.filter((item) => this.selectedCacheIds.has(item.id)),
      );
    });
    exportSelectedBtn.title = "将勾选的字幕打包为 115autosubtitle-selected.zip";
    toolbar.appendChild(exportSelectedBtn);

    const exportAllBtn = btn("btn btn-ghost btn-sm", "导出全部", () => this.callbacks.onExportAll());
    exportAllBtn.title = "将所有字幕打包为 115autosubtitle.zip";
    exportAllBtn.disabled = all.length === 0;
    toolbar.appendChild(exportAllBtn);
    content.appendChild(toolbar);

    const summaryParts = [`共 ${all.length} 条缓存`];
    if (query) summaryParts.push(`匹配 ${filtered.length} 条`);
    const totalBytes = all.reduce((sum, item) => sum + item.rawBlob.size, 0);
    if (all.length > 0) summaryParts.push(formatSize(totalBytes));
    content.appendChild(div("info cache-drawer-info", summaryParts.join(" · ")));

    const list = div("cache-drawer-list");
    content.appendChild(list);

    const selectedTotal = (): number =>
      all.reduce((count, item) => count + (this.selectedCacheIds.has(item.id) ? 1 : 0), 0);
    const updateToolbar = (): void => {
      const selected = selectedTotal();
      const selectedInFiltered = filtered.reduce(
          (count, item) => count + (this.selectedCacheIds.has(item.id) ? 1 : 0),
          0,
      );
      selectText.textContent = selected > 0
          ? `全选 · 已选 ${selected}/${all.length}`
          : `全选（${filtered.length}）`;
      exportSelectedBtn.disabled = selected === 0;
      exportSelectedBtn.textContent = selected > 0 ? `导出所选（${selected}）` : "导出所选";
      selectAll.checked = filtered.length > 0 && selectedInFiltered === filtered.length;
      selectAll.indeterminate = selectedInFiltered > 0 && selectedInFiltered < filtered.length;
      for (const check of list.querySelectorAll<HTMLInputElement>("input[data-cache-id]")) {
        check.checked = this.selectedCacheIds.has(check.dataset.cacheId ?? "");
      }
    };
    selectAll.addEventListener("change", () => {
      if (selectAll.checked) {
        for (const item of filtered) this.selectedCacheIds.add(item.id);
      } else {
        for (const item of filtered) this.selectedCacheIds.delete(item.id);
      }
      updateToolbar();
    });

    if (all.length === 0) {
      list.appendChild(
          div("empty", "还没有缓存字幕；在「字幕」页搜索或导入字幕后会自动缓存到这里。"),
      );
    } else if (filtered.length === 0) {
      list.appendChild(div("empty", `没有找到匹配「${query}」的缓存字幕`));
    } else {
      for (const sub of pageItems) {
        const active = sub.id === this.currentSubtitleId;
        const row = div(`result cache-result${active ? " active" : ""}`);

        const head = div("result-head");
        const check = document.createElement("input");
        check.type = "checkbox";
        check.className = "cache-check";
        check.dataset.cacheId = sub.id;
        check.checked = this.selectedCacheIds.has(sub.id);
        check.setAttribute("aria-label", `选择缓存字幕 ${sub.title}`);
        check.addEventListener("change", () => {
          if (check.checked) this.selectedCacheIds.add(sub.id);
          else this.selectedCacheIds.delete(sub.id);
          updateToolbar();
        });
        head.appendChild(check);

        const titleWrap = div("result-title-wrap");
        const titleEl = div("result-title", sub.title);
        titleEl.title = sub.title;
        titleWrap.appendChild(titleEl);
        if (active) {
          const badge = document.createElement("span");
          badge.className = "badge-active";
          badge.textContent = "使用中";
          titleWrap.appendChild(badge);
        }
        head.appendChild(titleWrap);

        const actions = div("result-actions");
        const singleExport = btn("btn btn-sm btn-ghost", "导出", () => this.callbacks.onExportSubtitle(sub));
        singleExport.title = "导出这条字幕文件";
        actions.appendChild(singleExport);
        actions.appendChild(btn("btn btn-sm btn-ghost", "查看", () => {
          void this.previewCached(sub);
        }));
        actions.appendChild(btn("btn btn-sm btn-danger", "删除", () => this.callbacks.onDeleteSubtitle(sub.id)));
        head.appendChild(actions);
        row.appendChild(head);

        const providerName = providerManager.get(sub.providerId)?.name ?? sub.providerId;
        const metaParts = [
          sub.code || "无番号",
          sub.format.toUpperCase(),
          `${sub.cueCount} 条`,
          formatSize(sub.rawBlob.size),
          providerName,
        ];
        if (sub.lastUsedAt) metaParts.push(`最近使用 ${formatCacheDate(sub.lastUsedAt)}`);
        const metaText = metaParts.join(" · ");
        const metaEl = div("result-meta", metaText);
        metaEl.title = metaText;
        row.appendChild(metaEl);
        list.appendChild(row);
      }
    }

    const pagination = div("cache-drawer-pagination");
    const prevButton = btn("btn btn-ghost btn-sm", "上一页", () => {
      if (this.cachePage <= 1) return;
      this.cachePage--;
      this.updateCacheManager();
    });
    prevButton.setAttribute("aria-label", "上一页缓存字幕");
    prevButton.disabled = this.cachePage <= 1;
    pagination.appendChild(prevButton);
    pagination.appendChild(div("cache-page-info", `第 ${this.cachePage} / ${totalPages} 页`));
    const nextButton = btn("btn btn-ghost btn-sm", "下一页", () => {
      if (this.cachePage >= totalPages) return;
      this.cachePage++;
      this.updateCacheManager();
    });
    nextButton.setAttribute("aria-label", "下一页缓存字幕");
    nextButton.disabled = this.cachePage >= totalPages;
    pagination.appendChild(nextButton);
    content.appendChild(pagination);

    updateToolbar();
    // 页内容变短/变长时重新钳制位置，避免窗口底部超出视口。
    this.positionCacheManager();
  }

  /** 缓存搜索不区分大小写，匹配标题、番号、语言、格式和来源显示名。 */
  private filterCacheSubtitles(query: string): SubtitleRecord[] {
    const needle = query.trim().toLowerCase();
    if (!needle) return this.allCachedSubtitles;
    return this.allCachedSubtitles.filter((sub) => {
      const providerName = providerManager.get(sub.providerId)?.name ?? sub.providerId;
      return [sub.title, sub.code ?? "", sub.language ?? "", sub.format, providerName]
          .some((value) => value.toLowerCase().includes(needle));
    });
  }

  private setActiveTab(tab: PanelTab): void {
    // 顶层 Tab 切换回到内容顶部；同 Tab 内的重绘（如切换来源）保持当前位置。
    if (this.activeTab !== tab && this.bodyEl) this.bodyEl.scrollTop = 0;
    this.activeTab = tab;
    for (const [id, el] of this.tabEls) {
      const active = id === tab;
      el.classList.toggle("active", active);
      el.setAttribute("aria-selected", String(active));
      el.tabIndex = active ? 0 : -1;
    }
    this.bodyEl?.setAttribute("aria-labelledby", `userscript-tab-${tab}`);
    this.scheduleRender();
  }

  private handleTabKeyDown = (event: KeyboardEvent): void => {
    const currentIndex = TABS.findIndex((item) => item.id === this.activeTab);
    let nextIndex: number | null = null;
    if (event.key === "ArrowLeft") nextIndex = (currentIndex - 1 + TABS.length) % TABS.length;
    else if (event.key === "ArrowRight") nextIndex = (currentIndex + 1) % TABS.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = TABS.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    const next = TABS[nextIndex];
    this.setActiveTab(next.id);
    this.tabEls.get(next.id)?.focus();
  };

  private updateStatusPill(): void {
    if (!this.statusPill) return;
    this.statusPill.textContent = this.subtitleVisible ? "字幕：开" : "字幕：关";
    this.statusPill.classList.toggle("on", this.subtitleVisible);
    this.statusPill.classList.toggle("off", !this.subtitleVisible);
    this.statusPill.setAttribute("aria-pressed", String(this.subtitleVisible));
    this.statusPill.title = this.subtitleVisible ? "点击隐藏字幕" : "点击显示字幕";
  }

  private requestRender(tabs?: PanelTab[]): void {
    if (!this.visible) return;
    if (tabs && !tabs.includes(this.activeTab)) return;
    this.scheduleRender();
  }

  /** 合并同一帧内的多次状态更新，避免每次搜索结果/缓存刷新都整块重建 DOM。 */
  private scheduleRender(): void {
    if (!this.bodyEl || this.renderScheduled) return;
    this.renderScheduled = true;
    const run = () => {
      this.renderScheduled = false;
      this.renderBody();
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
    else queueMicrotask(run);
  }

  private renderBody(): void {
    if (!this.bodyEl) return;
    // replaceChildren 会重置滚动条和焦点：先记录，渲染后恢复，
    // 否则搜索结果逐条返回或切换来源 Tab 时列表会跳回顶部、键盘焦点丢失。
    const prevScrollTop = this.bodyEl.scrollTop;
    const focusedSourceTab =
        (this.root?.activeElement as HTMLElement | null)?.getAttribute?.("data-source-tab") ?? null;
    // 面板重建后旧的预览节点会脱离文档，先清掉引用，避免样式写到废弃节点上。
    this.stylePreviewStyleEl = null;
    this.bodyEl.replaceChildren();

    switch (this.activeTab) {
      case "subs":
        this.bodyEl.appendChild(this.renderSubsTab());
        break;
      case "style":
        this.bodyEl.appendChild(this.renderStyleTab());
        break;
      case "settings":
        this.bodyEl.appendChild(this.renderSettingsTab());
        break;
      case "cache":
        this.bodyEl.appendChild(this.renderCacheTab());
        break;
    }

    if (prevScrollTop > 0) {
      const maxScroll = Math.max(0, this.bodyEl.scrollHeight - this.bodyEl.clientHeight);
      this.bodyEl.scrollTop = Math.min(prevScrollTop, maxScroll);
    }
    if (focusedSourceTab) {
      this.bodyEl
          .querySelector<HTMLElement>(`[data-source-tab="${focusedSourceTab}"]`)
          ?.focus({preventScroll: true});
    }

    // 内容高度变化会影响上弹位置，重算一次锚点，避免面板超出视口。
    if (this.visible) this.positionPanel();
  }

  private renderSubsTab(): HTMLElement {
    const pane = div("tab-pane");

    const infoSection = div("section");
    infoSection.appendChild(div("section-title", "当前视频"));
    const info = div("info");
    if (this.identity) {
      const fileRow = div("info-row");
      fileRow.append("文件：");
      fileRow.appendChild(this.strong(this.identity.originalFileName ?? "未知"));
      const codeRow = div("info-row");
      codeRow.append("番号：");
      codeRow.appendChild(this.strong(this.identity.code ?? "未识别"));
      codeRow.append(`（${sourceLabel(this.identity.source)}）`);
      info.appendChild(fileRow);
      info.appendChild(codeRow);
    } else {
      info.textContent = "尚未检测到播放器";
    }
    infoSection.appendChild(info);
    pane.appendChild(infoSection);

    // 搜索与导入：只保留当前视频相关的直接操作；自动搜索是全局开关，放在「设置 › 搜索」。
    const searchSection = div("section");
    const searchRow = div("row");
    const codeInput = document.createElement("input");
    codeInput.type = "text";
    codeInput.className = "input";
    codeInput.placeholder = "输入番号后搜索";
    codeInput.setAttribute("aria-label", "番号");
    codeInput.value = this.codeDraft ?? this.identity?.code ?? "";
    codeInput.addEventListener("input", () => {
      this.codeDraft = codeInput.value;
    });
    codeInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") this.callbacks.onSearch(codeInput.value.trim());
    });

    const searching = this.progress !== null && !this.progress.done;
    const searchBtn = btn("btn", searching ? "搜索中…" : "搜索", () => {
      this.callbacks.onSearch(codeInput.value.trim());
    });
    searchBtn.disabled = searching;

    searchRow.appendChild(codeInput);
    searchRow.appendChild(searchBtn);
    searchSection.appendChild(searchRow);

    const actionRow = div("row");
    const importBtn = btn("btn btn-ghost", "导入本地字幕", () => fileInput.click());
    const fileInput = document.createElement("input");
    fileInput.type = "file";
    fileInput.accept = ".srt,.vtt,.ass,.ssa";
    fileInput.style.display = "none";
    fileInput.addEventListener("change", () => {
      const file = fileInput.files?.[0];
      if (file) this.callbacks.onImportFile(file);
      fileInput.value = "";
    });
    actionRow.appendChild(importBtn);
    actionRow.appendChild(fileInput);
    const cacheManagerBtn = btn("btn btn-ghost", "缓存字幕管理", () => this.openCacheManager());
    cacheManagerBtn.setAttribute("aria-label", "打开缓存字幕管理");
    cacheManagerBtn.title = `在侧边窗口浏览全部 ${this.allCachedSubtitles.length} 条缓存字幕`;
    actionRow.appendChild(cacheManagerBtn);
    searchSection.appendChild(actionRow);
    pane.appendChild(searchSection);

    const online = this.renderOnlineResults();
    if (online) pane.appendChild(online);

    const cached = this.renderCachedList();
    if (cached) pane.appendChild(cached);

    const sameCode = this.renderSameCodeList();
    if (sameCode) pane.appendChild(sameCode);

    return pane;
  }
  private renderOnlineResults(): HTMLElement | null {
    if (!this.progress) return null;

    const progress = this.progress;
    // 只展示已开启的在线来源：关掉的来源不显示 Tab，关闭前搜到的旧结果也一并隐藏。
    const onlineProviders = providerManager.getEnabledOnline(this.settings);
    const enabledIds = new Set(onlineProviders.map((provider) => provider.id));
    const enabledResults = progress.results.filter((result) => {
      const provider = providerManager.get(result.providerId);
      // 未知来源（历史数据）保持原样；已知的在线来源按其启用状态过滤。
      if (!provider || provider.id === "local") return true;
      return enabledIds.has(provider.id);
    });
    // 再用番号对字幕标题做一次贪婪过滤（不区分大小写）；列表、Tab 数量、标题数量都用过滤后的结果。
    const results = filterResultsByCode(enabledResults, progress.code);
    // 来源状态 chip 上的数量也改成过滤后的数量，避免和 Tab 数字对不上。
    const countByProvider = new Map<string, number>();
    for (const result of results) {
      countByProvider.set(result.providerId, (countByProvider.get(result.providerId) ?? 0) + 1);
    }
    const states = Object.values(progress.providerStates).map((state) =>
      state.status === "success" || state.status === "no-results"
        ? {...state, resultCount: countByProvider.get(state.providerId) ?? 0}
        : state);

    const filter = this.sourceFilter;
    const visibleResults =
        filter === "all"
            ? results
            : results.filter((result) => result.providerId === filter);

    const section = div("section");
    const title = div("section-title");
    title.appendChild(document.createTextNode(
      progress.done
        ? `在线结果（${results.length}）`
        : "在线搜索结果…",
    ));
    section.appendChild(title);

    section.appendChild(this.renderSourceTabs(onlineProviders, results, states));

    const stateRow = div("row");
    stateRow.style.flexWrap = "wrap";
    stateRow.style.gap = "4px";
    for (const state of states) {
      stateRow.appendChild(this.providerChip(state));
    }
    if (stateRow.childElementCount > 0) section.appendChild(stateRow);

    if (visibleResults.length === 0) {
      const emptyInfo = this.describeEmptyOnlineResults(filter, progress, results.length);
      const empty = div("empty", emptyInfo.message);
      empty.style.marginTop = "8px";
      section.appendChild(empty);
      if (emptyInfo.showNetworkHint) {
        const hint = div(
            "empty",
            "当前环境无法发起跨域请求（缺少 GM_xmlhttpRequest），通常是开发模式加载器导致。请安装构建产物 dist/115-subtitle-assistant.user.js 后重试。",
        );
        hint.style.marginTop = "4px";
        hint.style.fontSize = "11px";
        hint.style.lineHeight = "1.5";
        section.appendChild(hint);
      }
      return section;
    }

    for (const result of visibleResults) {
      const meta = [
        providerManager.get(result.providerId)?.name ?? result.providerId,
        result.format.toUpperCase(),
        result.language,
        result.matchScore !== undefined ? `匹配 ${Math.round(result.matchScore)}` : undefined,
      ].filter(Boolean).join(" · ");

      section.appendChild(
        this.createSubtitleRow({
          title: result.title,
          meta,
          reasons: result.matchReasons,
          active: this.isResultActive(result),
          actions: [
            { label: "使用", primary: true, onClick: () => this.callbacks.onSelectResult(result) },
            { label: "查看", onClick: () => this.callbacks.onPreviewResult(result) },
            { label: "下载", onClick: () => this.callbacks.onDownloadResult(result) },
          ],
        }),
      );
    }

    return section;
  }

  /**
   * 来源 Tab 行：「全部」+ 每个在线来源，标签带数量，如 `迅雷(10)`。
   * 尚未返回的来源在搜索中显示 `…`；结果数为 0 时照常显示 `(0)`。
   */
  private renderSourceTabs(
      onlineProviders: SubtitleProvider[],
      results: SubtitleSearchResult[],
      states: ProviderState[],
  ): HTMLElement {
    const progress = this.progress;
    const tabsEl = div("source-tabs");
    tabsEl.setAttribute("role", "group");
    tabsEl.setAttribute("aria-label", "字幕来源");

    const countByProvider = new Map<string, number>();
    for (const result of results) {
      countByProvider.set(result.providerId, (countByProvider.get(result.providerId) ?? 0) + 1);
    }
    const stateById = new Map(states.map((state) => [state.providerId, state]));
    const isPending = (providerId: string): boolean => {
      const state = stateById.get(providerId);
      if (state) return state.status === "pending" || state.status === "searching";
      return !progress?.done;
    };

    const entries: Array<{id: string; label: string; countText: string}> = [
      {id: "all", label: "全部", countText: String(results.length)},
      ...onlineProviders.map((provider) => ({
        id: provider.id,
        label: provider.shortName ?? provider.name,
        countText: isPending(provider.id)
            ? "…"
            : String(countByProvider.get(provider.id) ?? 0),
      })),
    ];

    for (const entry of entries) {
      const active = this.sourceFilter === entry.id;
      const button = document.createElement("button");
      button.type = "button";
      button.className = active ? "source-tab active" : "source-tab";
      button.dataset.sourceTab = entry.id;
      button.setAttribute("aria-pressed", String(active));
      button.appendChild(document.createTextNode(entry.label));
      const count = document.createElement("span");
      count.className = "source-count";
      count.textContent = `(${entry.countText})`;
      button.appendChild(count);
      button.addEventListener("click", () => {
        if (this.sourceFilter === entry.id) return;
        this.sourceFilter = entry.id;
        this.requestRender(["subs"]);
      });
      tabsEl.appendChild(button);
    }

    return tabsEl;
  }

  /** 在线结果为空时的提示：区分「搜索中 / 番号过滤后为空 / 当前来源失败 / 当前来源无结果 / 全部失败」。 */
  private describeEmptyOnlineResults(
      filter: string,
      progress: SearchProgress,
      matchedCount: number,
  ): {message: string; showNetworkHint: boolean} {
    const states = Object.values(progress.providerStates);
    if (!progress.done) return {message: "正在搜索，请稍候…", showNetworkHint: false};

    const code = progress.code?.trim();
    if (code && matchedCount === 0 && progress.results.length > 0) {
      return {
        message: `没有标题包含番号 ${code} 的字幕（已过滤 ${progress.results.length} 条不相关结果）`,
        showNetworkHint: false,
      };
    }

    if (filter !== "all") {
      const provider = providerManager.get(filter);
      const name = provider?.shortName ?? provider?.name ?? filter;
      const state = progress.providerStates[filter];
      if (!state) return {message: `${name} 未参与本次搜索`, showNetworkHint: false};
      if (state.status === "error" || state.status === "timeout") {
        const reason = state.errorMessage ? `：${state.errorMessage}` : "";
        return {
          message: `${name} 搜索失败${reason}`,
          showNetworkHint: state.errorCode === "NETWORK_UNAVAILABLE",
        };
      }
      return {message: `${name} 没有搜索到字幕`, showNetworkHint: false};
    }

    if (providerManager.getEnabledOnline(this.settings).length === 0) {
      return {
        message: "未开启任何字幕来源，请在「设置」页的字幕来源中开启",
        showNetworkHint: false,
      };
    }
    const allFailed =
        states.length > 0 && states.every((s) => s.status === "error" || s.status === "timeout");
    const networkUnavailable =
        allFailed && states.every((s) => s.errorCode === "NETWORK_UNAVAILABLE");
    return {
      message: allFailed ? "所有字幕来源都搜索失败" : "没有搜索到字幕",
      showNetworkHint: networkUnavailable,
    };
  }

  /**
   * 同番号缓存复用区：当其他视频文件缓存过同一番号的字幕、而当前视频还没选字幕时出现。
   * 必须用户点击「复用」才生效，不会静默共享。
   */
  private renderSameCodeList(): HTMLElement | null {
    if (this.sameCodeSubtitles.length === 0 || this.currentSubtitleId) return null;
    const code = this.identity?.code ?? "";
    const section = div("section");
    section.appendChild(
        div("section-title", `同番号缓存可复用（${this.sameCodeSubtitles.length}）`),
    );
    section.appendChild(
        div(
            "info",
            `以下缓存来自同番号 ${code} 的其他视频文件；点「复用」会为当前视频复制一份并选中，原视频的缓存保留。`,
        ),
    );
    for (const sub of this.sameCodeSubtitles) {
      const meta = `${sub.format.toUpperCase()} · ${sub.cueCount} 条 · ${formatSize(sub.rawBlob.size)} · ${providerManager.get(sub.providerId)?.name ?? sub.providerId}`;
      section.appendChild(
          this.createSubtitleRow({
            title: sub.title,
            meta,
            actions: [
              {
                label: "复用",
                primary: true,
                onClick: () => this.callbacks.onReuseSameCodeSubtitle(sub),
              },
              {
                label: "查看",
                onClick: () => {
                  void this.previewCached(sub);
                },
              },
            ],
          }),
      );
    }
    return section;
  }

  private renderCachedList(): HTMLElement | null {
    if (this.cachedSubtitles.length === 0 && this.remoteSubtitles.length === 0) return null;

    const section = div("section");

    if (this.cachedSubtitles.length > 0) {
      section.appendChild(div("section-title", `已缓存（${this.cachedSubtitles.length}）`));
      for (const sub of this.cachedSubtitles) {
        const meta = `${sub.format.toUpperCase()} · ${sub.cueCount} 条 · ${formatSize(sub.rawBlob.size)} · ${providerManager.get(sub.providerId)?.name ?? sub.providerId}`;
        section.appendChild(
            this.createSubtitleRow({
              title: sub.title,
              meta,
              active: sub.id === this.currentSubtitleId,
              actions: [
                {label: "使用", primary: true, onClick: () => this.callbacks.onSelectCachedSubtitle(sub)},
                {
                  label: "查看", onClick: () => {
                    void this.previewCached(sub);
                  }
                },
                {label: "删除", danger: true, onClick: () => this.callbacks.onDeleteSubtitle(sub.id)},
              ],
            }),
        );
      }
    }

    if (this.remoteSubtitles.length > 0) {
      // 跨播放域名的缓存索引平时不占位置：默认折叠成一行，需要时再展开恢复。
      const isRestorable = (sub: RemoteSubtitleMeta): boolean => {
        const provider = providerManager.get(sub.providerId);
        return Boolean(sub.sourceResult && provider && providerManager.isEnabled(provider, this.settings));
      };
      const restorableCount = this.remoteSubtitles.filter(isRestorable).length;
      const total = this.remoteSubtitles.length;

      const details = document.createElement("details");
      details.className = "remote-group";
      const summary = document.createElement("summary");
      summary.className = "remote-summary";
      summary.textContent =
          restorableCount === total
              ? `其他播放域名缓存（${total} 条可恢复）`
              : `其他播放域名缓存（${total} 条，${restorableCount} 条可恢复）`;
      details.appendChild(summary);
      details.appendChild(
          div("info", "来自其他 115 播放域名的索引；恢复时会重新下载字幕文件，不会复制本地 Blob。"),
      );
      for (const sub of this.remoteSubtitles) {
        const provider = providerManager.get(sub.providerId);
        const restorable = isRestorable(sub);
        const providerName = provider?.name ?? sub.providerId;
        const meta = `${providerName} · ${sub.format.toUpperCase()} · ${sub.cueCount} 条 · ${formatSize(sub.size)} · ${sub.origin}`;
        details.appendChild(
            this.createSubtitleRow({
              title: sub.title,
              meta,
              actions: restorable
                  ? [{label: "恢复", primary: true, onClick: () => this.callbacks.onRestoreRemote(sub)}]
                  : [
                    {
                      label: "说明",
                      onClick: () =>
                          this.showToast(
                              !sub.sourceResult
                                  ? "这条字幕来自本地导入，无法在另一播放域名自动恢复；请在原域名使用或重新导入文件。"
                                  : "这条字幕的来源已禁用或不可用，启用对应字幕来源后才能恢复。",
                              "warn",
                          ),
                    },
                  ],
            }),
        );
      }
      section.appendChild(details);
    }

    return section;
  }
  private async previewCached(record: SubtitleRecord): Promise<void> {
    // 预览用解析后的 Cue 重建：序号与时间轴合并在一行，字幕正文另起一行。
    // 只有解析结果为空时才回退到原始文件文本，避免出现空白弹层。
    let content = formatCuesWithTimestamps(record.cues);
    if (!content.trim()) {
      try {
        content = decodeRawSubtitle(await record.rawBlob.arrayBuffer(), record.encoding);
      } catch {
        content = "";
      }
    }
    this.showPreview(record.title, limitPreviewText(content.trim() ? content : "（无字幕内容）"));
  }

  /** 外观页顶部的字幕样式实时预览。样式规则由 buildSubtitleCss 生成，与播放器 overlay 同源。 */
  private createStylePreview(style: SubtitleStyleSettings): HTMLElement {
    const wrap = div("style-preview-wrap");
    const head = div("style-preview-head");
    head.appendChild(div("section-title", "实时预览"));
    head.appendChild(div("style-preview-hint", "按 800px 宽视频等比缩小"));
    wrap.appendChild(head);

    const box = div("style-preview");
    box.setAttribute("role", "img");
    box.setAttribute("aria-label", "字幕样式实时预览");
    const stage = div("style-preview-stage");
    const line = div("style-preview-line");
    line.textContent = STYLE_PREVIEW_SAMPLE;
    stage.appendChild(line);
    box.appendChild(stage);
    wrap.appendChild(box);

    const styleEl = document.createElement("style");
    wrap.appendChild(styleEl);
    this.stylePreviewStyleEl = styleEl;
    this.updateStylePreview(style);
    return wrap;
  }

  /** 按当前设置（叠加尚未落盘的本地补丁）刷新预览样式。 */
  private updateStylePreview(baseStyle?: SubtitleStyleSettings): void {
    if (this.activeTab !== "style" || !this.stylePreviewStyleEl) return;
    const style = baseStyle ?? this.settings?.style;
    if (!style) return;
    const merged = this.stylePreviewPatch ? { ...style, ...this.stylePreviewPatch } : style;
    this.stylePreviewStyleEl.textContent = buildSubtitleCss(merged, {
      scale: STYLE_PREVIEW_SCALE,
      stageClass: "style-preview-stage",
      lineClass: "style-preview-line",
    });
  }

  /** 控件输入时先本地预览，不等设置落盘；持久化完成后由 settlePreviewPatch 归位。 */
  private applyPreviewPatch(patch: Partial<SubtitleStyleSettings>): void {
    if (this.activeTab !== "style") return;
    this.stylePreviewPatch = { ...(this.stylePreviewPatch ?? {}), ...patch };
    this.updateStylePreview();
  }

  private renderStyleTab(): HTMLElement {
    const pane = div("tab-pane");
    const style = this.settings?.style;

    if (!style) {
      pane.appendChild(div("empty", "设置尚未加载"));
      return pane;
    }

    // 实时预览固定在顶部：调整下方任意样式滑块都能立即看到结果。
    pane.appendChild(this.createStylePreview(style));

    // 文字
    const textSection = div("section");
    textSection.appendChild(div("section-title", "文字"));
    textSection.appendChild(this.fontRow(normalizeFontFamily(style.fontFamily)));
    textSection.appendChild(this.sliderRow("字号", style.fontSize, 16, 72, 1, (v) => ({ fontSize: v })));
    textSection.appendChild(this.sliderRow("行间距", style.lineHeight, 1, 2.4, 0.1, (v) => ({ lineHeight: v })));
    textSection.appendChild(this.colorRow("字体颜色", style.color, (v) => ({ color: v })));
    pane.appendChild(textSection);

    // 描边与阴影
    const outlineSection = div("section");
    outlineSection.appendChild(div("section-title", "描边与阴影"));
    outlineSection.appendChild(this.sliderRow("描边宽度", style.outlineWidth, 0, 6, 1, (v) => ({ outlineWidth: v })));
    outlineSection.appendChild(this.colorRow("描边颜色", style.outlineColor, (v) => ({ outlineColor: v })));
    const shadowRow = div("row");
    shadowRow.appendChild(div("field-label", "文字阴影"));
    const shadowToggle = btn("btn btn-ghost btn-sm", style.shadow ? "已开启" : "已关闭", () => {
      const next = !(this.settings?.style.shadow ?? true);
      shadowToggle.textContent = next ? "已开启" : "已关闭";
      shadowToggle.setAttribute("aria-pressed", String(next));
      this.applyPreviewPatch({ shadow: next });
      this.callbacks.onStyleChange({ shadow: next });
    });
    shadowToggle.setAttribute("aria-pressed", String(style.shadow));
    shadowRow.appendChild(shadowToggle);
    outlineSection.appendChild(shadowRow);
    pane.appendChild(outlineSection);

    // 背景
    const backgroundSection = div("section");
    backgroundSection.appendChild(div("section-title", "背景"));
    backgroundSection.appendChild(this.colorRow("背景颜色", style.backgroundColor, (v) => ({ backgroundColor: v })));
    backgroundSection.appendChild(this.sliderRow("背景透明", style.backgroundOpacity, 0, 100, 1, (v) => ({ backgroundOpacity: v })));
    pane.appendChild(backgroundSection);

    // 布局与位置：滑块和拖动定位放在同一组，避免「调整位置」散落在别处。
    const layoutSection = div("section");
    layoutSection.appendChild(div("section-title", "布局与位置"));
    layoutSection.appendChild(this.sliderRow("最大宽度", style.maxWidthPercent, 30, 100, 1, (v) => ({ maxWidthPercent: v })));
    layoutSection.appendChild(this.sliderRow("垂直位置", style.yPercent, 20, 98, 1, (v) => ({ yPercent: v })));
    layoutSection.appendChild(this.sliderRow("水平位置", style.xPercent, 5, 95, 1, (v) => ({ xPercent: v })));
    const positionRow = div("row");
    const positionBtn = btn(
        "btn btn-ghost btn-sm",
        this.positioning ? "完成定位" : "调整位置",
        () => {
          const next = !this.positioning;
          this.setPositioning(next);
          this.callbacks.onPositioningChange(next);
        },
    );
    positionBtn.setAttribute("aria-pressed", String(this.positioning));
    positionRow.appendChild(positionBtn);
    const positionHint = div("value", "拖动字幕到目标位置");
    positionHint.style.minWidth = "0";
    positionHint.style.flex = "1";
    positionHint.style.textAlign = "left";
    positionRow.appendChild(positionHint);
    layoutSection.appendChild(positionRow);
    layoutSection.appendChild(
        div("info", "定位模式会临时让字幕接收指针事件；按 Esc 或再次点击「完成定位」退出。"),
    );
    pane.appendChild(layoutSection);

    // 时间同步：直接影响字幕显示时机，归到「外观」而不是「设置」。
    pane.appendChild(this.renderOffsetSection());

    return pane;
  }

  /** 字幕时间偏移（原「同步」Tab 的内容，现归入「外观 › 时间同步」）。 */
  private renderOffsetSection(): HTMLElement {
    const sync = this.settings?.sync;
    const offset = sync?.offsetMs ?? 0;
    const step = sync?.stepMs ?? 500;

    const section = div("section");
    section.appendChild(div("section-title", "时间同步"));
    section.appendChild(div("info", "正值表示字幕延后，负值表示字幕提前。"));

    const row = div("row");
    const slider = document.createElement("input");
    slider.type = "range";
    slider.min = "-10000";
    slider.max = "10000";
    slider.step = "100";
    slider.value = String(offset);
    slider.className = "slider";
    slider.setAttribute("aria-label", "字幕时间偏移");
    const value = div("value", formatOffset(offset));
    slider.addEventListener("input", () => {
      value.textContent = formatOffset(Number(slider.value));
      this.callbacks.onOffsetChange(Number(slider.value));
    });
    row.appendChild(slider);
    row.appendChild(value);
    section.appendChild(row);

    const stepRow = div("row");
    stepRow.appendChild(btn("btn btn-ghost btn-sm", `-${step}ms`, () => {
      this.callbacks.onOffsetChange((this.settings?.sync.offsetMs ?? 0) - step);
    }));
    stepRow.appendChild(btn("btn btn-ghost btn-sm", `+${step}ms`, () => {
      this.callbacks.onOffsetChange((this.settings?.sync.offsetMs ?? 0) + step);
    }));
    stepRow.appendChild(btn("btn btn-ghost btn-sm", "重置", () => this.callbacks.onOffsetChange(0)));
    section.appendChild(stepRow);

    return section;
  }

  private renderSettingsTab(): HTMLElement {
    const pane = div("tab-pane");

    // 字幕来源
    const providerSection = div("section");
    providerSection.appendChild(div("section-title", "字幕来源"));
    for (const provider of providerManager.getOnlineProviders()) {
      const enabled = providerManager.isEnabled(provider, this.settings);
      const providerRow = div("row");
      const providerLabel = div("field-label", provider.name);
      providerLabel.style.minWidth = "86px";
      providerRow.appendChild(providerLabel);
      // 本地记录按钮状态，连续快速点击（设置尚未落盘）也能得到正确的开/关结果。
      let toggleEnabled = enabled;
      const toggle = btn(
          "btn btn-ghost btn-sm",
          enabled ? "已开启" : "已关闭",
          () => {
            toggleEnabled = !toggleEnabled;
            toggle.textContent = toggleEnabled ? "已开启" : "已关闭";
            toggle.setAttribute("aria-pressed", String(toggleEnabled));
            this.callbacks.onProviderToggle(provider.id, toggleEnabled);
          },
      );
      toggle.setAttribute("aria-pressed", String(enabled));
      toggle.setAttribute("aria-label", `${provider.name} 字幕源`);
      providerRow.appendChild(toggle);
      providerSection.appendChild(providerRow);
    }
    providerSection.appendChild(
        div("info", "只并发请求并展示已开启的来源；关闭的来源不会出现在结果来源 Tab 中。"),
    );
    const checkRow = div("row");
    checkRow.appendChild(
        btn("btn btn-ghost btn-sm", "检测来源", () => this.callbacks.onCheckProviders()),
    );
    const checkHint = div("value", "检查各字幕来源是否可访问");
    checkHint.style.minWidth = "0";
    checkHint.style.flex = "1";
    checkHint.style.textAlign = "left";
    checkRow.appendChild(checkHint);
    providerSection.appendChild(checkRow);
    pane.appendChild(providerSection);

    // AVSub 账号（可选）：留空按访客请求；填写后自动登录并以登录身份请求/下载。
    const accountSection = div("section");
    accountSection.appendChild(div("section-title", "AVSub 账号（可选）"));
    const savedAccount = this.settings?.accounts.avsub ?? {username: "", password: ""};

    const userRow = div("row");
    userRow.appendChild(div("field-label", "账号"));
    const userInput = document.createElement("input");
    userInput.className = "input";
    userInput.type = "text";
    userInput.autocomplete = "username";
    userInput.placeholder = "邮箱或用户名";
    userInput.setAttribute("aria-label", "AVSub 账号");
    userInput.value = savedAccount.username;
    userInput.style.flex = "1";
    userInput.style.minWidth = "0";
    userRow.appendChild(userInput);
    accountSection.appendChild(userRow);

    const passRow = div("row");
    passRow.appendChild(div("field-label", "密码"));
    const passInput = document.createElement("input");
    passInput.className = "input";
    passInput.type = "password";
    passInput.autocomplete = "current-password";
    passInput.placeholder = "留空则按访客请求";
    passInput.setAttribute("aria-label", "AVSub 密码");
    passInput.value = savedAccount.password;
    passInput.style.flex = "1";
    passInput.style.minWidth = "0";
    passRow.appendChild(passInput);
    accountSection.appendChild(passRow);

    const statusEl = div("info", describeAvsubAuth(this.callbacks.getAvsubAuthState()));
    statusEl.setAttribute("data-role", "avsub-auth-status");
    statusEl.dataset.state = this.callbacks.getAvsubAuthState().state;

    const setStatus = (text: string, state: AvsubAuthStatus["state"]): void => {
      statusEl.textContent = text;
      statusEl.dataset.state = state;
    };
    const refreshStatus = (override?: { ok: boolean; message?: string }): void => {
      const status = this.callbacks.getAvsubAuthState();
      if (!override) {
        setStatus(describeAvsubAuth(status), status.state);
        return;
      }
      if (override.ok) {
        setStatus(override.message ?? describeAvsubAuth(status), status.state);
      } else {
        setStatus(override.message ?? "AVSub 登录失败", "failed");
      }
    };

    const actionRow = div("row");
    const saveBtn = btn("btn btn-sm", "保存并登录", () => {
      const username = userInput.value.trim();
      const password = passInput.value;
      if (!username && !password) {
        void this.callbacks.onAvsubAccountSave("", "").then((res) => refreshStatus(res));
        return;
      }
      if (!username || !password) {
        setStatus("请同时填写账号和密码；两项都留空表示访客模式", "failed");
        return;
      }
      saveBtn.disabled = true;
      saveBtn.textContent = "登录中…";
      setStatus("正在登录 AVSub…", "logging-in");
      void this.callbacks
          .onAvsubAccountSave(username, password)
          .then((res) => refreshStatus(res))
          .catch(() => setStatus("AVSub 登录失败，请稍后重试", "failed"))
          .finally(() => {
            saveBtn.disabled = false;
            saveBtn.textContent = "保存并登录";
          });
    });
    actionRow.appendChild(saveBtn);
    actionRow.appendChild(
        btn("btn btn-ghost btn-sm", "清除账号", () => {
          userInput.value = "";
          passInput.value = "";
          void this.callbacks.onAvsubAccountSave("", "").then((res) => refreshStatus(res));
        }),
    );
    accountSection.appendChild(actionRow);
    accountSection.appendChild(statusEl);
    accountSection.appendChild(
        div(
            "info",
            "账号和密码只保存在本机浏览器存储中，仅用于登录 avsubtitles.com；两项都留空则按访客请求（访客每天下载次数有限）。",
        ),
    );
    pane.appendChild(accountSection);

    // 搜索（全局行为开关）
    const searchSection = div("section");
    searchSection.appendChild(div("section-title", "搜索"));
    const autoRow = div("row");
    autoRow.appendChild(div("field-label", "无缓存自动搜"));
    const autoOn = this.settings?.autoSearch ?? true;
    const autoBtn = btn("btn btn-ghost btn-sm", autoOn ? "已开启" : "已关闭", () => {
      const next = !(this.settings?.autoSearch ?? true);
      autoBtn.textContent = next ? "已开启" : "已关闭";
      autoBtn.setAttribute("aria-pressed", String(next));
      this.callbacks.onAutoSearchChange(next);
    });
    autoBtn.setAttribute("aria-pressed", String(autoOn));
    autoRow.appendChild(autoBtn);
    searchSection.appendChild(autoRow);
    searchSection.appendChild(
        div("info", "先恢复该视频的缓存；没有缓存时才自动搜索，且只搜索、不会自动使用搜索结果。"),
    );
    pane.appendChild(searchSection);

    // 115 自动上传（仅 115.com 播放页生效，使用当前浏览器登录态）
    const uploadSection = div("section");
    uploadSection.appendChild(div("section-title", "115 自动上传"));
    let uploadEnabled = this.settings?.upload.enabled ?? false;
    let uploadAll = this.settings?.upload.uploadAllSameCode ?? false;

    const uploadRow = div("row");
    uploadRow.appendChild(div("field-label", "自动上传字幕"));
    const uploadToggle = btn(
        "btn btn-ghost btn-sm",
        uploadEnabled ? "已开启" : "已关闭",
        () => {
          uploadEnabled = !uploadEnabled;
          uploadToggle.textContent = uploadEnabled ? "已开启" : "已关闭";
          uploadToggle.setAttribute("aria-pressed", String(uploadEnabled));
          this.callbacks.onUploadSettingsChange({enabled: uploadEnabled});
        },
    );
    uploadToggle.setAttribute("aria-pressed", String(uploadEnabled));
    uploadToggle.setAttribute("aria-label", "自动上传字幕到 115 目录");
    uploadRow.appendChild(uploadToggle);
    uploadSection.appendChild(uploadRow);

    const uploadAllRow = div("row");
    uploadAllRow.appendChild(div("field-label", "上传同番号目录"));
    const uploadAllToggle = btn(
        "btn btn-ghost btn-sm",
        uploadAll ? "已开启" : "已关闭",
        () => {
          uploadAll = !uploadAll;
          uploadAllToggle.textContent = uploadAll ? "已开启" : "已关闭";
          uploadAllToggle.setAttribute("aria-pressed", String(uploadAll));
          this.callbacks.onUploadSettingsChange({uploadAllSameCode: uploadAll});
        },
    );
    uploadAllToggle.setAttribute("aria-pressed", String(uploadAll));
    uploadAllToggle.setAttribute("aria-label", "上传到同番号所有文件夹");
    uploadAllRow.appendChild(uploadAllToggle);
    uploadSection.appendChild(uploadAllRow);

    uploadSection.appendChild(
        div(
            "info",
            "开启「自动上传字幕」后，在「字幕」页点击「使用」或「复用」会把字幕文件上传到当前视频所在目录（目录中已有同名字幕时跳过）。",
        ),
    );
    uploadSection.appendChild(
        div(
            "info",
            "再开启「上传同番号目录」后，会先用番号搜索 115 中的目录，贪婪匹配目录名包含番号的文件夹，并把字幕逐个上传到这些目录（含当前目录）。需要当前浏览器已登录 115.com。",
        ),
    );
    pane.appendChild(uploadSection);

    // 快捷键
    const shortcutSection = div("section");
    shortcutSection.appendChild(div("section-title", "快捷键"));
    const shortcutRow = div("row");
    shortcutRow.appendChild(div("field-label", "字幕快捷键"));
    const shortcutEnabled = this.settings?.shortcuts.enabled ?? true;
    const shortcutToggle = btn(
        "btn btn-ghost btn-sm",
        shortcutEnabled ? "已开启" : "已关闭",
        () => {
          const next = !(this.settings?.shortcuts.enabled ?? true);
          shortcutToggle.textContent = next ? "已开启" : "已关闭";
          shortcutToggle.setAttribute("aria-pressed", String(next));
          this.callbacks.onShortcutChange(next);
        },
    );
    shortcutToggle.setAttribute("aria-pressed", String(shortcutEnabled));
    shortcutRow.appendChild(shortcutToggle);
    shortcutSection.appendChild(shortcutRow);
    shortcutSection.appendChild(
        div("info", "Alt+, / Alt+. 调整偏移，Alt+0 重置，Alt+C 开关字幕；输入框中不生效。"),
    );
    pane.appendChild(shortcutSection);

    // 跨播放域名同步：从「缓存」Tab 归位到「设置」，与 Tab 名称名副其实。
    const syncSection = div("section");
    syncSection.appendChild(div("section-title", "跨播放域名同步"));

    const refreshRow = div("row");
    refreshRow.appendChild(
        btn("btn btn-ghost btn-sm", "刷新同步索引", () => this.callbacks.onRefreshSync()),
    );
    const refreshHint = div("value", "重新发布本地索引并读取其他播放域名");
    refreshHint.style.minWidth = "0";
    refreshHint.style.flex = "1";
    refreshHint.style.textAlign = "left";
    refreshRow.appendChild(refreshHint);
    syncSection.appendChild(refreshRow);

    const backfillRow = div("row");
    backfillRow.appendChild(
        btn("btn btn-ghost btn-sm", "补齐来源信息", () => this.callbacks.onBackfillSources()),
    );
    const backfillHint = div("value", "为旧缓存补上下载地址，便于跨域名恢复");
    backfillHint.style.minWidth = "0";
    backfillHint.style.flex = "1";
    backfillHint.style.textAlign = "left";
    backfillRow.appendChild(backfillHint);
    syncSection.appendChild(backfillRow);

    const remoteClearRow = div("row");
    remoteClearRow.appendChild(btn("btn btn-ghost btn-sm", "清理远程索引", () => {
      void this.showConfirm(
          "将删除 GM 存储中其他播放域名的缓存索引，不会删除任何本地字幕。确定继续？",
      ).then((ok) => {
        if (ok) this.callbacks.onClearRemoteSync();
      });
    }));
    const remoteClearHint = div("value", "只删同步索引，不删本地字幕");
    remoteClearHint.style.minWidth = "0";
    remoteClearHint.style.flex = "1";
    remoteClearHint.style.textAlign = "left";
    remoteClearRow.appendChild(remoteClearHint);
    syncSection.appendChild(remoteClearRow);

    pane.appendChild(syncSection);

    return pane;
  }
  private renderCacheTab(): HTMLElement {
    const pane = div("tab-pane");
    const all = this.allCachedSubtitles;

    // 概况
    const overviewSection = div("section");
    overviewSection.appendChild(div("section-title", "缓存概况"));
    const total = this.cacheSummary;
    const currentCount = this.cachedSubtitles.length;
    const remoteText =
        this.remoteSummary.count > 0
            ? `；其他播放域名 ${this.remoteSummary.count} 条 / ${formatSize(this.remoteSummary.bytes)}`
            : "";
    const limitText = this.settings ? `；容量上限 ${formatSize(this.settings.cache.maxBytes)}` : "";
    const summaryText =
        (total.count === currentCount
            ? `本地缓存共 ${total.count} 条字幕，共 ${formatSize(total.bytes)}`
            : `本地缓存共 ${total.count} 条字幕，共 ${formatSize(total.bytes)}；当前视频 ${currentCount} 条`) +
        remoteText +
        limitText;
    overviewSection.appendChild(div("info", summaryText));
    if (this.remoteSummary.count > 0) {
      overviewSection.appendChild(
          div("info", `已通过 GM 同步索引：${this.remoteSummary.origins.join("、")}`),
      );
    }
    overviewSection.appendChild(
        div("info", currentCount > 0
            ? `当前视频有 ${currentCount} 条缓存字幕，可在「字幕」页查看、使用或删除。`
            : "当前视频还没有缓存字幕；在「字幕」页搜索或导入后会自动缓存。"),
    );
    pane.appendChild(overviewSection);

    // 全部缓存字幕不在缓存 Tab 内平铺：改由「字幕」页 / 本页按钮打开独立侧边窗口，
// 支持搜索（不区分大小写）与每页 20 条分页，避免缓存多时页面过长。
    const manageSection = div("section");
    manageSection.appendChild(div("section-title", `缓存字幕（${all.length}）`));
    manageSection.appendChild(
        div(
            "info",
            "全部缓存字幕在独立管理窗口中展示：支持搜索（不区分大小写）、每页 20 条上下翻页、查看、单条导出、勾选批量导出与删除。",
        ),
    );
    const manageRow = div("row");
    const manageBtn = btn("btn btn-ghost btn-sm", "缓存字幕管理", () => this.openCacheManager());
    manageBtn.setAttribute("aria-label", "打开缓存字幕管理");
    manageBtn.title = `在侧边窗口浏览全部 ${all.length} 条缓存字幕`;
    manageRow.appendChild(manageBtn);
    const manageHint = div("value", `共 ${all.length} 条 · 每页 ${CACHE_PAGE_SIZE} 条`);
    manageHint.style.minWidth = "0";
    manageHint.style.flex = "1";
    manageHint.style.textAlign = "left";
    manageRow.appendChild(manageHint);
    manageSection.appendChild(manageRow);
    pane.appendChild(manageSection);

    // 维护（非破坏性 / 可确认的操作）
    const maintainSection = div("section");
    maintainSection.appendChild(div("section-title", "维护"));

    const dedupeRow = div("row");
    dedupeRow.appendChild(btn("btn btn-ghost btn-sm", "缓存字幕去重", () => {
      void this.showConfirm(
          "将按番号合并缓存：同一番号只保留最新的一份字幕，较旧的记录会被删除。\n该操作不可撤销，确定继续？",
      ).then((ok) => {
        if (ok) this.callbacks.onDeduplicateCache();
      });
    }));
    const dedupeHint = div("value", "同一番号只保留最新");
    dedupeHint.style.minWidth = "0";
    dedupeHint.style.flex = "1";
    dedupeHint.style.textAlign = "left";
    dedupeRow.appendChild(dedupeHint);
    maintainSection.appendChild(dedupeRow);

    const cleanupRow = div("row");
    cleanupRow.appendChild(btn("btn btn-ghost btn-sm", "清理未使用缓存", () => {
      const days = this.settings?.cache.cleanupAfterDays ?? 90;
      void this.showConfirm(
          `将删除超过 ${days} 天未使用、且非当前播放的字幕，确定继续？`,
      ).then((ok) => {
        if (ok) this.callbacks.onCleanupCache();
      });
    }));
    const cleanupHint = div(
        "value",
        `超过 ${this.settings?.cache.cleanupAfterDays ?? 90} 天未使用`,
    );
    cleanupHint.style.minWidth = "0";
    cleanupHint.style.flex = "1";
    cleanupHint.style.textAlign = "left";
    cleanupRow.appendChild(cleanupHint);
    maintainSection.appendChild(cleanupRow);

    pane.appendChild(maintainSection);

    // 危险操作：不可撤销的全量清空单独隔开，避免和常规维护按钮挨在一起误点。
    const dangerSection = div("section");
    dangerSection.appendChild(div("section-title", "危险操作"));
    const clearRow = div("row");
    clearRow.appendChild(btn("btn btn-danger btn-sm", "一键清空全部缓存", () => {
      void this.showConfirm(
          "将删除全部本地缓存字幕（含字幕文件与视频绑定），该操作不可撤销。确定清空？",
      ).then((ok) => {
        if (ok) this.callbacks.onClearCache();
      });
    }));
    const clearHint = div("value", "删除全部本地缓存字幕与绑定");
    clearHint.style.minWidth = "0";
    clearHint.style.flex = "1";
    clearHint.style.textAlign = "left";
    clearRow.appendChild(clearHint);
    dangerSection.appendChild(clearRow);
    pane.appendChild(dangerSection);

    return pane;
  }

  private fontRow(current: string): HTMLElement {
    const row = div("row");
    row.appendChild(div("field-label", "字体"));

    const select = document.createElement("select");
    select.className = "input";
    select.setAttribute("aria-label", "字幕字体");

    for (const preset of FONT_PRESETS) {
      const option = document.createElement("option");
      option.value = preset.fontFamily;
      option.textContent = preset.label;
      select.appendChild(option);
    }

    // 旧配置里保存的可能是自定义/已下线的字体栈，保留为一项避免选择被静默改掉。
    if (!findFontPreset(current)) {
      const custom = document.createElement("option");
      custom.value = current;
      custom.textContent = `自定义（${current.split(",")[0].replace(/["']/g, "")}）`;
      select.appendChild(custom);
    }

    select.value = current;
    select.addEventListener("change", () => {
      const patch = {fontFamily: select.value};
      this.applyPreviewPatch(patch);
      this.callbacks.onStyleChange(patch);
    });

    row.appendChild(select);
    return row;
  }

  private sliderRow(
    label: string,
    value: number,
    min: number,
    max: number,
    step: number,
    toPatch: (value: number) => Partial<SubtitleStyleSettings>,
  ): HTMLElement {
    const row = div("row");
    row.appendChild(div("field-label", label));

    const slider = document.createElement("input");
    slider.type = "range";
    slider.className = "slider";
    slider.min = String(min);
    slider.max = String(max);
    slider.step = String(step);
    slider.value = String(value);
    slider.setAttribute("aria-label", label);

    const valueEl = div("value", String(value));
    slider.addEventListener("input", () => {
      const next = Number(slider.value);
      valueEl.textContent = String(next);
      const patch = toPatch(next);
      // 先更新本地预览，再交给应用层落盘；这样拖动过程中预览不会等异步存储。
      this.applyPreviewPatch(patch);
      this.callbacks.onStyleChange(patch);
    });

    row.appendChild(slider);
    row.appendChild(valueEl);
    return row;
  }

  private colorRow(
    label: string,
    value: string,
    toPatch: (value: string) => Partial<SubtitleStyleSettings>,
  ): HTMLElement {
    const row = div("row");
    row.appendChild(div("field-label", label));

    const input = document.createElement("input");
    input.type = "color";
    input.value = value;
    input.setAttribute("aria-label", label);
    input.className = "color-input";
    const text = div("value", value.toUpperCase());
    text.style.minWidth = "70px";
    input.addEventListener("input", () => {
      text.textContent = input.value.toUpperCase();
      // 取色器拖动时只做本地即时预览；松手触发 change 后再持久化。
      this.applyPreviewPatch(toPatch(input.value));
    });
    input.addEventListener("change", () => this.callbacks.onStyleChange(toPatch(input.value)));

    row.appendChild(input);
    row.appendChild(text);
    return row;
  }

  private providerChip(state: ProviderState): HTMLElement {
    const name = providerManager.get(state.providerId)?.name ?? state.providerId;
    const { label, tone } = describeProviderState(state);
    const chip = document.createElement("span");
    chip.className = `chip chip-${tone}`;
    chip.textContent = `${name} ${label}`;
    if (state.errorMessage) chip.title = state.errorMessage;
    return chip;
  }

  private isResultActive(result: SubtitleSearchResult): boolean {
    if (this.activeResultKey) return resultIdentityKey(result) === this.activeResultKey;
    // 自动恢复缓存或刷新列表后，若当前缓存记录了来源快照，也能高亮对应在线结果。
    const current = this.cachedSubtitles.find((item) => item.id === this.currentSubtitleId);
    return !!current?.sourceResult && resultIdentityKey(current.sourceResult) === resultIdentityKey(result);
  }

  private createSubtitleRow(opts: {
    title: string;
    meta: string;
    active?: boolean;
    reasons?: string[];
    actions: Array<{ label: string; title?: string; primary?: boolean; danger?: boolean; onClick: () => void }>;
  }): HTMLElement {
    const active = opts.active === true;
    const row = div(`result${active ? " active" : ""}`);

    const head = div("result-head");
    const titleWrap = div("result-title-wrap");
    const titleEl = div("result-title", opts.title);
    // 超长文件名被省略后，悬停仍能看到完整名称和评分原因。
    const reasons = opts.reasons?.filter(Boolean) ?? [];
    titleEl.title = reasons.length > 0
        ? `${opts.title}\n匹配原因：${reasons.join("；")}`
        : opts.title;
    titleWrap.appendChild(titleEl);
    if (active) {
      const badge = document.createElement("span");
      badge.className = "badge-active";
      badge.textContent = "使用中";
      titleWrap.appendChild(badge);
    }
    head.appendChild(titleWrap);

    const actions = div("result-actions");
    for (const action of opts.actions) {
      const classes = ["btn", "btn-sm"];
      // 主操作（使用/载入）用实心强调色，其余用描边按钮，形成清晰的主次层级。
      if (!action.primary) classes.push("btn-ghost");
      if (action.danger) classes.push("btn-danger");
      // 当前字幕的「使用」按钮改成不可点的「已使用」，
      // 避免用户重复点击后仍不确定到底有没有生效。
      const alreadyActive = active && action.primary;
      if (alreadyActive) classes.push("btn-active");
      const button = btn(classes.join(" "), alreadyActive ? "已使用" : action.label, action.onClick);
      button.title = action.title ?? action.label;
      if (alreadyActive) button.disabled = true;
      actions.appendChild(button);
    }
    head.appendChild(actions);
    row.appendChild(head);
    row.appendChild(div("result-meta", opts.meta));
    return row;
  }

  /**
   * 底部浮层提示。用于「使用」之后给出明确反馈：
   * 字幕已生效，但当前暂停点可能正好落在两条字幕的间隙里。
   */
  showToast(message: string, tone: "success" | "warn" = "success"): void {
    if (!this.root) return;
    this.clearToast();

    const el = div(tone === "warn" ? "toast warn" : "toast", message);
    el.setAttribute("role", "status");
    el.setAttribute("aria-live", "polite");
    el.setAttribute("aria-atomic", "true");
    this.root.appendChild(el);
    this.toastEl = el;
    // 强制一次重排，让 opacity/transform 过渡真正生效。
    void el.offsetWidth;
    el.classList.add("show");

    this.toastTimer = window.setTimeout(() => {
      el.classList.remove("show");
      this.toastTimer = window.setTimeout(() => {
        el.remove();
        if (this.toastEl === el) this.toastEl = null;
        this.toastTimer = null;
      }, 200);
    }, 2600);
  }

  private clearToast(): void {
    if (this.toastTimer !== null) {
      window.clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    this.toastEl?.remove();
    this.toastEl = null;
  }

  private strong(text: string): HTMLElement {
    const el = document.createElement("b");
    el.textContent = text;
    return el;
  }

  /**
   * 面板锚定在 `CC` 按钮上方。
   *
   * 不能只用 `bottom` 定位：115 的控制栏会自动隐藏，隐藏时按钮的
   * `getBoundingClientRect()` 会退化（top/height 接近 0），按 `bottom` 计算会把
   * 整个面板推到视口上方（实测 y = -429）。这里统一用 `top/left` 计算并做视口钳制，
   * 上方放不下时改为向按钮下方展开。
   */
  private positionPanel(): void {
    const panel = this.panelEl;
    if (!panel) return;
    this.syncHostAttachment();

    const margin = 8;
    const width = panel.offsetWidth || 400;
    const height = panel.offsetHeight || 420;
    const anchor = this.nativeToggle?.anchor;
    const anchorRect = anchor?.isConnected ? anchor.getBoundingClientRect() : null;
    const hasAnchor = !!anchorRect && anchorRect.width > 0 && anchorRect.height > 0;

    if (hasAnchor && anchorRect) {
      this.lastAnchorRect = {
        right: anchorRect.right,
        top: anchorRect.top,
        bottom: anchorRect.bottom,
      };
    }

    // 控制栏隐藏时按钮 rect 不可用，退回最近一次有效锚点，避免面板跳到角落。
    const usable = hasAnchor && anchorRect
        ? {right: anchorRect.right, top: anchorRect.top, bottom: anchorRect.bottom}
        : this.lastAnchorRect;

    let left: number;
    let top: number;

    if (usable) {
      left = usable.right - width;
      top = usable.top - height - 10;
      // 上方空间不足时改为向下展开。
      if (top < margin) top = usable.bottom + 10;
    } else {
      left = window.innerWidth - width - 16;
      top = window.innerHeight - height - 16;
    }

    left = Math.min(Math.max(margin, left), Math.max(margin, window.innerWidth - width - margin));
    top = Math.min(Math.max(margin, top), Math.max(margin, window.innerHeight - height - margin));

    panel.style.left = `${Math.round(left)}px`;
    panel.style.top = `${Math.round(top)}px`;
    panel.style.right = "auto";
    panel.style.bottom = "auto";
    this.positionCacheManager();
  }

  /**
   * 缓存字幕管理窗口紧挨主面板左侧（空间不足时放右侧），顶部对齐并钳制在视口内。
   * 主面板重绘/窗口变化时由 positionPanel 统一触发。
   */
  private positionCacheManager(): void {
    const drawer = this.cacheDrawerEl;
    const panel = this.panelEl;
    if (!drawer || !panel || !this.cacheManagerOpen) return;

    const margin = 8;
    const gap = 8;
    const panelRect = panel.getBoundingClientRect();
    const drawerWidth = drawer.offsetWidth || 440;
    const drawerHeight = drawer.offsetHeight || 420;

    let left = panelRect.left - gap - drawerWidth;
    if (left < margin) {
      const onRight = panelRect.right + gap;
      if (onRight + drawerWidth <= window.innerWidth - margin) left = onRight;
    }
    left = Math.min(
        Math.max(margin, left),
        Math.max(margin, window.innerWidth - drawerWidth - margin),
    );
    let top = panelRect.top;
    top = Math.min(
        Math.max(margin, top),
        Math.max(margin, window.innerHeight - drawerHeight - margin),
    );

    drawer.style.left = `${Math.round(left)}px`;
    drawer.style.top = `${Math.round(top)}px`;
    drawer.style.right = "auto";
    drawer.style.bottom = "auto";
  }

  private teardownPlayerControls(): void {
    this.playerBarObserver?.disconnect();
    this.playerBarObserver = null;
    this.nativeToggle?.container.remove();
    this.nativeToggle = null;
    this.lastAnchorRect = null;
    this.playerRoot = null;
  }

  dispose(): void {
    this.teardownPlayerControls();
    document.removeEventListener("pointerdown", this.handleDocumentPointerDown, true);
    document.removeEventListener("keydown", this.handleDocumentKeyDown, true);
    document.removeEventListener("fullscreenchange", this.handleFullscreenChange);
    window.removeEventListener("resize", this.handleViewportChange);
    window.removeEventListener("scroll", this.handleViewportChange, true);
    this.closePreview();
    this.closeConfirm(false);
    this.clearToast();
    this.container?.remove();
    this.container = null;
    this.host = null;
    this.root = null;
    this.panelEl = null;
    this.bodyEl = null;
    this.tabEls.clear();
    this.statusPill = null;
    this.cacheDrawerEl = null;
    this.cacheDrawerContentEl = null;
    this.cacheSearchInputEl = null;
    this.cacheManagerOpen = false;
    this.activeResultKey = null;
    this.stylePreviewStyleEl = null;
    this.stylePreviewPatch = null;
  }
}

function describeAvsubAuth(status: AvsubAuthStatus): string {
  switch (status.state) {
    case "logged-in":
      return `已登录：${status.username ?? ""}`;
    case "logging-in":
      return "正在登录 AVSub…";
    case "failed":
      return status.message ?? "AVSub 登录失败";
    case "idle":
      return `已填写账号 ${status.username ?? ""}，尚未登录（搜索或下载时会自动登录）`;
    default:
      return "未填写账号，按访客请求";
  }
}

function describeProviderState(state: ProviderState): { label: string; tone: "success" | "error" | "busy" } {
  switch (state.status) {
    case "success":
      return { label: `✓ ${state.resultCount}`, tone: "success" };
    case "no-results":
      return { label: "无结果", tone: "success" };
    case "error":
      return { label: "失败", tone: "error" };
    case "timeout":
      return { label: "超时", tone: "error" };
    case "pending":
      return { label: "等待", tone: "busy" };
    case "searching":
    default:
      return { label: "搜索中", tone: "busy" };
  }
}

function resultIdentityKey(result: Pick<SubtitleSearchResult, "providerId" | "sourceId" | "title">): string {
  return `${result.providerId}\u0000${result.sourceId || result.title}`;
}

function formatCacheDate(timestamp: number): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function formatOffset(offsetMs: number): string {
  const sign = offsetMs > 0 ? "+" : "";
  return `${sign}${(offsetMs / 1000).toFixed(1)}s`;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function sourceLabel(source: VideoIdentity["source"]): string {
  switch (source) {
    case "115-dom":
      return "115 页面";
    case "media-element":
      return "播放器";
    case "manual":
      return "手动";
    default:
      return source;
  }
}
