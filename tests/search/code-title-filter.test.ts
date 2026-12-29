import {describe, expect, it} from "vitest";
import {
    buildCodeGreedyPattern,
    filterResultsByCode,
    matchesCodeInTitle,
} from "../../src/search/code-title-filter";
import type {SubtitleSearchResult} from "../../src/providers/provider";

function makeResult(title: string): SubtitleSearchResult {
    return {providerId: "xunlei", sourceId: title, title, format: "srt"};
}

describe("番号贪婪过滤字幕标题", () => {
    it("不区分大小写，且允许番号内出现空白/点/下划线/连字符等分隔符", () => {
        for (const title of [
            "IPX-743-C.chs.srt",
            "ipx-743.srt",
            "ipx743.srt",
            "IPX 743 中文字幕.ass",
            "IPX_743.srt",
            "[IPX.743] 繁中",
            "hhd800.com@ipx-743.chs.srt",
            "【IPX-743】",
        ]) {
            expect(matchesCodeInTitle(title, "IPX-743"), title).toBe(true);
            // 番号本身大小写混写也可以
            expect(matchesCodeInTitle(title, "ipx-743"), title).toBe(true);
        }
    });

    it("番号前后不能紧贴字母数字，末尾不能紧跟数字，避免误伤相邻番号", () => {
        expect(matchesCodeInTitle("IPX-7430.srt", "IPX-743")).toBe(false);
        expect(matchesCodeInTitle("IPX-7431.chs.srt", "IPX-743")).toBe(false);
        expect(matchesCodeInTitle("XIPX-743.srt", "IPX-743")).toBe(false);
        expect(matchesCodeInTitle("IPX-7432-A.srt", "IPX-743")).toBe(false);
        // 番号后紧跟字母（版本/语言标记）仍算命中
        expect(matchesCodeInTitle("IPX-743C.srt", "IPX-743")).toBe(true);
    });

    it("多段番号（如 FC2-PPV-1234567）同样支持分隔符差异", () => {
        expect(matchesCodeInTitle("fc2ppv 1234567 中文字幕.mp4", "FC2-PPV-1234567")).toBe(true);
        expect(matchesCodeInTitle("FC2-PPV-1234567.srt", "FC2-PPV-1234567")).toBe(true);
        expect(matchesCodeInTitle("FC2-PPV-12345678.srt", "FC2-PPV-1234567")).toBe(false);
    });

    it("空番号不过滤，返回全部结果", () => {
        const results = [makeResult("随便一个标题.srt"), makeResult("IPX-743.srt")];
        expect(filterResultsByCode(results, "")).toEqual(results);
        expect(filterResultsByCode(results, "   ")).toEqual(results);
        expect(filterResultsByCode(results, undefined)).toEqual(results);
        expect(buildCodeGreedyPattern("")).toBeNull();
        expect(matchesCodeInTitle("IPX-743.srt", "")).toBe(false);
    });

    it("过滤结果时保留命中标题的结果且保持原顺序", () => {
        const results = [
            makeResult("ipx-743 中文字幕.srt"),
            makeResult("IPX-999.srt"),
            makeResult("【IPX743】繁体.ass"),
            makeResult("IPX-7430.srt"),
        ];
        expect(filterResultsByCode(results, "IPX-743").map((r) => r.title)).toEqual([
            "ipx-743 中文字幕.srt",
            "【IPX743】繁体.ass",
        ]);
    });

    it("正则特殊字符不会破坏匹配逻辑", () => {
        expect(matchesCodeInTitle("ABP-123.srt", "ABP-123")).toBe(true);
        expect(matchesCodeInTitle("AB-123.srt", "ABP-123")).toBe(false);
        expect(matchesCodeInTitle("ABP-1234.srt", "ABP-123")).toBe(false);
    });
});
