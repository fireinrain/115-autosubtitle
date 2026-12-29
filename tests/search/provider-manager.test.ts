import {describe, expect, it} from "vitest";
import {ProviderManager} from "../../src/search/provider-manager";
import {DEFAULT_SETTINGS, type GlobalSettings} from "../../src/settings/settings-service";

function withProviders(providers: GlobalSettings["providers"]): GlobalSettings {
    return {...DEFAULT_SETTINGS, providers};
}

describe("ProviderManager 来源启用设置", () => {
    it("默认只启用迅雷与 SubtitleCat，AVSub 默认关闭", () => {
        const manager = new ProviderManager();
        expect(manager.getOnlineProviders().map((p) => p.id)).toEqual([
            "xunlei",
            "subtitlecat",
            "avsub",
        ]);
        expect(manager.getEnabledOnline(DEFAULT_SETTINGS).map((p) => p.id)).toEqual([
            "xunlei",
            "subtitlecat",
        ]);
        expect(manager.getEnabled(DEFAULT_SETTINGS).map((p) => p.id)).toEqual([
            "local",
            "xunlei",
            "subtitlecat",
        ]);
        expect(manager.isEnabled(manager.get("avsub")!, DEFAULT_SETTINGS)).toBe(false);
    });

    it("用户在设置里显式开启 AVSub 后才参与搜索", () => {
        const manager = new ProviderManager();
        const settings = withProviders({avsub: {enabled: true}});
        expect(manager.getEnabledOnline(settings).map((p) => p.id)).toEqual([
            "xunlei",
            "subtitlecat",
            "avsub",
        ]);
        expect(manager.isEnabled(manager.get("avsub")!, settings)).toBe(true);
    });

    it("设置里关闭的来源不进入启用列表，其他来源不受影响", () => {
        const manager = new ProviderManager();
        const settings = withProviders({subtitlecat: {enabled: false}});
        expect(manager.getEnabledOnline(settings).map((p) => p.id)).toEqual(["xunlei"]);
        expect(manager.getEnabled(settings).map((p) => p.id)).toEqual(["local", "xunlei"]);
        expect(manager.isEnabled(manager.get("subtitlecat")!, settings)).toBe(false);
        expect(manager.isEnabled(manager.get("xunlei")!, settings)).toBe(true);
    });

    it("在线来源都关闭时启用列表为空（只剩本地导入）", () => {
        const manager = new ProviderManager();
        const settings = withProviders({
            xunlei: {enabled: false},
            subtitlecat: {enabled: false},
            avsub: {enabled: false},
        });
        expect(manager.getEnabledOnline(settings)).toEqual([]);
        expect(manager.getEnabled(settings).map((p) => p.id)).toEqual(["local"]);
    });

    it("没有传入设置时回退到各 Provider 的 enabledByDefault", () => {
        const manager = new ProviderManager();
        expect(manager.getEnabledOnline(null).map((p) => p.id)).toEqual([
            "xunlei",
            "subtitlecat",
        ]);
        expect(manager.isEnabled(manager.get("subtitlecat")!, null)).toBe(true);
        expect(manager.isEnabled(manager.get("avsub")!, null)).toBe(false);
    });
});
