import {afterEach, describe, expect, it, vi} from "vitest";
import {SubtitlePanel, type PanelCallbacks} from "../../src/ui/panel";
import {DEFAULT_SETTINGS} from "../../src/settings/settings-service";
import type {VideoIdentity} from "../../src/identity/video-identity";

function makeCallbacks(): PanelCallbacks {
    return {
        onImportFile: vi.fn(),
        onSearch: vi.fn(),
        onSelectResult: vi.fn(),
        onPreviewResult: vi.fn(),
        onDownloadResult: vi.fn(),
        onSelectCachedSubtitle: vi.fn(),
        onRestoreRemote: vi.fn(),
        onStyleChange: vi.fn(),
        onOffsetChange: vi.fn(),
        onToggleSubtitle: vi.fn(),
        onAutoSearchChange: vi.fn(),
        onShortcutChange: vi.fn(),
        onClearCache: vi.fn(),
        onDeleteSubtitle: vi.fn(),
        onCleanupCache: vi.fn(),
        onDeduplicateCache: vi.fn(),
        onExportAll: vi.fn(),
        onRefreshSync: vi.fn(),
        onClearRemoteSync: vi.fn(),
        onPositioningChange: vi.fn(),
        onCheckProviders: vi.fn(),
        onBackfillSources: vi.fn(),
        onProviderToggle: vi.fn(),
    };
}

const identity: VideoIdentity = {
    videoKey: "id:file-1|dur:100",
    fileId: "file-1",
    originalFileName: "ABC-123.mp4",
    normalizedFileName: "ABC 123",
    code: "ABC-123",
    duration: 100,
    confidence: "strong",
    source: "115-dom",
};

let panel: SubtitlePanel | null = null;

afterEach(() => {
    panel?.dispose();
    panel = null;
    document.body.replaceChildren();
});

async function mountPanel(): Promise<{
    panel: SubtitlePanel;
    root: ShadowRoot;
    callbacks: PanelCallbacks;
}> {
    const callbacks = makeCallbacks();
    const instance = new SubtitlePanel(callbacks);
    instance.mount();
    instance.setSettings(DEFAULT_SETTINGS);
    instance.setIdentity(identity);
    instance.show("subs");
    await new Promise((resolve) => setTimeout(resolve, 30));
    const root = (instance as unknown as {root: ShadowRoot}).root;
    panel = instance;
    return {panel: instance, root, callbacks};
}

describe("SubtitlePanel accessibility", () => {
    it("tab 具备 tablist/tab/tabpanel 语义并支持方向键切换", async () => {
        const {root} = await mountPanel();
        const tabs = root.querySelector<HTMLElement>('[role="tablist"]');
        expect(tabs).not.toBeNull();
        expect(root.querySelector('[role="tabpanel"]')).not.toBeNull();
        expect(root.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("字幕");

        tabs?.dispatchEvent(new KeyboardEvent("keydown", {key: "ArrowRight", bubbles: true}));
        await new Promise((resolve) => setTimeout(resolve, 30));
        const selected = root.querySelector('[role="tab"][aria-selected="true"]');
        expect(selected?.textContent).toBe("样式");
    });


    it("点击在线结果的「使用」会触发回调", async () => {
        const {panel, root, callbacks} = await mountPanel();
        panel.setProgress({
            providerStates: {},
            results: [{
                providerId: "xunlei",
                sourceId: "source-1",
                title: "ABC-123.srt",
                format: "srt",
            }],
            done: true,
        });
        await new Promise((resolve) => setTimeout(resolve, 30));
        const useButton = [...root.querySelectorAll<HTMLButtonElement>("button")]
            .find((button) => button.textContent === "使用");
        expect(useButton).toBeDefined();
        useButton?.click();
        expect(callbacks.onSelectResult).toHaveBeenCalledTimes(1);
    });

    it("showConfirm 返回 Promise 并由按钮结束", async () => {
        const {panel, root} = await mountPanel();
        const promise = panel.showConfirm("确定继续？");
        const dialog = root.querySelector<HTMLElement>('[role="dialog"][aria-label="确认操作"]');
        expect(dialog).not.toBeNull();
        const buttons = dialog?.querySelectorAll<HTMLButtonElement>(".modal-actions button");
        expect(buttons).toHaveLength(2);
        buttons?.[1].click();
        await expect(promise).resolves.toBe(true);
    });

    it("toast 使用 aria-live 状态区域", async () => {
        const {panel, root} = await mountPanel();
        panel.showToast("测试提示");
        const toast = root.querySelector<HTMLElement>('.toast');
        expect(toast?.getAttribute("role")).toBe("status");
        expect(toast?.getAttribute("aria-live")).toBe("polite");
    });
});

describe("SubtitlePanel fullscreen host", () => {
    function mockFullscreenElement(element: Element | null): () => void {
        Object.defineProperty(document, "fullscreenElement", {
            configurable: true,
            get: () => element,
        });
        return () => {
            delete (document as unknown as Record<string, unknown>).fullscreenElement;
        };
    }

    it("全屏进入时把面板宿主移入全屏元素，退出后回到 body", async () => {
        const {root} = await mountPanel();
        const hostEl = root.host;
        const fullscreenEl = document.createElement("div");
        document.body.appendChild(fullscreenEl);
        const restore = mockFullscreenElement(fullscreenEl);
        try {
            document.dispatchEvent(new Event("fullscreenchange"));
            expect(hostEl.parentElement).toBe(fullscreenEl);
            // 面板本身仍处于打开状态，shadow root 随宿主一起移动。
            expect(root.querySelector(".panel.open")).not.toBeNull();

            Object.defineProperty(document, "fullscreenElement", {
                configurable: true,
                get: () => null,
            });
            document.dispatchEvent(new Event("fullscreenchange"));
            expect(hostEl.parentElement).toBe(document.body);
        } finally {
            restore();
        }
    });

    it("全屏元素是 video 本身时不把宿主移入 video", async () => {
        const {root} = await mountPanel();
        const hostEl = root.host;
        const video = document.createElement("video");
        document.body.appendChild(video);
        const restore = mockFullscreenElement(video);
        try {
            document.dispatchEvent(new Event("fullscreenchange"));
            expect(hostEl.parentElement).toBe(document.body);
        } finally {
            restore();
        }
    });

    it("全屏期间宿主被页面重绘移除时，再次打开面板会重新挂回全屏元素", async () => {
        const {panel, root} = await mountPanel();
        const hostEl = root.host;
        const fullscreenEl = document.createElement("div");
        document.body.appendChild(fullscreenEl);
        const restore = mockFullscreenElement(fullscreenEl);
        try {
            document.dispatchEvent(new Event("fullscreenchange"));
            expect(hostEl.parentElement).toBe(fullscreenEl);

            hostEl.remove();
            expect(hostEl.isConnected).toBe(false);

            panel.hide();
            panel.show("subs");
            expect(hostEl.parentElement).toBe(fullscreenEl);
        } finally {
            restore();
        }
    });
});

describe("SubtitlePanel 在线结果来源 Tab", () => {
    const flush = () => new Promise((resolve) => setTimeout(resolve, 30));

    function makeResult(providerId: string, sourceId: string, title: string) {
        return {providerId, sourceId, title, format: "srt" as const};
    }

    function sourceTabs(root: ShadowRoot): HTMLButtonElement[] {
        return [...root.querySelectorAll<HTMLButtonElement>(".source-tab")];
    }

    it("展示 全部/迅雷/SubtitleCat/AVSub 四个 Tab 并带数量，默认选中全部", async () => {
        const {panel, root} = await mountPanel();
        panel.setProgress({
            providerStates: {
                xunlei: {providerId: "xunlei", status: "success", resultCount: 1},
                subtitlecat: {providerId: "subtitlecat", status: "no-results", resultCount: 0},
                avsub: {providerId: "avsub", status: "success", resultCount: 1},
            },
            results: [
                makeResult("xunlei", "x-1", "迅雷字幕A"),
                makeResult("avsub", "a-1", "AVSub字幕B"),
            ],
            done: true,
        });
        await flush();

        const tabs = sourceTabs(root);
        expect(tabs.map((tab) => tab.textContent)).toEqual([
            "全部(2)",
            "迅雷(1)",
            "SubtitleCat(0)",
            "AVSub(1)",
        ]);
        expect(tabs[0].getAttribute("aria-pressed")).toBe("true");
        expect(tabs[0].classList.contains("active")).toBe(true);
        // 全部模式下两条结果都显示
        expect(root.textContent).toContain("迅雷字幕A");
        expect(root.textContent).toContain("AVSub字幕B");
    });

    it("点击来源 Tab 只展示该来源列表，再点全部恢复", async () => {
        const {panel, root} = await mountPanel();
        panel.setProgress({
            providerStates: {
                xunlei: {providerId: "xunlei", status: "success", resultCount: 1},
                subtitlecat: {providerId: "subtitlecat", status: "no-results", resultCount: 0},
                avsub: {providerId: "avsub", status: "success", resultCount: 1},
            },
            results: [
                makeResult("xunlei", "x-1", "迅雷字幕A"),
                makeResult("avsub", "a-1", "AVSub字幕B"),
            ],
            done: true,
        });
        await flush();

        sourceTabs(root).find((tab) => tab.textContent === "AVSub(1)")?.click();
        await flush();

        expect(root.textContent).toContain("AVSub字幕B");
        expect(root.textContent).not.toContain("迅雷字幕A");
        const avsubTab = sourceTabs(root).find((tab) => tab.dataset.sourceTab === "avsub");
        expect(avsubTab?.getAttribute("aria-pressed")).toBe("true");

        sourceTabs(root).find((tab) => tab.dataset.sourceTab === "all")?.click();
        await flush();
        expect(root.textContent).toContain("AVSub字幕B");
        expect(root.textContent).toContain("迅雷字幕A");
    });

    it("选中来源没有结果且失败时给出该来源的失败提示", async () => {
        const {panel, root} = await mountPanel();
        panel.setProgress({
            providerStates: {
                xunlei: {providerId: "xunlei", status: "success", resultCount: 1},
                subtitlecat: {
                    providerId: "subtitlecat",
                    status: "error",
                    resultCount: 0,
                    errorMessage: "站点超时",
                },
                avsub: {providerId: "avsub", status: "no-results", resultCount: 0},
            },
            results: [makeResult("xunlei", "x-1", "迅雷字幕A")],
            done: true,
        });
        await flush();

        sourceTabs(root).find((tab) => tab.textContent === "SubtitleCat(0)")?.click();
        await flush();
        expect(root.querySelector(".empty")?.textContent).toContain("SubtitleCat 搜索失败：站点超时");

        sourceTabs(root).find((tab) => tab.textContent === "AVSub(0)")?.click();
        await flush();
        expect(root.querySelector(".empty")?.textContent).toBe("AVSub 没有搜索到字幕");
    });

    it("搜索进行中未返回的来源显示省略号，空列表提示正在搜索", async () => {
        const {panel, root} = await mountPanel();
        panel.setProgress({
            providerStates: {
                xunlei: {providerId: "xunlei", status: "searching", resultCount: 0},
                subtitlecat: {providerId: "subtitlecat", status: "pending", resultCount: 0},
                avsub: {providerId: "avsub", status: "pending", resultCount: 0},
            },
            results: [],
            done: false,
        });
        await flush();

        expect(sourceTabs(root).map((tab) => tab.textContent)).toEqual([
            "全部(0)",
            "迅雷(…)",
            "SubtitleCat(…)",
            "AVSub(…)",
        ]);
        expect(root.querySelector(".empty")?.textContent).toBe("正在搜索，请稍候…");
    });

    it("新一轮搜索开始时来源筛选重置为全部", async () => {
        const {panel, root} = await mountPanel();
        const providerStates = {
            xunlei: {providerId: "xunlei", status: "success" as const, resultCount: 1},
            subtitlecat: {providerId: "subtitlecat", status: "no-results" as const, resultCount: 0},
            avsub: {providerId: "avsub", status: "success" as const, resultCount: 1},
        };
        panel.setProgress({
            providerStates,
            results: [
                makeResult("xunlei", "x-1", "迅雷字幕A"),
                makeResult("avsub", "a-1", "AVSub字幕B"),
            ],
            done: true,
        });
        await flush();

        sourceTabs(root).find((tab) => tab.dataset.sourceTab === "avsub")?.click();
        await flush();
        expect(root.textContent).not.toContain("迅雷字幕A");

        panel.setProgress({
            providerStates: {
                xunlei: {providerId: "xunlei", status: "searching", resultCount: 0},
                subtitlecat: {providerId: "subtitlecat", status: "searching", resultCount: 0},
                avsub: {providerId: "avsub", status: "searching", resultCount: 0},
            },
            results: [],
            done: false,
        });
        await flush();

        const allTab = sourceTabs(root).find((tab) => tab.dataset.sourceTab === "all");
        expect(allTab?.getAttribute("aria-pressed")).toBe("true");
        expect(allTab?.classList.contains("active")).toBe(true);
    });
});

describe("SubtitlePanel 字幕来源开关", () => {
    const flush = () => new Promise((resolve) => setTimeout(resolve, 30));

    function providerToggle(root: ShadowRoot, providerId: string): HTMLButtonElement | undefined {
        const providerName = {xunlei: "迅雷字幕", subtitlecat: "SubtitleCat", avsub: "AVSub"}[providerId];
        return [...root.querySelectorAll<HTMLButtonElement>(".btn")]
            .find((button) => button.getAttribute("aria-label") === `${providerName} 字幕源`);
    }

    it("同步页展示三个来源开关，默认全部开启，点击后回调切换状态", async () => {
        const {root, callbacks} = await mountPanel();
        const syncTab = [...root.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
            .find((tab) => tab.textContent === "同步");
        syncTab?.click();
        await flush();

        for (const id of ["xunlei", "subtitlecat", "avsub"]) {
            const toggle = providerToggle(root, id);
            expect(toggle?.textContent).toBe("已开启");
            expect(toggle?.getAttribute("aria-pressed")).toBe("true");
        }

        providerToggle(root, "avsub")?.click();
        expect(callbacks.onProviderToggle).toHaveBeenCalledWith("avsub", false);
        expect(providerToggle(root, "avsub")?.textContent).toBe("已关闭");
        expect(providerToggle(root, "avsub")?.getAttribute("aria-pressed")).toBe("false");

        providerToggle(root, "avsub")?.click();
        expect(callbacks.onProviderToggle).toHaveBeenLastCalledWith("avsub", true);
        expect(providerToggle(root, "avsub")?.textContent).toBe("已开启");
    });

    it("关闭的来源不出现在来源 Tab 中，其旧结果也不展示", async () => {
        const {panel, root} = await mountPanel();
        panel.setSettings({...DEFAULT_SETTINGS, providers: {avsub: {enabled: false}}});
        await flush();
        panel.setProgress({
            providerStates: {
                xunlei: {providerId: "xunlei", status: "success", resultCount: 1},
                avsub: {providerId: "avsub", status: "success", resultCount: 1},
            },
            results: [
                {providerId: "xunlei", sourceId: "x-1", title: "迅雷字幕A", format: "srt" as const},
                {providerId: "avsub", sourceId: "a-1", title: "AVSub字幕B", format: "srt" as const},
            ],
            done: true,
        });
        await flush();

        const tabs = [...root.querySelectorAll<HTMLButtonElement>(".source-tab")];
        expect(tabs.map((tab) => tab.textContent)).toEqual(["全部(1)", "迅雷(1)", "SubtitleCat(0)"]);
        expect(root.textContent).toContain("迅雷字幕A");
        expect(root.textContent).not.toContain("AVSub字幕B");
    });

    it("关闭全部来源时提示到同步页开启，且不显示来源 Tab 以外的来源项", async () => {
        const {panel, root} = await mountPanel();
        panel.setSettings({
            ...DEFAULT_SETTINGS,
            providers: {
                xunlei: {enabled: false},
                subtitlecat: {enabled: false},
                avsub: {enabled: false},
            },
        });
        await flush();
        panel.setProgress({providerStates: {}, results: [], done: true});
        await flush();

        const tabs = [...root.querySelectorAll<HTMLButtonElement>(".source-tab")];
        expect(tabs.map((tab) => tab.textContent)).toEqual(["全部(0)"]);
        expect(root.querySelector(".empty")?.textContent).toBe(
            "未开启任何字幕来源，请在「同步」页的字幕来源中开启",
        );
    });

    it("当前选中的来源被关闭后自动回到「全部」", async () => {
        const {panel, root} = await mountPanel();
        const progress = {
            providerStates: {
                xunlei: {providerId: "xunlei", status: "success" as const, resultCount: 1},
                avsub: {providerId: "avsub", status: "success" as const, resultCount: 1},
            },
            results: [
                {providerId: "xunlei", sourceId: "x-1", title: "迅雷字幕A", format: "srt" as const},
                {providerId: "avsub", sourceId: "a-1", title: "AVSub字幕B", format: "srt" as const},
            ],
            done: true,
        };
        panel.setProgress(progress);
        await flush();

        [...root.querySelectorAll<HTMLButtonElement>(".source-tab")]
            .find((tab) => tab.dataset.sourceTab === "avsub")?.click();
        await flush();
        expect(root.textContent).not.toContain("迅雷字幕A");

        panel.setSettings({...DEFAULT_SETTINGS, providers: {avsub: {enabled: false}}});
        await flush();

        const allTab = [...root.querySelectorAll<HTMLButtonElement>(".source-tab")]
            .find((tab) => tab.dataset.sourceTab === "all");
        expect(allTab?.getAttribute("aria-pressed")).toBe("true");
        expect(root.textContent).toContain("迅雷字幕A");
        expect(root.textContent).not.toContain("AVSub字幕B");
    });
});
