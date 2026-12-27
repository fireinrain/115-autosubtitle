import {beforeEach, describe, expect, it} from "vitest";
import {
    AUTO_SEARCH_CACHE_KEY,
    AUTO_SEARCH_TTL_MS,
    AutoSearchCache,
    buildAutoSearchCacheKey,
} from "../../src/search/search-cache";
import type {SubtitleSearchResult} from "../../src/providers/provider";

function makeResult(over: Partial<SubtitleSearchResult> = {}): SubtitleSearchResult {
    return {
        providerId: "xunlei",
        sourceId: "sid-1",
        title: "ABC-123.srt",
        format: "srt",
        downloadUrl: "https://subtitle.v.geilijiasu.com/a.srt",
        ...over,
    };
}

describe("AutoSearchCache", () => {
    beforeEach(() => {
        (globalThis as unknown as {__gmStore: Map<string, unknown>}).__gmStore.clear();
    });

    it("按番号和 60 秒时长桶构造稳定的 key", () => {
        expect(buildAutoSearchCacheKey({code: "abc-123", duration: 7216.3}))
            .toBe("ABC-123|dur:120");
        expect(buildAutoSearchCacheKey({code: " ABC-123 ", duration: 7250}))
            .toBe("ABC-123|dur:120");
        expect(buildAutoSearchCacheKey({code: "ABC-123", fileName: "ABC-123.mp4"}))
            .toBe("ABC-123|name:abc-123.mp4");
    });

    it("启用来源集合参与 key：排序去重，切换来源开关后不会命中旧集合的缓存", () => {
        expect(buildAutoSearchCacheKey({
            code: "abc-123",
            duration: 7216.3,
            providerIds: ["xunlei", "subtitlecat", "avsub"],
        })).toBe("ABC-123|dur:120|providers:avsub,subtitlecat,xunlei");
        expect(buildAutoSearchCacheKey({
            code: "abc-123",
            duration: 7216.3,
            providerIds: ["XUNLEI", " xunlei ", "avsub"],
        })).toBe("ABC-123|dur:120|providers:avsub,xunlei");
        // 关闭一个来源后 key 不同，不会误用之前三个来源的缓存。
        expect(buildAutoSearchCacheKey({
            code: "abc-123",
            duration: 7216.3,
            providerIds: ["xunlei", "subtitlecat"],
        })).not.toBe(buildAutoSearchCacheKey({
            code: "abc-123",
            duration: 7216.3,
            providerIds: ["xunlei", "subtitlecat", "avsub"],
        }));
        expect(buildAutoSearchCacheKey({
            code: "abc-123",
            duration: 7216.3,
            providerIds: [],
        })).toBe("ABC-123|dur:120|providers:");
    });

    it("缓存结果并在 TTL 内命中", () => {
        let now = 1_000;
        const cache = new AutoSearchCache(() => now);
        const result = makeResult();
        cache.write("ABC-123|dur:120", [result]);

        expect(cache.read("ABC-123|dur:120")).toEqual([result]);
        now += AUTO_SEARCH_TTL_MS - 1;
        expect(cache.read("ABC-123|dur:120")).toEqual([result]);
    });

    it("过期后删除并返回 null", () => {
        let now = 1_000;
        const cache = new AutoSearchCache(() => now);
        cache.write("ABC-123|dur:120", [makeResult()]);
        now += AUTO_SEARCH_TTL_MS + 1;

        expect(cache.read("ABC-123|dur:120")).toBeNull();
        const raw = GM_getValue(AUTO_SEARCH_CACHE_KEY, null) as unknown as {entries: Record<string, unknown>};
        expect(raw.entries["ABC-123|dur:120"]).toBeUndefined();
    });

    it("空结果也会缓存", () => {
        const cache = new AutoSearchCache(() => 1_000);
        cache.write("ABC-123|dur:120", []);
        expect(cache.read("ABC-123|dur:120")).toEqual([]);
    });

    it("损坏数据不会导致读取异常", () => {
        GM_setValue(AUTO_SEARCH_CACHE_KEY, "not-an-object");
        const cache = new AutoSearchCache(() => 1_000);
        expect(cache.read("ABC-123|dur:120")).toBeNull();
    });

    it("只保留最近写入的 20 条", () => {
        let now = 1_000;
        const cache = new AutoSearchCache(() => now);
        for (let i = 0; i < 25; i++) {
            cache.write(`CODE-${i}|dur:1`, []);
            now++;
        }
        const raw = GM_getValue(AUTO_SEARCH_CACHE_KEY, null) as unknown as {entries: Record<string, unknown>};
        expect(Object.keys(raw.entries)).toHaveLength(20);
        expect(raw.entries["CODE-0|dur:1"]).toBeUndefined();
        expect(raw.entries["CODE-24|dur:1"]).toBeDefined();
    });
});
