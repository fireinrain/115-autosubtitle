import {gmRequestClient, type GmRequestOptions, type GmResponse} from "../network/gm-request";
import {matchesCodeInTitle} from "../search/code-title-filter";
import {SubtitleError, isSubtitleError} from "../utils/errors";

/**
 * 115 网盘 Web 接口上传封装（仅使用当前浏览器在 115.com 的登录 Cookie）。
 *
 * 接口来源（2026-12-29 在真实 115 页面上实测，详见 docs/115-upload-api-inspection.md）：
 * - 文件信息：GET  https://webapi.115.com/files/get_info?file_id=<fid>      → data[0].cid 为父目录
 * - 提取码反查：GET https://webapi.115.com/files/get_info?pick_code=<pickcode> → data[0] 同时含 fid 与父目录 cid
 *   （2026-12-30 实测，用于旧版 115vod.com 播放页只有 pickcode、没有数字 fid 的场景）
 * - 目录搜索：GET  https://webapi.115.com/files/search?...&search_value=番号&type=0
 * - 目录列表：GET  https://webapi.115.com/files?aid=1&cid=<cid>&show_dir=1
 * - 上传信息：GET  https://proapi.115.com/app/uploadinfo?t=<ms>             → user_id
 * - 上传初始化：POST https://uplb.115.com/3.0/sampleinitupload.php          → OSS 表单参数
 * - 文件上传：POST <init.host>（阿里云 OSS，multipart/form-data，由 callback 回调 115 落库）
 *
 * 所有请求经统一网络层 gmRequestClient，由 Tampermonkey 携带 115.com 的 Cookie；
 * 不读取、不记录 Cookie 或 OSS 签名。
 */

export interface M115Requester {
  request(options: GmRequestOptions): Promise<GmResponse<string>>;
}

export interface M115FolderTarget {
  cid: string;
  name: string;
  /** 当前正在播放的视频所在目录（基础上传目标）。 */
  isCurrent?: boolean;
}

export type M115TargetUploadStatus = "uploaded" | "exists" | "failed";

export interface M115TargetUploadResult {
  target: M115FolderTarget;
  status: M115TargetUploadStatus;
  error?: string;
  /** 上传成功后 115 返回的新文件 ID。 */
  fileId?: string;
}

export interface M115UploadSummary {
  results: M115TargetUploadResult[];
  /** 同番号目录搜索失败的原因；此时仍会尝试当前视频所在目录。 */
  searchError?: string;
}

export interface UploadSubtitleTo115Options {
  /** URL 中的数字文件 ID（fid），用于定位当前视频所在目录。 */
  fid?: string;
  /** 旧版 115vod.com 播放页的 pickcode；没有 fid 时通过 115 接口反查文件信息。 */
  pickcode?: string;
  fileName: string;
  bytes: ArrayBuffer;
  /** 番号，用于搜索同番号目录；为空时只上传到当前目录。 */
  code?: string;
  uploadAllSameCode: boolean;
  signal?: AbortSignal;
}

export interface MultipartFilePart {
  fieldName: string;
  fileName: string;
  bytes: ArrayBuffer;
  contentType: string;
}

const WEBAPI_HOST = "webapi.115.com";
const PROAPI_HOST = "proapi.115.com";
const UPLB_HOST = "uplb.115.com";
const UPLOADINFO_URL = `https://${PROAPI_HOST}/app/uploadinfo`;
const UPLOAD_INIT_URL = `https://${UPLB_HOST}/3.0/sampleinitupload.php`;

const LIST_LIMIT = 100;
const MAX_LIST_PAGES = 5;
const MAX_SEARCH_PAGES = 10;
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const API_TIMEOUT_MS = 15000;
const UPLOAD_TIMEOUT_MS = 30000;

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asString(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^\d+$/.test(value)) return Number(value);
  return undefined;
}

function authError(): SubtitleError {
  return new SubtitleError(
      "M115_UPLOAD_AUTH_FAILED",
      "115 未登录或登录已失效，请先登录 115.com 再使用自动上传",
  );
}

function uploadError(message: string): SubtitleError {
  return new SubtitleError("M115_UPLOAD_FAILED", message);
}

function isAuthMessage(message: string): boolean {
  return /登录|登陆|login|未授权/i.test(message);
}

function translateRequestError(error: unknown): SubtitleError {
  if (isSubtitleError(error)) {
    const httpMatch = error.message.match(/^HTTP (\d{3})\b/);
    if (httpMatch) {
      const status = Number(httpMatch[1]);
      if (status === 401 || status === 403 || status === 405) return authError();
      return uploadError(`115 接口返回异常（HTTP ${status}）`);
    }
    if (error.code === "PROVIDER_TIMEOUT") return uploadError("115 请求超时，请稍后重试");
    if (error.code === "PROVIDER_NETWORK_ERROR") return uploadError("无法连接 115 接口，请检查网络");
    if (error.code === "M115_UPLOAD_AUTH_FAILED" || error.code === "M115_UPLOAD_FAILED") return error;
    return uploadError(error.message || "115 请求失败");
  }
  return uploadError("115 请求失败");
}

async function callApi(
    requester: M115Requester,
    options: GmRequestOptions,
    allowedHost: string,
): Promise<string> {
  try {
    const response = await requester.request({
      method: options.method ?? "GET",
      timeoutMs: API_TIMEOUT_MS,
      ...options,
      responseType: "text",
      allowedHosts: [allowedHost],
    });
    return typeof response.body === "string" ? response.body : "";
  } catch (error) {
    throw translateRequestError(error);
  }
}

function assertApiState(json: Record<string, unknown>, fallbackMessage: string): void {
  if (json.state === false) {
    const message = asString(json.message) || asString(json.error) || fallbackMessage;
    if (isAuthMessage(message)) throw authError();
    throw uploadError(message);
  }
}

function isFolderItem(record: Record<string, unknown>): boolean {
  // 实测：目录项只有 cid、没有 fid（fid 是文件 ID）；文件项同时带 cid（父目录）和 fid。
  return !asString(record.fid) && Boolean(asString(record.cid));
}

async function fetchFileInfo(
    fileId: string,
    requester: M115Requester,
    signal?: AbortSignal,
): Promise<{cid: string; name: string}> {
  const url = `https://${WEBAPI_HOST}/files/get_info?file_id=${encodeURIComponent(fileId)}`;
  const text = await callApi(requester, {url, signal}, WEBAPI_HOST);
  const json = parseJsonObject(text);
  if (!json) throw uploadError("无法获取当前视频的 115 文件信息：返回数据无法解析");
  assertApiState(json, "无法获取当前视频的 115 文件信息");
  const first = Array.isArray(json.data) ? asRecord(json.data[0]) : null;
  if (!first) throw uploadError("无法获取当前视频的 115 文件信息");
  return {cid: asString(first.cid), name: asString(first.n)};
}

async function resolveVideoFile(
    ref: {fid?: string; pickcode?: string},
    requester: M115Requester,
    signal?: AbortSignal,
): Promise<{fid: string; cid: string; name: string}> {
  const trimmedFid = ref.fid?.trim() ?? "";
  const pickcode = ref.pickcode?.trim() ?? "";
  let param: string;
  if (trimmedFid) {
    if (!/^\d+$/.test(trimmedFid)) {
      throw uploadError("无法确定当前视频所在目录：播放页 URL 缺少有效的 fid");
    }
    param = `file_id=${encodeURIComponent(trimmedFid)}`;
  } else if (pickcode) {
    if (!/^[A-Za-z0-9_-]+$/.test(pickcode)) {
      throw uploadError("无法确定当前视频所在目录：播放页 URL 缺少有效的 pickcode");
    }
    param = `pick_code=${encodeURIComponent(pickcode)}`;
  } else {
    throw uploadError("无法确定当前视频所在目录：播放页 URL 缺少有效的 fid 或 pickcode");
  }

  const url = `https://${WEBAPI_HOST}/files/get_info?${param}`;
  const text = await callApi(requester, {url, signal}, WEBAPI_HOST);
  const json = parseJsonObject(text);
  if (!json) throw uploadError("无法获取当前视频的 115 文件信息：返回数据无法解析");
  assertApiState(json, "无法获取当前视频的 115 文件信息");
  const first = Array.isArray(json.data) ? asRecord(json.data[0]) : null;
  if (!first) throw uploadError("无法获取当前视频的 115 文件信息");
  const cid = asString(first.cid);
  const fid = asString(first.fid) || trimmedFid;
  if (!cid) throw uploadError("无法获取当前视频所在目录");
  return {fid, cid, name: asString(first.n)};
}

async function resolveCurrentFolder(
    ref: {fid?: string; pickcode?: string},
    requester: M115Requester,
    signal?: AbortSignal,
): Promise<M115FolderTarget> {
  const info = await resolveVideoFile(ref, requester, signal);
  const cid = info.cid;
  if (cid === "0") return {cid, name: "根目录", isCurrent: true};

  // 目录名只用于提示，获取失败不影响上传。
  let name = "当前目录";
  try {
    const folder = await fetchFileInfo(cid, requester, signal);
    if (folder.name) name = folder.name;
  } catch {
    if (signal?.aborted) throw uploadError("上传已取消");
    name = "当前目录";
  }
  return {cid, name, isCurrent: true};
}

/**
 * 按番号搜索 115 全盘目录，贪婪匹配目录名包含番号的目录。
 *
 * 115 的搜索是分词/前缀式的（搜 `BBAN-617` 也会返回 `BBAN-618` 等），
 * 因此必须在本地用 matchesCodeInTitle 做边界匹配过滤。
 */
export async function searchFoldersByCode(
    code: string,
    requester: M115Requester = gmRequestClient,
    signal?: AbortSignal,
): Promise<M115FolderTarget[]> {
  const keyword = code.trim();
  if (!keyword) return [];
  const matches = new Map<string, M115FolderTarget>();
  let offset = 0;

  for (let page = 0; page < MAX_SEARCH_PAGES; page++) {
    const params = new URLSearchParams({
      aid: "1",
      cid: "0",
      format: "json",
      offset: String(offset),
      limit: String(LIST_LIMIT),
      mode: "0",
      show_dir: "1",
      search_value: keyword,
      type: "0",
    });
    const text = await callApi(
        requester,
        {url: `https://${WEBAPI_HOST}/files/search?${params.toString()}`, signal},
        WEBAPI_HOST,
    );
    const json = parseJsonObject(text);
    if (!json) throw uploadError("115 目录搜索失败：返回数据无法解析");
    assertApiState(json, "115 目录搜索失败");
    const items = Array.isArray(json.data) ? json.data : [];
    for (const item of items) {
      const record = asRecord(item);
      if (!record || !isFolderItem(record)) continue;
      const cid = asString(record.cid);
      const name = asString(record.n);
      if (!cid || cid === "0" || matches.has(cid)) continue;
      if (matchesCodeInTitle(name, keyword)) matches.set(cid, {cid, name});
    }
    const total = asNumber(json.count);
    offset += items.length;
    if (items.length === 0) break;
    if (total !== undefined) {
      if (offset >= total) break;
    } else if (items.length < LIST_LIMIT) {
      break;
    }
  }

  return [...matches.values()];
}

async function folderContainsFile(
    cid: string,
    fileName: string,
    requester: M115Requester,
    signal?: AbortSignal,
): Promise<boolean> {
  let offset = 0;
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const params = new URLSearchParams({
      aid: "1",
      cid,
      format: "json",
      offset: String(offset),
      limit: String(LIST_LIMIT),
      show_dir: "1",
    });
    const text = await callApi(
        requester,
        {url: `https://${WEBAPI_HOST}/files?${params.toString()}`, signal},
        WEBAPI_HOST,
    );
    const json = parseJsonObject(text);
    if (!json) throw uploadError("检查 115 目录失败：返回数据无法解析");
    assertApiState(json, "检查 115 目录失败");
    const items = Array.isArray(json.data) ? json.data : [];
    for (const item of items) {
      const record = asRecord(item);
      if (!record) continue;
      // 只把文件（有 fid）算作已存在；同名目录不算。
      if (asString(record.fid) && asString(record.n) === fileName) return true;
    }
    const total = asNumber(json.count);
    offset += items.length;
    if (items.length === 0) break;
    if (total !== undefined) {
      if (offset >= total) break;
    } else if (items.length < LIST_LIMIT) {
      break;
    }
  }
  return false;
}

async function getUploadUserId(
    requester: M115Requester,
    signal?: AbortSignal,
): Promise<string> {
  const text = await callApi(
      requester,
      {url: `${UPLOADINFO_URL}?t=${Date.now()}`, signal},
      PROAPI_HOST,
  );
  const json = parseJsonObject(text);
  if (!json) throw uploadError("115 上传信息无法解析");
  if (json.state === false) {
    const message = asString(json.message) || asString(json.error);
    if (isAuthMessage(message)) throw authError();
    throw uploadError(message || "获取 115 上传信息失败");
  }
  const userId = asString(json.user_id);
  if (!userId || userId === "0") throw authError();
  return userId;
}

interface UploadInitResult {
  host: string;
  object: string;
  policy: string;
  signature: string;
  accessId: string;
  callback: string;
}

async function initUpload(
    params: {userId: string; cid: string; fileName: string; size: number},
    requester: M115Requester,
    signal?: AbortSignal,
): Promise<UploadInitResult> {
  const body = new URLSearchParams({
    userid: params.userId,
    filename: params.fileName,
    filesize: String(params.size),
    target: `U_1_${params.cid}`,
  }).toString();
  const text = await callApi(
      requester,
      {
        method: "POST",
        url: UPLOAD_INIT_URL,
        headers: {"Content-Type": "application/x-www-form-urlencoded"},
        data: body,
        signal,
      },
      UPLB_HOST,
  );
  const json = parseJsonObject(text);
  if (!json) throw uploadError("115 上传初始化失败：返回数据无法解析");
  if (json.state === false) {
    const message = asString(json.message) || asString(json.error) || "上传初始化失败";
    if (isAuthMessage(message)) throw authError();
    throw uploadError(`115 上传初始化失败：${message}`);
  }
  // 正常响应没有 state 字段，直接返回 OSS 表单参数。
  const host = asString(json.host);
  const object = asString(json.object);
  const policy = asString(json.policy);
  const signature = asString(json.signature);
  const accessId = asString(json.accessid);
  const callback = asString(json.callback);
  if (!host || !object || !policy || !signature || !accessId || !callback) {
    throw uploadError("115 上传初始化失败：缺少上传参数");
  }
  return {host, object, policy, signature, accessId, callback};
}

function resolveOssEndpoint(rawHost: string): {url: string; hostname: string} {
  let parsed: URL;
  try {
    parsed = new URL(rawHost);
  } catch {
    throw uploadError("115 返回的上传地址不合法");
  }
  if (parsed.protocol !== "https:") throw uploadError("115 返回的上传地址不是 HTTPS");
  if (!/^[a-z0-9.-]+\.oss-[a-z0-9-]+\.aliyuncs\.com$/i.test(parsed.hostname)) {
    throw uploadError("115 返回的上传地址不在受信任域名内");
  }
  // 实测（2026-12-29，115 播放页）：OSS 上传地址必须与 init.host 完全一致，不能在末尾追加 "/"，
  // 否则阿里云 OSS 会接受对象但 115 回调校验失败，返回 {"state":false,"message":"参数错误。"}。
  return {url: parsed.origin, hostname: parsed.hostname};
}

function escapeHeaderParam(value: string): string {
  return value.replace(/[\r\n"]/g, "_");
}

/** 构造标准 multipart/form-data 请求体（文件字段放最后，兼容 OSS 表单上传）。 */
export function buildMultipartBody(
    fields: Record<string, string>,
    file: MultipartFilePart,
    boundary: string,
): ArrayBuffer {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  for (const [name, value] of Object.entries(fields)) {
    chunks.push(
        encoder.encode(
            `--${boundary}\r\nContent-Disposition: form-data; name="${escapeHeaderParam(name)}"\r\n\r\n${value}\r\n`,
        ),
    );
  }
  chunks.push(
      encoder.encode(
          `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="${escapeHeaderParam(file.fieldName)}"; filename="${escapeHeaderParam(file.fileName)}"\r\n` +
          `Content-Type: ${file.contentType}\r\n\r\n`,
      ),
  );
  chunks.push(new Uint8Array(file.bytes));
  chunks.push(encoder.encode(`\r\n--${boundary}--\r\n`));

  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output.buffer;
}

function createBoundary(): string {
  const bytes = new Uint8Array(12);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  return "----115AutoSubtitle" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function postToOss(
    init: UploadInitResult,
    fileName: string,
    bytes: ArrayBuffer,
    requester: M115Requester,
    signal?: AbortSignal,
): Promise<{fileId?: string}> {
  const endpoint = resolveOssEndpoint(init.host);
  const boundary = createBoundary();
  const body = buildMultipartBody(
      {
        key: init.object,
        policy: init.policy,
        OSSAccessKeyId: init.accessId,
        success_action_status: "200",
        callback: init.callback,
        signature: init.signature,
      },
      {fieldName: "file", fileName, bytes, contentType: "application/octet-stream"},
      boundary,
  );

  let text: string;
  try {
    const response = await requester.request({
      method: "POST",
      url: endpoint.url,
      headers: {"Content-Type": `multipart/form-data; boundary=${boundary}`},
      data: body,
      responseType: "text",
      timeoutMs: UPLOAD_TIMEOUT_MS,
      signal,
      allowedHosts: [endpoint.hostname],
    });
    text = typeof response.body === "string" ? response.body : "";
  } catch (error) {
    throw translateRequestError(error);
  }

  const json = parseJsonObject(text);
  if (!json) throw uploadError("115 上传失败：返回数据无法解析");
  if (json.state !== true) {
    const message = asString(json.message) || asString(json.error) || "未知错误";
    if (isAuthMessage(message)) throw authError();
    throw uploadError(`115 上传失败：${message}`);
  }
  const data = asRecord(json.data);
  return {fileId: data ? asString(data.file_id) : undefined};
}

/**
 * 把字幕文件上传到 115：
 * 1. 始终上传到当前视频所在的目录；
 * 2. 若 uploadAllSameCode 开启且番号非空，再按番号搜索目录，贪婪匹配目录名含番号的文件夹并逐个上传；
 * 3. 目标目录已有同名字幕文件时跳过（避免重复点击产生同名副本），单目录失败不影响其他目录。
 */
export async function uploadSubtitleTo115(
    options: UploadSubtitleTo115Options,
    requester: M115Requester = gmRequestClient,
): Promise<M115UploadSummary> {
  const {fid, pickcode, fileName, bytes, code, uploadAllSameCode, signal} = options;
  if (bytes.byteLength > MAX_UPLOAD_BYTES) {
    throw uploadError(`字幕文件超过 ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)}MB，无法自动上传`);
  }

  const current = await resolveCurrentFolder({fid, pickcode}, requester, signal);
  const targets: M115FolderTarget[] = [current];
  let searchError: string | undefined;

  if (uploadAllSameCode && code?.trim()) {
    try {
      const matched = await searchFoldersByCode(code, requester, signal);
      for (const folder of matched) {
        if (!targets.some((target) => target.cid === folder.cid)) targets.push(folder);
      }
    } catch (error) {
      if (signal?.aborted) throw uploadError("上传已取消");
      // 目录搜索失败时仍上传当前视频目录，不因为可选增强失败而整体放弃。
      searchError = isSubtitleError(error) ? error.message : "搜索同番号目录失败";
    }
  }

  // 上传用户 ID 只在真正需要上传时获取一次，多个目标目录复用。
  let userId: string | null = null;
  const results: M115TargetUploadResult[] = [];

  for (const target of targets) {
    if (signal?.aborted) throw uploadError("上传已取消");
    try {
      const exists = await folderContainsFile(target.cid, fileName, requester, signal);
      if (exists) {
        results.push({target, status: "exists"});
        continue;
      }
      userId ??= await getUploadUserId(requester, signal);
      const init = await initUpload(
          {userId, cid: target.cid, fileName, size: bytes.byteLength},
          requester,
          signal,
      );
      const uploaded = await postToOss(init, fileName, bytes, requester, signal);
      results.push({target, status: "uploaded", fileId: uploaded.fileId});
    } catch (error) {
      if (signal?.aborted) throw uploadError("上传已取消");
      if (isSubtitleError(error) && error.code === "M115_UPLOAD_AUTH_FAILED") throw error;
      results.push({
        target,
        status: "failed",
        error: isSubtitleError(error) ? error.message : "上传失败",
      });
    }
  }

  return {results, searchError};
}