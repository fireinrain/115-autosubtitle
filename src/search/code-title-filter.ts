import type {SubtitleSearchResult} from "../providers/provider";

/**
 * 按番号对字幕标题做贪婪（宽松）匹配：
 * - 不区分大小写；
 * - 番号各段之间允许任意多个分隔符（空白、点、下划线、连字符），
 *   所以 `IPX-743` 能命中 `ipx743.srt`、`IPX 743 中文字幕`、`[IPX-743-C].chs.srt`；
 * - 番号前后不能紧贴字母/数字，末尾不能紧跟数字，
 *   避免把 `IPX-7430`、`IPX-7431` 这类相邻番号当成 `IPX-743`。
 */
export function buildCodeGreedyPattern(code: string): RegExp | null {
    const parts = code
        .trim()
        .toUpperCase()
        .split(/[^A-Z0-9]+/)
        .filter(Boolean);
    if (parts.length === 0) return null;
    const core = parts
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join("[\\s._-]*");
    return new RegExp(`(^|[^A-Z0-9])${core}(?!\\d)`, "i");
}

/** 标题是否包含（贪婪匹配的）番号；番号为空时视为不匹配。 */
export function matchesCodeInTitle(title: string, code: string): boolean {
    const pattern = buildCodeGreedyPattern(code);
    if (!pattern) return false;
    return pattern.test(title);
}

/** 只保留标题命中番号的结果；番号为空时原样返回（不做过滤）。 */
export function filterResultsByCode(
    results: SubtitleSearchResult[],
    code?: string,
): SubtitleSearchResult[] {
    const pattern = buildCodeGreedyPattern(code ?? "");
    if (!pattern) return results;
    return results.filter((result) => pattern.test(result.title ?? ""));
}