/**
 * 从 115 播放页 URL 解析自动上传所需的视频引用。
 *
 * - 新版 `115.com/players/video/<pickcode>?fid=<fid>`：优先使用 URL 中的数字 fid；
 * - 旧版 `115vod.com/?pickcode=<pickcode>&share_id=0`：没有数字 fid，只保留 pickcode，
 *   上传前再通过 `webapi.115.com/files/get_info?pick_code=<pickcode>` 解析出 fid/cid。
 *
 * 实测记录见 docs/115-upload-api-inspection.md（2026-12-30）。
 */

export interface VideoRef115 {
  fid?: string;
  pickcode?: string;
}

export function is115PlayerHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === "115.com" ||
    host.endsWith(".115.com") ||
    host === "115vod.com" ||
    host.endsWith(".115vod.com")
  );
}

function normalizePickcode(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && /^[A-Za-z0-9_-]+$/.test(trimmed) ? trimmed : undefined;
}

export function parse115VideoRef(href: string): VideoRef115 | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (!is115PlayerHostname(url.hostname)) return null;

  // 新版播放页 URL 已带数字 fid 时直接使用，无需额外接口查询。
  const fid = url.searchParams.get("fid");
  if (fid && /^\d+$/.test(fid)) return {fid};

  const queryPickcode = normalizePickcode(url.searchParams.get("pickcode"));
  if (queryPickcode) return {pickcode: queryPickcode};

  // 新版页面路径 /players/video/<pickcode>；缺少 fid 时仍可用 pickcode 反查。
  if (url.hostname.toLowerCase() === "115.com" || url.hostname.toLowerCase().endsWith(".115.com")) {
    const match = /^\/players\/video\/([A-Za-z0-9_-]+)/.exec(url.pathname);
    const pathPickcode = normalizePickcode(match?.[1]);
    if (pathPickcode) return {pickcode: pathPickcode};
  }

  return null;
}