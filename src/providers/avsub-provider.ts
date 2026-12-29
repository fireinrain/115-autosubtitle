import type {
  SubtitleProvider,
  SubtitleSearchQuery,
  SubtitleSearchResult,
  SubtitleDownload,
} from "./provider";
import type { SubtitleFormat } from "../subtitle/subtitle-model";
import { gmRequestClient } from "../network/gm-request";
import { logger } from "../utils/logger";
import { SubtitleError } from "../utils/errors";
import { computeChecksum } from "../utils/hash";
import { readZipEntries } from "../utils/zip-read";

/**
 * AVSub = AVSubtitles（www.avsubtitles.com）。
 *
 * 站点协议（2026-12 实测）：
 * 1. 搜索：GET /search_results.php?search=<番号>，关键词必须带连字符（`IPX-743`；
 *    `IPX743`、`IPX-743-C` 都返回 no subtitles match your request）。
 *    结果卡片：.card h5 a[href^="/movie"]。
 * 2. 影片页：/movie<id>/<slug>，表格 #subtitles_list 每行一条字幕，列为
 *    语言 / 详情链接 / 名称 / 评分 / 可靠性 / 下载数 / 上传者 / 格式。
 * 3. 详情页：.../subtitles/<lang>/<subid>，表单 action=/download_page.php 带 subid 与 revid。
 * 4. 下载：先 GET /download_page.php?subid=&revid= 建立会话（下发 PHPSESSID），
 *    再 GET /download_sub.php?subid=&revid= 得到 ZIP（含一个 srt）。
 *    缺 revid 或少会话 Cookie 都会 302 到 error_403.php。
 * 5. 登录（用户可选）：POST /login_do.php，字段 inputLogin / inputPassword /
 *    remember_me / redirect；成功后会沿用同一 PHPSESSID 的登录会话。
 *    失败时 302 回 /login.php 并提示 "Sorry, wrong username or password."。
 *    未登录访客每天只能下载 5 条字幕，超限时 download_sub.php 返回 HTTP 200 的
 *    HTML 限流提示（不是 ZIP），需要识别并把站点原话展示给用户。
 */

const BASE_URL = "https://www.avsubtitles.com";
const ALLOWED_HOSTS = ["www.avsubtitles.com", "avsubtitles.com"];

/** 搜索页最多取前几个影片；番号精确匹配的通常只有 1 个。 */
const MAX_MOVIES = 4;
/** 汇总后的结果上限，防止多语言字幕撑爆列表。 */
const MAX_RESULTS = 24;
const MAX_CONCURRENT_MOVIES = 3;
const MAX_SUBTITLE_BYTES = 8 * 1024 * 1024;
const MAX_UNZIPPED_BYTES = 16 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 32;

const SUPPORTED_FORMATS: ReadonlySet<string> = new Set(["srt", "vtt", "ass", "ssa"]);
const FORMAT_PREFERENCE: SubtitleFormat[] = ["srt", "ass", "ssa", "vtt"];

const LANGUAGE_NAMES: Record<string, string> = {
  zh: "中文",
  ja: "日语",
  en: "英语",
  ko: "韩语",
  th: "泰语",
  vi: "越南语",
  es: "西班牙语",
  fr: "法语",
  de: "德语",
  ru: "俄语",
  pt: "葡萄牙语",
  it: "意大利语",
  ar: "阿拉伯语",
  id: "印尼语",
  tr: "土耳其语",
  el: "希腊语",
  pl: "波兰语",
  nl: "荷兰语",
  sv: "瑞典语",
  hu: "匈牙利语",
  cs: "捷克语",
  ro: "罗马尼亚语",
  da: "丹麦语",
  fi: "芬兰语",
  no: "挪威语",
  he: "希伯来语",
  uk: "乌克兰语",
  hi: "印地语",
  ms: "马来语",
  fil: "菲律宾语",
  tl: "菲律宾语",
  bn: "孟加拉语",
  fa: "波斯语",
  "zh-tw": "繁体中文",
  "zh-cn": "简体中文",
};

/** 评分 pill 权重：Perfect 5 / Correct 4 / Draft 2 / Wrong 1（站点的语义近似）。 */
const RATING_WEIGHTS: Record<string, number> = {
  wrong: 1,
  draft: 2,
  correct: 4,
  perfect: 5,
};

const RATING_CLASS_KEYS: Record<string, string> = {
  red: "wrong",
  orange: "draft",
  blue: "correct",
  green: "perfect",
};

interface MovieCandidate {
  title: string;
  url: URL;
}

interface DownloadIds {
  subid: string;
  revid: string;
}

/** 内部行模型：带上站点语言代码，用于按用户语言偏好排序。 */
interface SubtitleRow {
  result: SubtitleSearchResult;
  langCode: string;
}

/** AVSub 账号的登录状态（供设置页展示；不包含密码）。 */
export type AvsubAuthState = "guest" | "idle" | "logging-in" | "logged-in" | "failed";

export interface AvsubAuthStatus {
  state: AvsubAuthState;
  username?: string;
  message?: string;
}

/** 单次下载流程的结果：失败时带回给用户看的可读原因（限流页、403 页等）。 */
type DownloadAttempt =
  | { ok: true; value: SubtitleDownload }
  | { ok: false; message: string };

export class AvSubProvider implements SubtitleProvider {
  readonly id = "avsub";
  readonly name = "AVSub";
  /** 默认只开启迅雷字幕和 SubtitleCat；AVSubtitles 需要用户在「设置 → 字幕来源」里手动开启。 */
  readonly enabledByDefault = false;

  /** 用户填写的可选账号；仅在内存中持有，持久化由应用层设置负责，绝不写入日志。 */
  private account: { username: string; password: string } | null = null;
  private authState: AvsubAuthState = "guest";
  private authMessage: string | null = null;
  private loginPromise: Promise<void> | null = null;

  /** 应用层在设置加载/修改时同步账号；两项任一为空即视为访客模式。 */
  setAccount(username: string, password: string): void {
    const nextUser = username.trim();
    const next = nextUser && password ? { username: nextUser, password } : null;
    const same =
      (this.account?.username ?? "") === (next?.username ?? "") &&
      (this.account?.password ?? "") === (next?.password ?? "");
    this.account = next;
    if (!next) {
      this.authState = "guest";
      this.authMessage = null;
      this.loginPromise = null;
      return;
    }
    if (!same) {
      this.authState = "idle";
      this.authMessage = null;
      this.loginPromise = null;
    }
  }

  getAuthStatus(): AvsubAuthStatus {
    return {
      state: this.authState,
      username: this.account?.username,
      message: this.authMessage ?? undefined,
    };
  }

  /**
   * 立即用已配置的账号登录（设置页「保存并登录」与下载重试都会调用）。
   * 并发调用共享同一个登录请求；失败抛 PROVIDER_AUTH_FAILED，不泄露密码。
   */
  loginNow(): Promise<void> {
    if (!this.account) {
      this.authState = "guest";
      return Promise.reject(new SubtitleError("PROVIDER_AUTH_FAILED", "未填写 AVSub 账号"));
    }
    if (this.loginPromise) return this.loginPromise;

    const account = this.account;
    this.authState = "logging-in";
    this.authMessage = null;
    const promise = this.performLogin(account)
      .then(() => {
        this.authState = "logged-in";
        this.authMessage = null;
        logger.debug("[avsub] 登录成功，后续请求将携带登录会话");
      })
      .catch((e) => {
        const message = e instanceof SubtitleError ? e.message : "AVSub 登录失败";
        this.authState = "failed";
        this.authMessage = message;
        logger.debug(`[avsub] 登录失败：${message}`);
        throw e instanceof SubtitleError ? e : new SubtitleError("PROVIDER_AUTH_FAILED", "AVSub 登录失败", e);
      })
      .finally(() => {
        this.loginPromise = null;
      });
    this.loginPromise = promise;
    return promise;
  }

  /** 有账号且尚未登录时自动登录；没有账号直接跳过（访客模式）。 */
  private async ensureLoggedIn(): Promise<void> {
    if (!this.account || this.authState === "logged-in") return;
    await this.loginNow();
  }

  private async performLogin(account: { username: string; password: string }): Promise<void> {
    const data = [
      `inputLogin=${encodeURIComponent(account.username)}`,
      `inputPassword=${encodeURIComponent(account.password)}`,
      "remember_me=remember_me",
      "redirect=",
    ].join("&");
    const resp = await gmRequestClient.request<string>({
      url: `${BASE_URL}/login_do.php`,
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      data,
      responseType: "text",
      timeoutMs: 15000,
      allowedHosts: ALLOWED_HOSTS,
      retry: 0,
    });

    let finalPath = "";
    try {
      finalPath = new URL(resp.finalUrl).pathname;
    } catch {
      // finalUrl 缺失或非法时保持空路径，不按登录页处理。
    }
    const body = resp.body ?? "";
    const wrongCredential = /wrong username or password/i.test(body);
    const backOnLoginPage = /\/login\.php$/i.test(finalPath) || /name=["']inputPassword["']/i.test(body);
    if (wrongCredential || backOnLoginPage) {
      throw new SubtitleError("PROVIDER_AUTH_FAILED", "AVSub 登录失败：账号或密码错误");
    }
    // 站点正常页面也会带 Cloudflare 的 challenge-platform 脚本（2026-12 实测登录成功首页含 1 处），
    // 因此不能用它判断是否被拦截，只认真正的 Cloudflare 验证页标题。
    const challengePage = /<title>[^<]*just a moment[^<]*<\/title>/i.test(body);
    if (!/avsubtitles/i.test(body) || challengePage) {
      throw new SubtitleError("PROVIDER_AUTH_FAILED", "AVSub 登录失败：站点返回了无法识别的响应，请稍后重试");
    }
  }

  async search(query: SubtitleSearchQuery): Promise<SubtitleSearchResult[]> {
    const keyword = (query.normalizedCode || query.code || "").trim();
    if (!keyword) return [];

    const searchUrl = new URL("/search_results.php", BASE_URL);
    searchUrl.searchParams.set("search", keyword);

    logger.debug(`[avsub] 搜索：${keyword}`);

    // 填写了账号就先用登录态请求；登录失败不阻塞搜索，本次仍按访客展示结果。
    if (this.account) {
      try {
        await this.ensureLoggedIn();
      } catch (e) {
        logger.debug("[avsub] 自动登录失败，本次搜索按访客进行", e);
      }
    }

    try {
      const resp = await gmRequestClient.request<string>({
        url: searchUrl.toString(),
        method: "GET",
        responseType: "text",
        timeoutMs: 15000,
        signal: query.signal,
        allowedHosts: ALLOWED_HOSTS,
        retry: 1,
      });

      const movies = this.parseMovieCards(resp.body, keyword);
      if (movies.length === 0) {
        logger.debug("[avsub] 搜索页未找到匹配影片");
        return [];
      }

      const results = await this.collectSubtitles(
        movies.slice(0, MAX_MOVIES),
        keyword,
        query.signal,
      );
      const sorted = this.sortByLanguagePreference(results, query.languagePreferences);

      logger.debug(`[avsub] 搜索完成，共 ${sorted.length} 条结果`);
      return sorted.slice(0, MAX_RESULTS);
    } catch (e) {
      if (e instanceof SubtitleError) throw e;
      throw new SubtitleError("PROVIDER_NETWORK_ERROR", "AVSub 搜索失败", e);
    }
  }

  async healthCheck(): Promise<{ ok: boolean; message?: string }> {
    try {
      await gmRequestClient.request<string>({
        url: `${BASE_URL}/`,
        method: "GET",
        responseType: "text",
        timeoutMs: 10000,
        allowedHosts: ALLOWED_HOSTS,
        retry: 1,
      });
      return {ok: true};
    } catch (e) {
      return {ok: false, message: e instanceof Error ? e.message : "AVSub 不可用"};
    }
  }

  async download(result: SubtitleSearchResult, signal?: AbortSignal): Promise<SubtitleDownload> {
    const rawDetailUrl = result.downloadUrl || result.detailUrl;
    if (!rawDetailUrl) {
      throw new SubtitleError("DOWNLOAD_FAILED", "缺少下载地址");
    }

    let detailUrl: URL;
    try {
      detailUrl = new URL(rawDetailUrl);
    } catch {
      throw new SubtitleError("DOWNLOAD_FAILED", "AVSub 下载地址不合法");
    }
    if (
      detailUrl.protocol !== "https:" ||
      !ALLOWED_HOSTS.includes(detailUrl.hostname) ||
      !/^\/movie[^/]+\/[^/]+\/subtitles\/[^/]+\/\d+\/?$/.test(detailUrl.pathname)
    ) {
      throw new SubtitleError("DOWNLOAD_FAILED", "AVSub 下载地址不合法");
    }

    logger.debug(`[avsub] 下载字幕：${result.title}`);

    let freshlyLoggedIn = false;
    if (this.account) {
      const wasLoggedIn = this.authState === "logged-in";
      // 下载必须用登录态：登录失败直接抛 PROVIDER_AUTH_FAILED，让用户看到账号/密码问题。
      await this.ensureLoggedIn();
      freshlyLoggedIn = !wasLoggedIn;
    }

    try {
      const first = await this.downloadOnce(detailUrl, result, signal);
      if (first.ok) return first.value;

      // 之前依赖的登录会话可能已过期（站点返回 403/网页）：有账号时强制重登再试一次。
      if (this.account && !freshlyLoggedIn) {
        logger.debug("[avsub] 下载返回非字幕内容，尝试重新登录后重试一次");
        await this.loginNow();
        const second = await this.downloadOnce(detailUrl, result, signal);
        if (second.ok) return second.value;
        throw new SubtitleError("DOWNLOAD_FAILED", second.message);
      }
      throw new SubtitleError("DOWNLOAD_FAILED", first.message);
    } catch (e) {
      if (e instanceof SubtitleError) throw e;
      throw new SubtitleError("DOWNLOAD_FAILED", "AVSub 字幕下载失败", e);
    }
  }

  /** 单次下载：详情页取 subid/revid → download_page 建会话 → download_sub 取 ZIP → 解包。 */
  private async downloadOnce(
    detailUrl: URL,
    result: SubtitleSearchResult,
    signal?: AbortSignal,
  ): Promise<DownloadAttempt> {
    // 1. 字幕详情页：拿 subid / revid。
    const detail = await gmRequestClient.request<string>({
      url: detailUrl.href,
      method: "GET",
      responseType: "text",
      timeoutMs: 15000,
      signal,
      allowedHosts: ALLOWED_HOSTS,
      retry: 1,
    });
    const ids = this.parseDownloadIds(detail.body);
    if (!ids) {
      throw new SubtitleError("DOWNLOAD_FAILED", "AVSub 详情页未找到下载参数（字幕可能已下架）");
    }

    const query = `subid=${encodeURIComponent(ids.subid)}&revid=${encodeURIComponent(ids.revid)}`;

    // 2. 下载准备页：站点在这里下发会话 Cookie，download_sub.php 缺会话会跳到 error_403.php。
    //    GM_xmlhttpRequest 与浏览器共享 Cookie 存储，后续请求会自动带上。
    await gmRequestClient.request<string>({
      url: `${BASE_URL}/download_page.php?${query}`,
      method: "GET",
      responseType: "text",
      timeoutMs: 15000,
      signal,
      allowedHosts: ALLOWED_HOSTS,
      retry: 1,
    });

    // 3. 下载 ZIP。
    const resp = await gmRequestClient.request<ArrayBuffer>({
      url: `${BASE_URL}/download_sub.php?${query}`,
      method: "GET",
      responseType: "arraybuffer",
      timeoutMs: 30000,
      signal,
      maxBytes: MAX_SUBTITLE_BYTES,
      allowedHosts: ALLOWED_HOSTS,
      retry: 1,
    });

    const extracted = await this.extractSubtitle(resp.body, result);
    if (!extracted) {
      return {ok: false, message: this.describeInvalidPayload(resp.body, resp.finalUrl)};
    }

    const checksum = await computeChecksum(extracted.bytes);
    return {
      ok: true,
      value: {
        bytes: extracted.bytes,
        fileName: extracted.fileName,
        checksum,
      },
    };
  }

  /**
   * 站点在下载受限/会话失效/被拦截时会返回 HTTP 200 的 HTML 页面而不是 ZIP。
   * 直接把站点原话或明确原因交给用户，避免再笼统地说「不是有效字幕文件」。
   */
  private describeInvalidPayload(body: ArrayBuffer, finalUrl: string): string {
    const head = new TextDecoder("utf-8").decode(new Uint8Array(body, 0, Math.min(body.byteLength, 4096)));
    const looksHtml = /<(!doctype|html|body|div|p|br|script)\b/i.test(head);
    const text = head
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();

    if (/download limit/i.test(text) || /cannot download more than/i.test(text)) {
      return `AVSub 下载受限：${text.slice(0, 180)}`;
    }
    if (/\/error_403\.php/i.test(finalUrl) || /\b403\b/.test(text)) {
      return "AVSub 下载被拒绝（403）：会话校验失败，请重试，或在「设置 → AVSub 账号」填写账号后重新下载";
    }
    if (looksHtml && text) {
      return `AVSub 返回的是网页而不是字幕文件：${text.slice(0, 120)}`;
    }
    if (body.byteLength === 0) {
      return "AVSub 返回了空响应，未下载到字幕文件";
    }
    return "AVSub 返回的不是有效字幕文件";
  }

  // ---------------------------------------------------------------- 搜索解析

  /**
   * 从搜索结果页解析影片卡片，只保留番号与关键词匹配的条目。
   * 站点搜索是 LIKE 匹配，搜 `IPX-743` 可能顺带返回 `IPX-7430` 之类，需要按番号边界过滤。
   */
  parseMovieCards(html: string, keyword: string): MovieCandidate[] {
    const doc = new DOMParser().parseFromString(html, "text/html");
    const links = Array.from(doc.querySelectorAll<HTMLAnchorElement>(".card h5 a[href]"));
    if (!keyword.trim()) return [];

    const movies: MovieCandidate[] = [];
    const seen = new Set<string>();

    for (const link of links) {
      const href = link.getAttribute("href");
      if (!href) continue;
      let url: URL;
      try {
        url = new URL(href, BASE_URL);
      } catch {
        continue;
      }
      if (
        url.protocol !== "https:" ||
        !ALLOWED_HOSTS.includes(url.hostname) ||
        !/^\/movie[^/]+\/[^/]+$/.test(url.pathname)
      ) {
        continue;
      }
      if (seen.has(url.href)) continue;

      const title = collapseWhitespace(link.textContent || "") || keyword;
      if (!matchesCode(title, keyword) && !matchesCode(url.pathname, keyword)) continue;
      seen.add(url.href);
      movies.push({title, url});
    }

    return movies;
  }

  private async collectSubtitles(
    movies: MovieCandidate[],
    keyword: string,
    signal?: AbortSignal,
  ): Promise<SubtitleRow[]> {
    const results: SubtitleRow[] = [];
    const queue = [...movies];

    const workers = Array.from({length: Math.min(MAX_CONCURRENT_MOVIES, queue.length)}, async () => {
      while (queue.length > 0) {
        const movie = queue.shift();
        if (!movie) break;
        try {
          const rows = await this.fetchMovieSubtitles(movie, keyword, signal);
          results.push(...rows);
        } catch (e) {
          logger.debug(`[avsub] 影片页解析失败：${movie.url.pathname}`, e);
        }
      }
    });

    await Promise.all(workers);
    return results;
  }

  private async fetchMovieSubtitles(
    movie: MovieCandidate,
    keyword: string,
    signal?: AbortSignal,
  ): Promise<SubtitleRow[]> {
    const resp = await gmRequestClient.request<string>({
      url: movie.url.href,
      method: "GET",
      responseType: "text",
      timeoutMs: 15000,
      signal,
      allowedHosts: ALLOWED_HOSTS,
      retry: 1,
    });

    const doc = new DOMParser().parseFromString(resp.body, "text/html");
    const table = doc.querySelector("#subtitles_list");
    if (!table) return [];

    const results: SubtitleRow[] = [];
    for (const row of Array.from(table.querySelectorAll<HTMLTableRowElement>("tbody tr"))) {
      const parsed = this.parseSubtitleRow(row, movie, keyword);
      if (parsed) results.push(parsed);
    }
    return results;
  }

  private parseSubtitleRow(
    row: HTMLTableRowElement,
    movie: MovieCandidate,
    keyword: string,
  ): SubtitleRow | null {
    const cells = Array.from(row.querySelectorAll<HTMLTableCellElement>("td"));
    if (cells.length < 8) return null;

    const detailHref = row.querySelector<HTMLAnchorElement>('a[href*="/subtitles/"]')?.getAttribute("href");
    if (!detailHref) return null;

    let detailUrl: URL;
    try {
      detailUrl = new URL(detailHref, BASE_URL);
    } catch {
      return null;
    }
    if (
      detailUrl.protocol !== "https:" ||
      !ALLOWED_HOSTS.includes(detailUrl.hostname) ||
      !/^\/movie[^/]+\/[^/]+\/subtitles\/[^/]+\/\d+\/?$/.test(detailUrl.pathname)
    ) {
      return null;
    }

    const format = normalizeFormat(cells[7].textContent || "");
    if (!format) return null;

    const segments = detailUrl.pathname.split("/").filter(Boolean);
    const langCode = (segments[segments.length - 2] || "").toLowerCase();
    const flagMatch = row
      .querySelector<HTMLImageElement>("img.language-flag")
      ?.getAttribute("src")
      ?.match(/language_([a-z0-9_-]+)\.svg/i);
    const resolvedLang = langCode || (flagMatch?.[1] || "").toLowerCase();
    const language =
      LANGUAGE_NAMES[resolvedLang] ||
      LANGUAGE_NAMES[resolvedLang.split("-")[0]] ||
      collapseWhitespace(cells[0].textContent || "").replace(/^&\s*/, "") ||
      undefined;

    const uploader =
      collapseWhitespace(row.querySelector("a.username, a.username-bot")?.textContent || "") || undefined;
    const dateMatch = (cells[6].textContent || "").match(/(\d{4}-\d{2}-\d{2})/);
    const updatedAt = dateMatch ? Date.parse(`${dateMatch[1]}T00:00:00Z`) : NaN;

    const result: SubtitleSearchResult = {
      providerId: this.id,
      sourceId: detailUrl.pathname,
      title: `${keyword.toUpperCase()} ${language ?? "字幕"}${uploader ? `（${uploader}）` : ""}`,
      code: extractCode(movie.title, keyword),
      language,
      format,
      releaseInfo: uploader,
      downloadUrl: detailUrl.href,
      detailUrl: detailUrl.href,
      rating: computeRating(row),
      updatedAt: Number.isFinite(updatedAt) ? updatedAt : undefined,
    };
    return {result, langCode: resolvedLang};
  }

  private sortByLanguagePreference(
    rows: SubtitleRow[],
    preferences: string[],
  ): SubtitleSearchResult[] {
    if (preferences.length === 0) return rows.map((row) => row.result);
    const prefs = preferences.map((p) => p.toLowerCase());
    const rank = (langCode: string): number => {
      if (!langCode) return prefs.length;
      const exact = prefs.indexOf(langCode);
      if (exact >= 0) return exact;
      const base = langCode.split("-")[0];
      const sameLanguage = prefs.findIndex((pref) => pref.split("-")[0] === base);
      return sameLanguage >= 0 ? sameLanguage : prefs.length;
    };
    return rows
      .map((row, index) => ({row, index, rank: rank(row.langCode)}))
      .sort((a, b) => a.rank - b.rank || a.index - b.index)
      .map((entry) => entry.row.result);
  }

  // ---------------------------------------------------------------- 下载解析

  parseDownloadIds(html: string): DownloadIds | null {
    const doc = new DOMParser().parseFromString(html, "text/html");
    const form = doc.querySelector<HTMLFormElement>('form[action*="download_page.php"]');
    const subid = form?.querySelector<HTMLInputElement>('input[name="subid"]')?.value?.trim();
    const revid = form?.querySelector<HTMLInputElement>('input[name="revid"]')?.value?.trim();
    if (!subid || !revid) return null;
    if (!/^\d+$/.test(subid) || !/^\d{6,}$/.test(revid)) return null;
    return {subid, revid};
  }

  private async extractSubtitle(
    body: ArrayBuffer,
    result: SubtitleSearchResult,
  ): Promise<{bytes: ArrayBuffer; fileName: string} | null> {
    if (body.byteLength < 4) return null;
    const head = new Uint8Array(body, 0, 4);

    // ZIP：PK\x03\x04
    if (head[0] === 0x50 && head[1] === 0x4b && (head[2] === 0x03 || head[2] === 0x05)) {
      let entries;
      try {
        entries = await readZipEntries(body, {
          maxEntries: MAX_ZIP_ENTRIES,
          maxTotalBytes: MAX_UNZIPPED_BYTES,
        });
      } catch (e) {
        logger.debug("[avsub] ZIP 解压失败", e);
        return null;
      }

      const candidates = entries
        .filter((entry) => {
          // 跳过 macOS 打包残留（__MACOSX/、._xxx 资源分叉文件），它们不是字幕正文。
          if (/(^|\/)__MACOSX\//.test(entry.name)) return false;
          const base = entry.name.split(/[\\/]/).pop() || "";
          if (base.startsWith("._")) return false;
          const ext = base.toLowerCase().split(".").pop() || "";
          return SUPPORTED_FORMATS.has(ext);
        })
        .map((entry) => ({name: sanitizeFileName(entry.name), bytes: toArrayBuffer(entry.data)}));
      if (candidates.length === 0) return null;

      // 优先取与结果声明格式一致、且位于根目录（最短路径）的字幕。
      const wantExt = result.format !== "unknown" ? result.format : "srt";
      const pick =
        candidates.find((c) => c.name.toLowerCase().endsWith(`.${wantExt}`)) ??
        FORMAT_PREFERENCE.flatMap((f) =>
          candidates.filter((c) => c.name.toLowerCase().endsWith(`.${f}`)),
        )[0] ??
        candidates[0];
      return {bytes: pick.bytes, fileName: pick.name};
    }

    // 纯文本字幕（站点偶尔直接返回 srt 文本而不是 zip）。
    const text = new TextDecoder("utf-8").decode(new Uint8Array(body, 0, Math.min(body.byteLength, 512)));
    if (
      /^\uFEFF?\s*(WEBVTT|\[Script Info\]|Dialogue:|\d+\s*\r?\n?\d{2}:\d{2}:\d{2}[,.]\d{3}\s*-->)/.test(text)
    ) {
      const ext = result.format !== "unknown" ? result.format : "srt";
      return {bytes: body, fileName: `${sanitizeStem(result.title)}.${ext}`};
    }

    return null;
  }
}

// ---------------------------------------------------------------- 纯函数工具

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * 番号边界匹配：允许空格/点/下划线/连字符分隔，但番号后面不能紧跟数字，
 * 避免搜 `IPX-743` 时把 `IPX-7430`、`IPX-7431` 一起当成命中。
 */
function matchesCode(text: string, keyword: string): boolean {
  const parts = keyword.toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);
  if (parts.length === 0) return false;
  const core = parts.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\s._-]*");
  return new RegExp(`(^|[^A-Z0-9])${core}(?!\\d)`).test(text.toUpperCase());
}

function normalizeFormat(text: string): SubtitleFormat | null {
  const raw = text.trim().toLowerCase();
  if (SUPPORTED_FORMATS.has(raw)) return raw as SubtitleFormat;
  if (raw === "subrip" || raw === "subrip (srt)") return "srt";
  if (raw === "webvtt" || raw === "vtt") return "vtt";
  if (raw.includes("advanced substation alpha") || raw === "ass") return "ass";
  if (raw.includes("substation alpha") || raw === "ssa") return "ssa";
  return null;
}

function parsePositiveInt(text: string): number | undefined {
  const match = text.replace(/[,\s]/g, "").match(/\d+/);
  if (!match) return undefined;
  const value = Number.parseInt(match[0], 10);
  return Number.isFinite(value) ? value : undefined;
}

/**
 * 评分换算到 0-10：有用户投票时按加权平均 * 2；否则用站点可靠性分（p=0..100 → /10）。
 * 都没有则留空，不用 0 伪装成已评分。
 */
function computeRating(row: HTMLTableRowElement): number | undefined {
  const pills = Array.from(row.querySelectorAll<HTMLElement>(".rating-pill-container > div"));
  let weighted = 0;
  let votes = 0;
  for (const pill of pills) {
    // 投票类别优先读 title（Wrong/Draft/Correct/Perfect）；title 缺失时按颜色 class 兜底。
    const title = (pill.getAttribute("title") || "").trim().toLowerCase();
    const colorClass = pill.className.match(/rating-(red|orange|blue|green)-pill/)?.[1];
    const key = title || RATING_CLASS_KEYS[colorClass ?? ""] || "";
    const weight = RATING_WEIGHTS[key];
    if (!weight) continue;
    const count = parsePositiveInt(pill.textContent || "");
    if (!count) continue;
    weighted += weight * count;
    votes += count;
  }
  if (votes > 0) {
    return Math.round((weighted / votes) * 2 * 10) / 10;
  }

  const reliabilitySrc = row.querySelector<HTMLImageElement>('img[src*="reliab_svg.php"]')?.getAttribute("src");
  const pMatch = reliabilitySrc?.match(/[?&]p=(\d+)/);
  if (pMatch) {
    const p = Number.parseInt(pMatch[1], 10);
    if (Number.isFinite(p)) return Math.round(Math.min(100, Math.max(0, p))) / 10;
  }
  return undefined;
}

function extractCode(title: string, keyword: string): string | undefined {
  const upper = title.toUpperCase();
  const match = upper.match(/[A-Z]{2,6}-\d{2,6}/);
  if (match) return match[0];
  const kwUpper = keyword.toUpperCase();
  return upper.includes(kwUpper) ? kwUpper : undefined;
}

function sanitizeFileName(name: string): string {
  // 只取文件名部分，避免 `../` 之类的路径穿越；再替换 Windows 不允许的字符。
  const base = name.split(/[\\/]/).pop() ?? name;
  // eslint-disable-next-line no-control-regex -- 文件名里的控制字符必须替换
  const cleaned = base.replace(/[\u0000-\u001f<>:"|?*]/g, "_").replace(/\s+/g, " ").trim();
  return cleaned || "avsub.srt";
}

function sanitizeStem(title: string): string {
  // eslint-disable-next-line no-control-regex -- 文件名里的控制字符必须替换
  const cleaned = title.replace(/[\u0000-\u001f<>:"/\\|?*]/g, "_").replace(/\s+/g, " ").trim();
  return cleaned || "avsub";
}

function toArrayBuffer(data: Uint8Array): ArrayBuffer {
  // 始终复制一份，保证返回的是独立 ArrayBuffer，避免与 ZIP 源缓冲区共享。
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  return copy.buffer;
}

export const avSubProvider = new AvSubProvider();