import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {SubtitlePanel, type PanelCallbacks} from "../../src/ui/panel";
import {DEFAULT_SETTINGS, type GlobalSettings} from "../../src/settings/settings-service";
import type {VideoIdentity} from "../../src/identity/video-identity";
import type {SubtitleRecord} from "../../src/storage/database";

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
        onUploadSettingsChange: vi.fn(),
        onShortcutChange: vi.fn(),
        onClearCache: vi.fn(),
        onDeleteSubtitle: vi.fn(),
        onCleanupCache: vi.fn(),
        onDeduplicateCache: vi.fn(),
        onExportAll: vi.fn(),
        onExportSubtitle: vi.fn(),
        onExportSubtitles: vi.fn(),
        onRefreshSync: vi.fn(),
        onClearRemoteSync: vi.fn(),
        onPositioningChange: vi.fn(),
        onCheckProviders: vi.fn(),
        onBackfillSources: vi.fn(),
        onProviderToggle: vi.fn(),
        onReuseSameCodeSubtitle: vi.fn(),
        onAvsubAccountSave: vi.fn(async () => ({ok: true})),
        getAvsubAuthState: vi.fn(() => ({state: "guest" as const})),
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

async function mountPanel(settings: GlobalSettings = DEFAULT_SETTINGS): Promise<{
    panel: SubtitlePanel;
    root: ShadowRoot;
    callbacks: PanelCallbacks;
}> {
    const callbacks = makeCallbacks();
    const instance = new SubtitlePanel(callbacks);
    instance.mount();
    instance.setSettings(settings);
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
        expect(selected?.textContent).toBe("外观");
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

    it("在线结果点击使用后对应行背景高亮，切换使用另一条时高亮跟随切换", async () => {
        const {panel, root} = await mountPanel();
        const first = {
            providerId: "xunlei",
            sourceId: "source-1",
            title: "ABC-123.srt",
            format: "srt" as const,
        };
        const second = {
            providerId: "subtitlecat",
            sourceId: "source-2",
            title: "ABC-123 中文字幕.srt",
            format: "srt" as const,
        };
        panel.setProgress({
            providerStates: {},
            results: [first, second],
            done: true,
        });
        await new Promise((resolve) => setTimeout(resolve, 30));

        const rows = () => [...root.querySelectorAll<HTMLElement>(".tab-pane .result")];
        expect(rows()).toHaveLength(2);
        expect(root.querySelector(".result.active")).toBeNull();

        // 模拟应用层：下载/缓存成功后应用字幕并标记选中的在线结果。
        panel.setCurrentSubtitle(first.title, "sub-1");
        panel.setActiveResult(first);
        await new Promise((resolve) => setTimeout(resolve, 30));
        let activeRows = root.querySelectorAll<HTMLElement>(".result.active");
        expect(activeRows).toHaveLength(1);
        expect(activeRows[0]?.querySelector(".result-title")?.textContent).toBe("ABC-123.srt");
        expect(activeRows[0]?.querySelector(".badge-active")?.textContent).toBe("使用中");
        expect(activeRows[0]?.querySelector<HTMLButtonElement>(".btn-active")?.textContent).toBe("已使用");
        expect(activeRows[0]?.querySelector<HTMLButtonElement>(".btn-active")?.disabled).toBe(true);

        panel.setCurrentSubtitle(second.title, "sub-2");
        panel.setActiveResult(second);
        await new Promise((resolve) => setTimeout(resolve, 30));
        activeRows = root.querySelectorAll<HTMLElement>(".result.active");
        expect(activeRows).toHaveLength(1);
        expect(activeRows[0]?.querySelector(".result-title")?.textContent).toBe("ABC-123 中文字幕.srt");

        // 切换到本地导入字幕（无在线来源）时旧高亮清掉。
        panel.setCurrentSubtitle("本地字幕.srt", "sub-3");
        panel.setActiveResult(null);
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(root.querySelector(".result.active")).toBeNull();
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
    // 默认只开启迅雷与 SubtitleCat；这几个用例验证四个来源 Tab，显式把 AVSub 打开。
    const allSources = {...DEFAULT_SETTINGS, providers: {avsub: {enabled: true}}};

    function makeResult(providerId: string, sourceId: string, title: string) {
        return {providerId, sourceId, title, format: "srt" as const};
    }

    function sourceTabs(root: ShadowRoot): HTMLButtonElement[] {
        return [...root.querySelectorAll<HTMLButtonElement>(".source-tab")];
    }

    it("展示 全部/迅雷/SubtitleCat/AVSub 四个 Tab 并带数量，默认选中全部", async () => {
        const {panel, root} = await mountPanel(allSources);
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
        const {panel, root} = await mountPanel(allSources);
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
        const {panel, root} = await mountPanel(allSources);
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
        const {panel, root} = await mountPanel(allSources);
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
        const {panel, root} = await mountPanel(allSources);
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

describe("SubtitlePanel 同番号缓存复用", () => {
    const flush = () => new Promise((resolve) => setTimeout(resolve, 30));

    function makeCachedRecord(over: Partial<SubtitleRecord> = {}): SubtitleRecord {
        return {
            id: "sub-other-1",
            videoKey: "id:other-file|dur:120",
            code: "ABC-123",
            providerId: "xunlei",
            title: "ABC-123 中文字幕.srt",
            format: "srt",
            rawBlob: new Blob(["1\n00:00:01,000 --> 00:00:02,000\n你好\n"]),
            encoding: "utf-8",
            cues: [{id: 1, startMs: 1000, endMs: 2000, text: "你好", sourceOrder: 0}],
            cueCount: 1,
            checksum: "chk-1",
            createdAt: 100,
            lastUsedAt: 200,
            parserVersion: 1,
            ...over,
        };
    }

    function sameCodeSection(root: ShadowRoot): HTMLElement | undefined {
        return [...root.querySelectorAll<HTMLElement>(".tab-pane .section")]
            .find((el) => el.querySelector(".section-title")?.textContent?.startsWith("同番号缓存可复用"));
    }

    it("其他视频文件有同番号缓存且当前视频没选字幕时，展示同番号缓存区并可点击「复用」", async () => {
        const {panel, root, callbacks} = await mountPanel();
        const record = makeCachedRecord();
        panel.setSameCodeSubtitles([record]);
        await flush();

        const section = sameCodeSection(root);
        expect(section).toBeDefined();
        expect(section?.querySelector(".section-title")?.textContent).toBe("同番号缓存可复用（1）");
        expect(section?.textContent).toContain("ABC-123");
        expect(section?.textContent).toContain("原视频的缓存保留");
        expect(section?.textContent).toContain("ABC-123 中文字幕.srt");

        const reuseBtn = [...(section?.querySelectorAll<HTMLButtonElement>("button") ?? [])]
            .find((b) => b.textContent === "复用");
        expect(reuseBtn).toBeDefined();
        reuseBtn?.click();
        expect(callbacks.onReuseSameCodeSubtitle).toHaveBeenCalledWith(record);
        // 仅点击不自动调用下载/搜索
        expect(callbacks.onSearch).not.toHaveBeenCalled();
        expect(callbacks.onDownloadResult).not.toHaveBeenCalled();
    });

    it("当前视频已选中字幕后隐藏同番号缓存区；清空选中后重新出现", async () => {
        const {panel, root} = await mountPanel();
        panel.setSameCodeSubtitles([makeCachedRecord()]);
        panel.setCurrentSubtitle("ABC-123 当前字幕.srt", "sub-current");
        await flush();
        expect(sameCodeSection(root)).toBeUndefined();

        panel.setCurrentSubtitle(null);
        await flush();
        expect(sameCodeSection(root)).toBeDefined();
    });

    it("切换视频（videoKey 变化）时清空上一个视频的同番号缓存候选", async () => {
        const {panel, root} = await mountPanel();
        panel.setSameCodeSubtitles([makeCachedRecord()]);
        await flush();
        expect(sameCodeSection(root)).toBeDefined();

        panel.setIdentity({...identity, videoKey: "id:file-2|dur:200", fileId: "file-2"});
        await flush();
        expect(sameCodeSection(root)).toBeUndefined();
    });

    it("没有同番号缓存候选时不显示该区块，不影响已缓存列表", async () => {
        const {panel, root} = await mountPanel();
        panel.setSameCodeSubtitles([]);
        panel.setCachedSubtitles([makeCachedRecord({id: "sub-own", videoKey: identity.videoKey})]);
        await flush();
        expect(sameCodeSection(root)).toBeUndefined();
        expect(root.textContent).toContain("已缓存（1）");
    });
});

describe("SubtitlePanel AVSub 账号", () => {
    const flush = () => new Promise((resolve) => setTimeout(resolve, 30));

    function tab(root: ShadowRoot, label: string): HTMLButtonElement {
        const found = [...root.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
            .find((el) => el.textContent === label);
        if (!found) throw new Error(`tab not found: ${label}`);
        return found;
    }

    function openAccountSection(root: ShadowRoot): HTMLElement {
        const title = [...root.querySelectorAll<HTMLElement>(".tab-pane .section-title")]
            .find((el) => el.textContent === "AVSub 账号（可选）");
        if (!title) throw new Error("AVSub 账号 section not found");
        return title.parentElement as HTMLElement;
    }

    function accountButton(section: HTMLElement, text: string): HTMLButtonElement {
        const found = [...section.querySelectorAll<HTMLButtonElement>("button")]
            .find((el) => el.textContent === text);
        if (!found) throw new Error(`button not found: ${text}`);
        return found;
    }

    it("设置页有账号/密码输入框与保存并登录/清除账号按钮，默认显示访客状态", async () => {
        const {root} = await mountPanel();
        tab(root, "设置").click();
        await flush();

        const section = openAccountSection(root);
        const user = section.querySelector<HTMLInputElement>('input[aria-label="AVSub 账号"]');
        const pass = section.querySelector<HTMLInputElement>('input[aria-label="AVSub 密码"]');
        expect(user?.type).toBe("text");
        expect(pass?.type).toBe("password");
        expect(user?.value).toBe("");
        expect(pass?.value).toBe("");
        expect(accountButton(section, "保存并登录")).toBeDefined();
        expect(accountButton(section, "清除账号")).toBeDefined();
        const status = section.querySelector<HTMLElement>('[data-role="avsub-auth-status"]');
        expect(status?.textContent).toBe("未填写账号，按访客请求");
        expect(status?.dataset.state).toBe("guest");
    });

    it("填写账号密码后点击保存并登录：回调收到去空格的账号与原样密码，并显示结果", async () => {
        const {root, callbacks} = await mountPanel();
        tab(root, "设置").click();
        await flush();
        const section = openAccountSection(root);
        const user = section.querySelector<HTMLInputElement>('input[aria-label="AVSub 账号"]')!;
        const pass = section.querySelector<HTMLInputElement>('input[aria-label="AVSub 密码"]')!;

        (callbacks.getAvsubAuthState as ReturnType<typeof vi.fn>).mockReturnValue({
            state: "logged-in",
            username: "user@example.com",
        });
        (callbacks.onAvsubAccountSave as ReturnType<typeof vi.fn>).mockResolvedValue({
            ok: true,
            message: "已登录：user@example.com",
        });

        user.value = "  user@example.com  ";
        pass.value = "secret";
        accountButton(section, "保存并登录").click();
        await flush();

        expect(callbacks.onAvsubAccountSave).toHaveBeenCalledWith("user@example.com", "secret");
        const status = section.querySelector<HTMLElement>('[data-role="avsub-auth-status"]');
        expect(status?.textContent).toBe("已登录：user@example.com");
        expect(status?.dataset.state).toBe("logged-in");
    });

    it("只填其中一项时前端拦截并提示，不调用保存", async () => {
        const {root, callbacks} = await mountPanel();
        tab(root, "设置").click();
        await flush();
        const section = openAccountSection(root);
        const user = section.querySelector<HTMLInputElement>('input[aria-label="AVSub 账号"]')!;
        user.value = "user@example.com";
        accountButton(section, "保存并登录").click();
        await flush();

        expect(callbacks.onAvsubAccountSave).not.toHaveBeenCalled();
        const status = section.querySelector<HTMLElement>('[data-role="avsub-auth-status"]');
        expect(status?.textContent).toContain("请同时填写账号和密码");
        expect(status?.dataset.state).toBe("failed");
    });

    it("登录失败时展示失败原因，按钮恢复可点击", async () => {
        const {root, callbacks} = await mountPanel();
        tab(root, "设置").click();
        await flush();
        (callbacks.onAvsubAccountSave as ReturnType<typeof vi.fn>).mockResolvedValue({
            ok: false,
            message: "AVSub 登录失败：账号或密码错误",
        });
        const section = openAccountSection(root);
        section.querySelector<HTMLInputElement>('input[aria-label="AVSub 账号"]')!.value = "user@example.com";
        section.querySelector<HTMLInputElement>('input[aria-label="AVSub 密码"]')!.value = "wrong";
        accountButton(section, "保存并登录").click();
        await flush();

        const status = section.querySelector<HTMLElement>('[data-role="avsub-auth-status"]');
        expect(status?.textContent).toBe("AVSub 登录失败：账号或密码错误");
        expect(status?.dataset.state).toBe("failed");
        expect(accountButton(section, "保存并登录").disabled).toBe(false);
    });

    it("清除账号会清空输入并以空值调用保存回调", async () => {
        const {root, callbacks} = await mountPanel({
            ...DEFAULT_SETTINGS,
            accounts: {avsub: {username: "user@example.com", password: "secret"}},
        });
        tab(root, "设置").click();
        await flush();
        const section = openAccountSection(root);
        const user = section.querySelector<HTMLInputElement>('input[aria-label="AVSub 账号"]')!;
        const pass = section.querySelector<HTMLInputElement>('input[aria-label="AVSub 密码"]')!;
        expect(user.value).toBe("user@example.com");
        expect(pass.value).toBe("secret");

        (callbacks.onAvsubAccountSave as ReturnType<typeof vi.fn>).mockResolvedValue({
            ok: true,
            message: "已清除账号，将按访客请求",
        });
        accountButton(section, "清除账号").click();
        await flush();

        expect(callbacks.onAvsubAccountSave).toHaveBeenCalledWith("", "");
        expect(user.value).toBe("");
        expect(pass.value).toBe("");
        const status = section.querySelector<HTMLElement>('[data-role="avsub-auth-status"]');
        expect(status?.textContent).toBe("已清除账号，将按访客请求");
    });
});

describe("SubtitlePanel 字幕来源开关", () => {
    const flush = () => new Promise((resolve) => setTimeout(resolve, 30));

    function providerToggle(root: ShadowRoot, providerId: string): HTMLButtonElement | undefined {
        const providerName = {xunlei: "迅雷字幕", subtitlecat: "SubtitleCat", avsub: "AVSub"}[providerId];
        return [...root.querySelectorAll<HTMLButtonElement>(".btn")]
            .find((button) => button.getAttribute("aria-label") === `${providerName} 字幕源`);
    }

    it("设置页三个来源开关默认只开启迅雷字幕与 SubtitleCat，AVSub 默认关闭，点击后回调切换", async () => {
        const {root, callbacks} = await mountPanel();
        const settingsTab = [...root.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
            .find((tab) => tab.textContent === "设置");
        settingsTab?.click();
        await flush();

        expect(providerToggle(root, "xunlei")?.textContent).toBe("已开启");
        expect(providerToggle(root, "xunlei")?.getAttribute("aria-pressed")).toBe("true");
        expect(providerToggle(root, "subtitlecat")?.textContent).toBe("已开启");
        expect(providerToggle(root, "avsub")?.textContent).toBe("已关闭");
        expect(providerToggle(root, "avsub")?.getAttribute("aria-pressed")).toBe("false");

        providerToggle(root, "avsub")?.click();
        expect(callbacks.onProviderToggle).toHaveBeenCalledWith("avsub", true);
        expect(providerToggle(root, "avsub")?.textContent).toBe("已开启");

        providerToggle(root, "avsub")?.click();
        expect(callbacks.onProviderToggle).toHaveBeenLastCalledWith("avsub", false);
        expect(providerToggle(root, "avsub")?.textContent).toBe("已关闭");
        expect(providerToggle(root, "avsub")?.getAttribute("aria-pressed")).toBe("false");
    });

    it("默认设置下结果区只有迅雷与 SubtitleCat 两个来源 Tab", async () => {
        const {panel, root} = await mountPanel();
        panel.setProgress({
            providerStates: {
                xunlei: {providerId: "xunlei", status: "success", resultCount: 1},
                subtitlecat: {providerId: "subtitlecat", status: "success", resultCount: 1},
            },
            results: [
                {providerId: "xunlei", sourceId: "x-1", title: "迅雷字幕A", format: "srt" as const},
                {providerId: "subtitlecat", sourceId: "s-1", title: "SubtitleCat字幕", format: "srt" as const},
            ],
            done: true,
        });
        await flush();

        const tabs = [...root.querySelectorAll<HTMLButtonElement>(".source-tab")];
        expect(tabs.map((tab) => tab.textContent)).toEqual(["全部(2)", "迅雷(1)", "SubtitleCat(1)"]);
    });

    it("关闭的来源不出现在来源 Tab 中，其旧结果也不展示", async () => {
        const {panel, root} = await mountPanel();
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

    it("关闭全部来源时提示到设置页开启，且不显示来源 Tab 以外的来源项", async () => {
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
            "未开启任何字幕来源，请在「设置」页的字幕来源中开启",
        );
    });

    it("当前选中的来源被关闭后自动回到「全部」", async () => {
        const {panel, root} = await mountPanel({...DEFAULT_SETTINGS, providers: {avsub: {enabled: true}}});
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

describe("SubtitlePanel 番号贪婪过滤字幕标题", () => {
    const flush = () => new Promise((resolve) => setTimeout(resolve, 30));

    it("不区分大小写、允许分隔符差异，过滤掉标题不含番号的结果，Tab/标题/chip 数量都是过滤后的", async () => {
        const {panel, root} = await mountPanel();
        panel.setProgress({
            code: "IPX-743",
            providerStates: {
                xunlei: {providerId: "xunlei", status: "success", resultCount: 3},
                subtitlecat: {providerId: "subtitlecat", status: "success", resultCount: 3},
            },
            results: [
                {providerId: "xunlei", sourceId: "x-1", title: "IPX-743-C.chs.srt", format: "srt" as const},
                {providerId: "xunlei", sourceId: "x-2", title: "ipx743 中文字幕.ass", format: "ass" as const},
                {providerId: "xunlei", sourceId: "x-3", title: "IPX-7430.srt", format: "srt" as const},
                {providerId: "subtitlecat", sourceId: "s-1", title: "[IPX 743] 字幕.srt", format: "srt" as const},
                {providerId: "subtitlecat", sourceId: "s-2", title: "完全无关的字幕.srt", format: "srt" as const},
                {providerId: "subtitlecat", sourceId: "s-3", title: "XIPX-743.srt", format: "srt" as const},
            ],
            done: true,
        });
        await flush();

        const tabs = [...root.querySelectorAll<HTMLButtonElement>(".source-tab")];
        expect(tabs.map((tab) => tab.textContent)).toEqual([
            "全部(3)",
            "迅雷(2)",
            "SubtitleCat(1)",
        ]);
        const titles = [...root.querySelectorAll(".section-title")].map((el) => el.textContent);
        expect(titles).toContain("在线结果（3）");
        expect(root.textContent).toContain("IPX-743-C.chs.srt");
        expect(root.textContent).toContain("ipx743 中文字幕.ass");
        expect(root.textContent).toContain("[IPX 743] 字幕.srt");
        expect(root.textContent).not.toContain("IPX-7430.srt");
        expect(root.textContent).not.toContain("完全无关的字幕.srt");
        expect(root.textContent).not.toContain("XIPX-743.srt");

        const chips = [...root.querySelectorAll<HTMLElement>(".chip")].map((chip) => chip.textContent);
        expect(chips).toEqual(["迅雷字幕 ✓ 2", "SubtitleCat ✓ 1"]);
    });

    it("点击来源 Tab 时数量也按番号过滤后的结果计算", async () => {
        const {panel, root} = await mountPanel();
        panel.setProgress({
            code: "abc-123",
            providerStates: {
                xunlei: {providerId: "xunlei", status: "success", resultCount: 2},
                subtitlecat: {providerId: "subtitlecat", status: "success", resultCount: 2},
            },
            results: [
                {providerId: "xunlei", sourceId: "x-1", title: "ABC-123.chs.srt", format: "srt" as const},
                {providerId: "xunlei", sourceId: "x-2", title: "其他番号.srt", format: "srt" as const},
                {providerId: "subtitlecat", sourceId: "s-1", title: "abc 123 繁体.srt", format: "srt" as const},
                {providerId: "subtitlecat", sourceId: "s-2", title: "ABC-1234.srt", format: "srt" as const},
            ],
            done: true,
        });
        await flush();

        const tabs = [...root.querySelectorAll<HTMLButtonElement>(".source-tab")];
        expect(tabs.map((tab) => tab.textContent)).toEqual(["全部(2)", "迅雷(1)", "SubtitleCat(1)"]);
        expect(root.textContent).not.toContain("其他番号.srt");
        expect(root.textContent).not.toContain("ABC-1234.srt");
    });

    it("全部结果都被番号过滤掉时给出明确提示", async () => {
        const {panel, root} = await mountPanel();
        panel.setProgress({
            code: "IPX-743",
            providerStates: {
                xunlei: {providerId: "xunlei", status: "success", resultCount: 2},
            },
            results: [
                {providerId: "xunlei", sourceId: "x-1", title: "IPX-999.srt", format: "srt" as const},
                {providerId: "xunlei", sourceId: "x-2", title: "无关字幕.srt", format: "srt" as const},
            ],
            done: true,
        });
        await flush();

        const tabs = [...root.querySelectorAll<HTMLButtonElement>(".source-tab")];
        expect(tabs.map((tab) => tab.textContent)).toEqual(["全部(0)", "迅雷(0)", "SubtitleCat(0)"]);
        expect(root.querySelector(".empty")?.textContent).toBe(
            "没有标题包含番号 IPX-743 的字幕（已过滤 2 条不相关结果）",
        );
    });

    it("进度里没有番号时保持原有展示（不过滤）", async () => {
        const {panel, root} = await mountPanel();
        panel.setProgress({
            providerStates: {
                xunlei: {providerId: "xunlei", status: "success", resultCount: 1},
            },
            results: [
                {providerId: "xunlei", sourceId: "x-1", title: "任意标题.srt", format: "srt" as const},
            ],
            done: true,
        });
        await flush();
        expect(root.textContent).toContain("任意标题.srt");
    });
});

describe("SubtitlePanel CC 按钮在播放器控制栏中的位置", () => {
    const wait = (ms = 180) => new Promise((resolve) => setTimeout(resolve, ms));
    // jsdom 下 getBoundingClientRect 宽高恒为 0，而 findNativeSubtitleControl 只接受可见按钮。
    let rectSpy: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
        rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
            width: 30, height: 20, top: 0, left: 0, right: 30, bottom: 20, x: 0, y: 0,
            toJSON: () => ({}),
        } as DOMRect);
    });
    afterEach(() => {
        rectSpy.mockRestore();
    });

    function makePlayerRoot(html: string): HTMLElement {
        const rootEl = document.createElement("div");
        rootEl.innerHTML = html;
        document.body.appendChild(rootEl);
        return rootEl;
    }

    it("新版 115 播放器：字幕按钮与 1080P/倍速/图标同处一个工具栏分组时，CC 紧跟字幕按钮而不是分组末尾", async () => {
        const rootEl = makePlayerRoot(`
            <div class="bar">
                <div class="left">0:01 / 2:28:14</div>
                <div class="flex items-center gap-4" id="tools">
                    <button id="sub-btn" class="text-white hover:text-blue-400">字幕</button>
                    <div class="contents" id="rest">
                        <button>1080P</button>
                        <button>倍速</button>
                        <button aria-label="截图并保存">截图</button>
                    </div>
                </div>
            </div>
        `);
        const {panel} = await mountPanel();
        panel.mountPlayerControls(rootEl);
        await wait();

        const group = rootEl.querySelector("#tools")!;
        const subBtn = rootEl.querySelector("#sub-btn")!;
        const rest = rootEl.querySelector("#rest")!;
        const toggle = group.querySelector<HTMLElement>('[data-userscript="subtitle-toggle"]');

        expect(toggle).not.toBeNull();
        expect(toggle?.textContent).toBe("CC");
        // CC 必须紧挨着「字幕」按钮，并位于它之后；1080P/倍速等仍在 CC 之后。
        expect(toggle?.previousElementSibling).toBe(subBtn);
        expect(toggle?.nextElementSibling).toBe(rest);
        expect(toggle?.parentElement).toBe(group);
        expect(group.lastElementChild).toBe(rest);
    });

    it("早期新版结构：字幕按钮单独包在 div.relative 中时，CC 插在该包裹层之后", async () => {
        const rootEl = makePlayerRoot(`
            <div class="bar" id="bar">
                <div class="relative" id="wrap"><button id="sub-btn">字幕</button></div>
                <button id="speed">倍速</button>
            </div>
        `);
        const {panel} = await mountPanel();
        panel.mountPlayerControls(rootEl);
        await wait();

        const bar = rootEl.querySelector("#bar")!;
        const wrap = rootEl.querySelector("#wrap")!;
        const speed = rootEl.querySelector("#speed")!;
        const toggle = bar.querySelector<HTMLElement>('[data-userscript="subtitle-toggle"]');

        expect(toggle).not.toBeNull();
        expect(toggle?.previousElementSibling).toBe(wrap);
        expect(toggle?.nextElementSibling).toBe(speed);
        expect(toggle?.className).toBe("relative");
    });

    it("文案变化时按 aria-label 回退定位，CC 仍在字幕按钮之后；播放器重绘后按钮重新挂回", async () => {
        const rootEl = makePlayerRoot(`
            <div class="flex items-center gap-4" id="tools">
                <button id="sub-btn" aria-label="字幕设置">Sub</button>
                <button id="speed">倍速</button>
            </div>
        `);
        const {panel} = await mountPanel();
        panel.mountPlayerControls(rootEl);
        await wait();
        let group = rootEl.querySelector("#tools")!;
        let toggle = group.querySelector<HTMLElement>('[data-userscript="subtitle-toggle"]');
        expect(toggle?.previousElementSibling).toBe(rootEl.querySelector("#sub-btn"));

        // 模拟 SPA 重绘：整组控件被 React 替换掉，观察器应把 CC 重新插到新字幕按钮后面。
        group.remove();
        group = document.createElement("div");
        group.className = "flex items-center gap-4";
        group.id = "tools";
        group.innerHTML = '<button id="sub-btn">字幕</button><button id="speed">倍速</button>';
        rootEl.appendChild(group);
        await wait();
        toggle = group.querySelector<HTMLElement>('[data-userscript="subtitle-toggle"]');
        expect(toggle).not.toBeNull();
        expect(toggle?.previousElementSibling).toBe(group.querySelector("#sub-btn"));
        expect(toggle?.nextElementSibling).toBe(group.querySelector("#speed"));
    });
});

describe("SubtitlePanel 信息架构重排", () => {
    const flush = () => new Promise((resolve) => setTimeout(resolve, 30));

    function tab(root: ShadowRoot, label: string): HTMLButtonElement {
        const found = [...root.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
            .find((el) => el.textContent === label);
        if (!found) throw new Error(`tab not found: ${label}`);
        return found;
    }

    function sectionTitles(root: ShadowRoot): string[] {
        return [...root.querySelectorAll<HTMLElement>(".tab-pane .section-title")]
            .map((el) => el.textContent ?? "");
    }

    function buttonTexts(root: ShadowRoot): string[] {
        return [...root.querySelectorAll<HTMLButtonElement>(".tab-body button, .body button")]
            .map((el) => (el.textContent ?? "").trim());
    }

    it("顶层 Tab 依次为 字幕 / 外观 / 缓存 / 设置，默认选中字幕", async () => {
        const {root} = await mountPanel();
        const labels = [...root.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
            .map((el) => el.textContent);
        expect(labels).toEqual(["字幕", "外观", "缓存", "设置"]);
        expect(root.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("字幕");
    });

    it("字幕页只保留当前视频相关操作：无自动搜开关、无关闭字幕按钮，有当前视频/搜索/导入", async () => {
        const {panel, root} = await mountPanel();
        panel.setCurrentSubtitle("ABC-123.srt", "sub-1");
        await flush();

        expect(sectionTitles(root)[0]).toBe("当前视频");
        const texts = buttonTexts(root);
        expect(texts).toContain("搜索");
        expect(texts).toContain("导入本地字幕");
        expect(texts).toContain("缓存字幕管理");
        expect(texts).not.toContain("关闭字幕");
        expect(root.textContent).not.toContain("无缓存自动搜");
        // 独立的「当前字幕：xxx」块已移除，改由已缓存列表的「使用中」高亮承担。
        expect(root.querySelector(".info")?.textContent).not.toContain("当前字幕：ABC-123.srt");
    });

    it("外观页按 实时预览 / 文字 / 描边与阴影 / 背景 / 布局与位置 / 时间同步 分组，并包含时间偏移控件", async () => {
        const {root} = await mountPanel();
        tab(root, "外观").click();
        await flush();

        expect(sectionTitles(root)).toEqual([
            "实时预览",
            "文字",
            "描边与阴影",
            "背景",
            "布局与位置",
            "时间同步",
        ]);
        const texts = buttonTexts(root);
        expect(texts).toContain("调整位置");
        expect(texts).toContain("-500ms");
        expect(texts).toContain("+500ms");
        expect(root.querySelector<HTMLInputElement>('input[aria-label="字幕时间偏移"]')).not.toBeNull();
        // 原样式页里没有标题的「文字阴影」现在归入「描边与阴影」。
        const shadowToggle = [...root.querySelectorAll<HTMLButtonElement>("button")]
            .find((el) => el.closest(".row")?.textContent?.includes("文字阴影"));
        expect(shadowToggle).toBeDefined();
    });

    it("设置页包含 字幕来源 / AVSub 账号 / 搜索 / 快捷键 / 跨播放域名同步，跨域名同步按钮从缓存页搬到这里", async () => {
        const {root} = await mountPanel();
        tab(root, "设置").click();
        await flush();

        expect(sectionTitles(root)).toEqual([
            "字幕来源",
            "AVSub 账号（可选）",
            "搜索",
            "115 自动上传",
            "快捷键",
            "跨播放域名同步",
        ]);
        const texts = buttonTexts(root);
        expect(texts).toContain("检测来源");
        expect(texts).toContain("已开启"); // 无缓存自动搜 / 快捷键 / 来源开关的初始状态
        expect(texts).toContain("刷新同步索引");
        expect(texts).toContain("补齐来源信息");
        expect(texts).toContain("清理远程索引");
        expect(root.textContent).toContain("无缓存自动搜");
        expect(root.textContent).toContain("Alt+C");
    });

    it("设置页「115 自动上传」两个开关默认关闭，点击可切换并回调", async () => {
        const {root, callbacks} = await mountPanel();
        tab(root, "设置").click();
        await flush();

        const uploadToggle = root.querySelector<HTMLButtonElement>(
            'button[aria-label="自动上传字幕到 115 目录"]',
        )!;
        const uploadAllToggle = root.querySelector<HTMLButtonElement>(
            'button[aria-label="上传到同番号所有文件夹"]',
        )!;
        expect(uploadToggle.textContent).toBe("已关闭");
        expect(uploadToggle.getAttribute("aria-pressed")).toBe("false");
        expect(uploadAllToggle.textContent).toBe("已关闭");
        expect(uploadAllToggle.getAttribute("aria-pressed")).toBe("false");

        uploadToggle.click();
        expect(uploadToggle.textContent).toBe("已开启");
        expect(uploadToggle.getAttribute("aria-pressed")).toBe("true");
        expect(callbacks.onUploadSettingsChange).toHaveBeenLastCalledWith({enabled: true});

        uploadAllToggle.click();
        expect(uploadAllToggle.textContent).toBe("已开启");
        expect(callbacks.onUploadSettingsChange).toHaveBeenLastCalledWith({uploadAllSameCode: true});

        uploadToggle.click();
        expect(uploadToggle.textContent).toBe("已关闭");
        expect(callbacks.onUploadSettingsChange).toHaveBeenLastCalledWith({enabled: false});
    });

    it("设置页按已保存的 upload 配置渲染开关状态", async () => {
        const {root} = await mountPanel({
            ...DEFAULT_SETTINGS,
            upload: {enabled: true, uploadAllSameCode: true},
        });
        tab(root, "设置").click();
        await flush();

        const uploadToggle = root.querySelector<HTMLButtonElement>(
            'button[aria-label="自动上传字幕到 115 目录"]',
        )!;
        const uploadAllToggle = root.querySelector<HTMLButtonElement>(
            'button[aria-label="上传到同番号所有文件夹"]',
        )!;
        expect(uploadToggle.textContent).toBe("已开启");
        expect(uploadToggle.getAttribute("aria-pressed")).toBe("true");
        expect(uploadAllToggle.textContent).toBe("已开启");
        expect(uploadAllToggle.getAttribute("aria-pressed")).toBe("true");
        expect(root.textContent).toContain("贪婪匹配目录名包含番号的文件夹");
    });

    it("设置页「无缓存自动搜」开关可切换并回调", async () => {
        const {root, callbacks} = await mountPanel();
        tab(root, "设置").click();
        await flush();

        const autoRow = [...root.querySelectorAll<HTMLElement>(".row")]
            .find((row) => row.textContent?.includes("无缓存自动搜"));
        const autoBtn = autoRow?.querySelector<HTMLButtonElement>("button");
        expect(autoBtn?.textContent).toBe("已开启");
        autoBtn?.click();
        expect(callbacks.onAutoSearchChange).toHaveBeenCalledWith(false);
        expect(autoBtn?.textContent).toBe("已关闭");
    });

    function cacheRecord(overrides: Record<string, unknown>): Record<string, unknown> {
        return {
            id: "sub-1",
            videoKey: "id:file-1|dur:100",
            title: "ABC-123.srt",
            format: "srt",
            providerId: "xunlei",
            cueCount: 10,
            rawBlob: new Blob(["x"]),
            cues: [],
            createdAt: 1700000000000,
            lastUsedAt: 1700000000000,
            ...overrides,
        };
    }

    it("缓存页包含 缓存概况 / 缓存字幕 / 维护 / 危险操作，不含同步按钮，清空按钮在危险操作分组内", async () => {
        const {panel, root} = await mountPanel();
        panel.setCachedSubtitles([cacheRecord({}) as never]);
        panel.setAllCachedSubtitles([cacheRecord({}) as never]);
        panel.setCacheSummary({count: 1, bytes: 1024});
        await flush();

        tab(root, "缓存").click();
        await flush();

        expect(sectionTitles(root)).toEqual(["缓存概况", "缓存字幕（1）", "维护", "危险操作"]);
        const texts = buttonTexts(root);
        expect(texts).toEqual(expect.arrayContaining([
            "缓存字幕管理",
            "缓存字幕去重",
            "清理未使用缓存",
            "一键清空全部缓存",
        ]));
        // 缓存 Tab 内不再平铺列表与批量导出，统一放进独立管理窗口。
        expect(texts).not.toContain("导出全部");
        expect(texts).not.toContain("导出所选");
        expect(root.querySelector(".cache-result")).toBeNull();
        expect(texts).not.toContain("刷新同步索引");
        expect(texts).not.toContain("补齐来源信息");
        expect(texts).not.toContain("清理远程索引");
        expect(root.textContent).toContain("可在「字幕」页查看、使用或删除");
        const clearBtn = [...root.querySelectorAll<HTMLButtonElement>("button")]
            .find((el) => el.textContent === "一键清空全部缓存");
        expect(clearBtn?.className).toContain("btn-danger");
        expect(clearBtn?.closest(".section")?.querySelector(".section-title")?.textContent).toBe("危险操作");

        // 缓存 Tab 里的「缓存字幕管理」同样打开独立侧边窗口，不把列表平铺在 Tab 内。
        [...root.querySelectorAll<HTMLButtonElement>(".body button")]
            .find((el) => el.textContent === "缓存字幕管理")!.click();
        await flush();
        expect(root.querySelector(".cache-drawer.open .cache-result")).not.toBeNull();
        expect(root.querySelector(".tab-pane .cache-result")).toBeNull();
    });

    it("字幕页「缓存字幕管理」按钮打开侧边管理窗口，按最近使用展示全部视频缓存与使用中标记", async () => {
        const {panel, root} = await mountPanel();
        panel.setCurrentSubtitle("ABC-123.srt", "sub-1");
        panel.setCachedSubtitles([cacheRecord({}) as never]);
        panel.setAllCachedSubtitles([
            cacheRecord({id: "sub-old", title: "OLD-001.srt", code: "OLD-001", lastUsedAt: 1700000000000}),
            cacheRecord({id: "sub-new", title: "NEW-002.srt", code: "NEW-002", lastUsedAt: 1700100000000, format: "vtt"}),
            cacheRecord({id: "sub-1", title: "ABC-123.srt", code: "ABC-123", lastUsedAt: 1700200000000}),
        ] as never);
        await flush();

        const openButton = root.querySelector<HTMLButtonElement>(
            'button[aria-label="打开缓存字幕管理"]',
        )!;
        expect(openButton.textContent).toBe("缓存字幕管理");
        openButton.click();
        await flush();

        const drawer = root.querySelector<HTMLElement>(".cache-drawer.open");
        expect(drawer).not.toBeNull();
        expect(drawer?.querySelector(".title")?.textContent).toBe("缓存字幕管理");
        expect(drawer?.querySelector<HTMLInputElement>('input[aria-label="搜索缓存字幕"]')).not.toBeNull();
        expect(drawer?.querySelector(".info")?.textContent).toContain("共 3 条缓存");
        const rows = [...drawer!.querySelectorAll<HTMLElement>(".cache-result")];
        expect(rows).toHaveLength(3);
        // 最近使用的排在最前，且当前字幕显示「使用中」
        expect(rows[0]?.querySelector(".result-title")?.textContent).toBe("ABC-123.srt");
        expect(rows[0]?.querySelector(".badge-active")?.textContent).toBe("使用中");
        expect(rows[0]?.querySelector(".result-meta")?.textContent).toContain("ABC-123 · SRT · 10 条 · 1B · 迅雷字幕 · 最近使用");
        expect(rows[1]?.querySelector(".result-title")?.textContent).toBe("NEW-002.srt");
        expect(rows[1]?.querySelector(".badge-active")).toBeNull();
        expect(rows[2]?.querySelector(".result-title")?.textContent).toBe("OLD-001.srt");
        expect(root.textContent).not.toContain("可用字幕");
        // 主面板保持打开；关闭按钮只收起管理窗口。
        expect(root.querySelector(".panel.open")).not.toBeNull();
        drawer?.querySelector<HTMLButtonElement>('button[aria-label="关闭缓存字幕管理"]')?.click();
        expect(root.querySelector(".cache-drawer.open")).toBeNull();
        expect(root.querySelector(".panel.open")).not.toBeNull();
    });

    it("缓存管理窗口每页 20 条，支持上下翻页并显示页码", async () => {
        const {panel, root} = await mountPanel();
        const records = Array.from({length: 45}, (_, index) =>
            cacheRecord({
                id: `sub-${index}`,
                title: `TITLE-${String(index).padStart(2, "0")}.srt`,
                code: `TITLE-${String(index).padStart(2, "0")}`,
                lastUsedAt: 1000 - index,
            }),
        );
        panel.setAllCachedSubtitles(records as never);
        await flush();
        root.querySelector<HTMLButtonElement>('button[aria-label="打开缓存字幕管理"]')!.click();
        await flush();

        const drawer = root.querySelector<HTMLElement>(".cache-drawer")!;
        const rows = () => [...drawer.querySelectorAll<HTMLElement>(".cache-result")];
        const prev = () => drawer.querySelector<HTMLButtonElement>('button[aria-label="上一页缓存字幕"]')!;
        const next = () => drawer.querySelector<HTMLButtonElement>('button[aria-label="下一页缓存字幕"]')!;
        expect(rows()).toHaveLength(20);
        expect(rows()[0]?.querySelector(".result-title")?.textContent).toBe("TITLE-00.srt");
        expect(drawer.querySelector(".cache-page-info")?.textContent).toBe("第 1 / 3 页");
        expect(prev().disabled).toBe(true);
        expect(next().disabled).toBe(false);

        next().click();
        await flush();
        expect(rows()).toHaveLength(20);
        expect(rows()[0]?.querySelector(".result-title")?.textContent).toBe("TITLE-20.srt");
        expect(drawer.querySelector(".cache-page-info")?.textContent).toBe("第 2 / 3 页");
        expect(prev().disabled).toBe(false);

        next().click();
        await flush();
        expect(rows()).toHaveLength(5);
        expect(rows()[0]?.querySelector(".result-title")?.textContent).toBe("TITLE-40.srt");
        expect(drawer.querySelector(".cache-page-info")?.textContent).toBe("第 3 / 3 页");
        expect(next().disabled).toBe(true);

        prev().click();
        await flush();
        expect(drawer.querySelector(".cache-page-info")?.textContent).toBe("第 2 / 3 页");
        expect(rows()).toHaveLength(20);
    });

    it("缓存管理窗口搜索不区分大小写，命中后回到第一页，清空后恢复全部", async () => {
        const {panel, root} = await mountPanel();
        const records = [
            ...Array.from({length: 25}, (_, index) =>
                cacheRecord({
                    id: `other-${index}`,
                    title: `OTHER-${index}.srt`,
                    code: `OTHER-${index}`,
                    lastUsedAt: 2000 - index,
                }),
            ),
            cacheRecord({id: "abc-1", title: "AbC-123.ZH.srt", code: "ABC-123", lastUsedAt: 100}),
            cacheRecord({id: "abc-2", title: "字幕 ABC-456 中文.srt", code: "ABC-456", lastUsedAt: 99}),
        ];
        panel.setAllCachedSubtitles(records as never);
        await flush();
        root.querySelector<HTMLButtonElement>('button[aria-label="打开缓存字幕管理"]')!.click();
        await flush();

        const drawer = root.querySelector<HTMLElement>(".cache-drawer")!;
        const input = drawer.querySelector<HTMLInputElement>('input[aria-label="搜索缓存字幕"]')!;
        // 先翻到第 2 页，确认搜索会重置页码。
        drawer.querySelector<HTMLButtonElement>('button[aria-label="下一页缓存字幕"]')!.click();
        await flush();
        expect(drawer.querySelector(".cache-page-info")?.textContent).toBe("第 2 / 2 页");

        input.value = "abc";
        input.dispatchEvent(new Event("input", {bubbles: true}));
        await flush();
        const rows = [...drawer.querySelectorAll<HTMLElement>(".cache-result")];
        expect(rows.map((row) => row.querySelector(".result-title")?.textContent)).toEqual([
            "AbC-123.ZH.srt",
            "字幕 ABC-456 中文.srt",
        ]);
        expect(drawer.querySelector(".info")?.textContent).toContain("共 27 条缓存 · 匹配 2 条");
        expect(drawer.querySelector(".cache-page-info")?.textContent).toBe("第 1 / 1 页");
        expect(drawer.querySelector<HTMLButtonElement>('button[aria-label="上一页缓存字幕"]')?.disabled).toBe(true);
        expect(drawer.querySelector<HTMLButtonElement>('button[aria-label="下一页缓存字幕"]')?.disabled).toBe(true);

        // 番号 / 来源名也参与搜索，且大小写不敏感；27 条匹配结果分 2 页展示。
        input.value = "迅雷";
        input.dispatchEvent(new Event("input", {bubbles: true}));
        await flush();
        expect(drawer.querySelector(".info")?.textContent).toContain("匹配 27 条");
        expect(drawer.querySelectorAll(".cache-result")).toHaveLength(20);
        expect(drawer.querySelector(".cache-page-info")?.textContent).toBe("第 1 / 2 页");

        input.value = "zzz-not-found";
        input.dispatchEvent(new Event("input", {bubbles: true}));
        await flush();
        expect(drawer.querySelectorAll(".cache-result")).toHaveLength(0);
        expect(drawer.querySelector(".empty")?.textContent).toContain("没有找到匹配「zzz-not-found」的缓存字幕");

        drawer.querySelector<HTMLButtonElement>('button[aria-label="清空缓存搜索"]')!.click();
        await flush();
        expect(input.value).toBe("");
        expect(drawer.querySelectorAll(".cache-result")).toHaveLength(20);
        expect(drawer.querySelector(".cache-page-info")?.textContent).toBe("第 1 / 2 页");
    });

    it("缓存管理窗口单行「导出」「查看」「删除」分别触发对应回调，不误触批量导出", async () => {
        const {panel, root, callbacks} = await mountPanel();
        const record = cacheRecord({id: "sub-keep", title: "KEEP-100.srt", code: "KEEP-100"});
        panel.setAllCachedSubtitles([record as never]);
        panel.setCacheSummary({count: 1, bytes: 1024});
        await flush();

        root.querySelector<HTMLButtonElement>('button[aria-label="打开缓存字幕管理"]')!.click();
        await flush();

        const row = root.querySelector<HTMLElement>(".cache-drawer .cache-result")!;
        const buttons = [...row.querySelectorAll<HTMLButtonElement>("button")];
        const find = (label: string): HTMLButtonElement | undefined =>
            buttons.find((el) => el.textContent === label);
        find("导出")?.click();
        expect(callbacks.onExportSubtitle).toHaveBeenCalledTimes(1);
        expect(callbacks.onExportSubtitle).toHaveBeenCalledWith(record);

        find("查看")?.click();
        await flush();
        expect(root.querySelector(".preview-modal, .preview-overlay, .preview, [role='dialog']")).toBeTruthy();
        document.dispatchEvent(new KeyboardEvent("keydown", {key: "Escape", bubbles: true}));
        await flush();

        find("删除")?.click();
        expect(callbacks.onDeleteSubtitle).toHaveBeenCalledWith("sub-keep");
        expect(callbacks.onExportSubtitles).not.toHaveBeenCalled();
        expect(callbacks.onExportAll).not.toHaveBeenCalled();
    });

    it("缓存管理窗口勾选与全选联动「导出所选（N）」，仅导出勾选的记录", async () => {
        const {panel, root, callbacks} = await mountPanel();
        const a = cacheRecord({id: "sub-a", title: "A.srt", lastUsedAt: 3});
        const b = cacheRecord({id: "sub-b", title: "B.srt", lastUsedAt: 2});
        const c = cacheRecord({id: "sub-c", title: "C.srt", lastUsedAt: 1});
        panel.setAllCachedSubtitles([a, b, c] as never);
        panel.setCacheSummary({count: 3, bytes: 3072});
        await flush();
        root.querySelector<HTMLButtonElement>('button[aria-label="打开缓存字幕管理"]')!.click();
        await flush();

        const drawer = root.querySelector<HTMLElement>(".cache-drawer")!;
        const exportSelected = (): HTMLButtonElement =>
            [...drawer.querySelectorAll<HTMLButtonElement>(".cache-toolbar button")]
                .find((el) => el.textContent?.startsWith("导出所选"))!;
        const selectAll = drawer.querySelector<HTMLInputElement>(".cache-select-all input")!;
        expect(exportSelected().disabled).toBe(true);
        expect(selectAll.checked).toBe(false);

        const rowChecks = [...drawer.querySelectorAll<HTMLInputElement>(".cache-result input[type='checkbox']")];
        expect(rowChecks).toHaveLength(3);
        rowChecks[0]!.click();
        rowChecks[2]!.click();

        expect(exportSelected().disabled).toBe(false);
        expect(exportSelected().textContent).toBe("导出所选（2）");
        expect(drawer.querySelector(".cache-select-all")?.textContent).toContain("已选 2/3");
        expect(selectAll.checked).toBe(false);
        expect(selectAll.indeterminate).toBe(true);
        exportSelected().click();
        expect(callbacks.onExportSubtitles).toHaveBeenCalledTimes(1);
        expect(callbacks.onExportSubtitles).toHaveBeenCalledWith([a, c]);

        // 全选后导出 3 条；再点一次取消全选
        selectAll.click();
        expect(exportSelected().disabled).toBe(false);
        expect(drawer.querySelector<HTMLInputElement>(".cache-select-all input")?.checked).toBe(true);
        expect(drawer.querySelector(".cache-toolbar")?.textContent).toContain("导出所选（3）");
        [...drawer.querySelectorAll<HTMLButtonElement>(".cache-toolbar button")]
            .find((el) => el.textContent?.startsWith("导出所选"))!.click();
        expect(callbacks.onExportSubtitles).toHaveBeenLastCalledWith([a, b, c]);

        drawer.querySelector<HTMLInputElement>(".cache-select-all input")!.click();
        expect(drawer.querySelector(".cache-toolbar")?.textContent).not.toContain("已选");
        expect([...drawer.querySelectorAll<HTMLButtonElement>(".cache-toolbar button")]
            .find((el) => el.textContent?.startsWith("导出所选"))!.disabled).toBe(true);
    });

    it("缓存管理窗口刷新后自动丢弃已删除项的勾选，清空后展示空态", async () => {
        const {panel, root, callbacks} = await mountPanel();
        const a = cacheRecord({id: "sub-a", title: "A.srt", lastUsedAt: 2});
        const b = cacheRecord({id: "sub-b", title: "B.srt", lastUsedAt: 1});
        panel.setAllCachedSubtitles([a, b] as never);
        panel.setCacheSummary({count: 2, bytes: 2048});
        await flush();
        root.querySelector<HTMLButtonElement>('button[aria-label="打开缓存字幕管理"]')!.click();
        await flush();

        const drawer = root.querySelector<HTMLElement>(".cache-drawer")!;
        drawer.querySelector<HTMLInputElement>(".cache-result input[type='checkbox']")!.click();
        expect(drawer.querySelector(".cache-toolbar")?.textContent).toContain("导出所选（1）");

        // 数据库里 sub-a 被删掉后列表刷新：勾选数要回到 0，不能带着幽灵 id 导出。
        panel.setAllCachedSubtitles([b] as never);
        panel.setCacheSummary({count: 1, bytes: 1024});
        await flush();
        const drawerAfter = root.querySelector<HTMLElement>(".cache-drawer")!;
        expect(drawerAfter.querySelector(".cache-toolbar")?.textContent).not.toContain("已选");
        const exportSelected = [...drawerAfter.querySelectorAll<HTMLButtonElement>(".cache-toolbar button")]
            .find((el) => el.textContent?.startsWith("导出所选"))!;
        expect(exportSelected.disabled).toBe(true);

        panel.setAllCachedSubtitles([]);
        panel.setCacheSummary({count: 0, bytes: 0});
        await flush();
        const emptyDrawer = root.querySelector<HTMLElement>(".cache-drawer")!;
        expect(emptyDrawer.textContent).toContain("还没有缓存字幕");
        expect(emptyDrawer.querySelector(".cache-result")).toBeNull();
        expect(emptyDrawer.querySelector(".info")?.textContent).toContain("共 0 条缓存");
        const exportAll = [...emptyDrawer.querySelectorAll<HTMLButtonElement>(".cache-toolbar button")]
            .find((el) => el.textContent === "导出全部")!;
        expect(exportAll.disabled).toBe(true);
        expect(callbacks.onExportSubtitles).not.toHaveBeenCalled();
    });

    it("字幕页「已缓存」列表保留使用/查看/删除，其他播放域名缓存默认折叠为一行", async () => {
        const {panel, root} = await mountPanel();
        panel.setCachedSubtitles([{
            id: "sub-1",
            videoKey: "id:file-1|dur:100",
            title: "本地字幕.srt",
            format: "srt",
            providerId: "local",
            cueCount: 3,
            rawBlob: new Blob(["x"]),
            cues: [],
            createdAt: 1,
            lastUsedAt: 1,
        } as never, {
            id: "sub-2",
            videoKey: "id:file-1|dur:100",
            title: "另一条字幕.srt",
            format: "srt",
            providerId: "xunlei",
            cueCount: 8,
            rawBlob: new Blob(["y"]),
            cues: [],
            createdAt: 2,
            lastUsedAt: 2,
        } as never]);
        panel.setCurrentSubtitle("本地字幕.srt", "sub-1");
        panel.setRemoteSubtitles([{
            id: "remote-1",
            title: "跨域字幕.srt",
            format: "srt",
            providerId: "xunlei",
            cueCount: 5,
            size: 2048,
            origin: "115vod.com",
            sourceResult: {providerId: "xunlei", sourceId: "x-1", title: "跨域字幕.srt", format: "srt"},
        } as never]);
        await flush();

        const texts = buttonTexts(root);
        expect(texts).toContain("已使用");
        expect(texts).toContain("使用");
        expect(texts).toContain("查看");
        expect(texts).toContain("删除");
        // 当前字幕高亮并显示「使用中」标记；非当前字幕仍可点击「使用」。
        const activeRow = root.querySelector<HTMLElement>(".result.active");
        expect(activeRow?.textContent).toContain("本地字幕.srt");
        expect(activeRow?.textContent).toContain("使用中");
        expect(activeRow?.textContent).toContain("已使用");
        expect(root.textContent).toContain("另一条字幕.srt");

        const details = root.querySelector<HTMLDetailsElement>("details.remote-group");
        expect(details).not.toBeNull();
        expect(details?.open).toBe(false);
        expect(details?.querySelector("summary")?.textContent).toBe("其他播放域名缓存（1 条可恢复）");
        expect(details?.textContent).toContain("跨域字幕.srt");
    });

    function previewCss(root: ShadowRoot): string {
        return root.querySelector(".style-preview-wrap style")?.textContent ?? "";
    }

    it("外观页顶部有实时预览：样式与当前设置一致，并按 800px 宽视频等比缩小", async () => {
        const {root} = await mountPanel();
        tab(root, "外观").click();
        await flush();

        const wrap = root.querySelector<HTMLElement>(".style-preview-wrap");
        expect(wrap).not.toBeNull();
        // 预览位于外观页最顶部，sticky 固定，滚动调整下方滑块时仍可见。
        expect(wrap?.previousElementSibling).toBeNull();
        expect(wrap?.querySelector(".section-title")?.textContent).toBe("实时预览");
        const line = wrap?.querySelector<HTMLElement>(".style-preview-line");
        expect(line?.textContent).toContain("这是一行中文字幕预览");

        const css = previewCss(root);
        // 默认 fontSize=32 / outlineWidth=2，预览缩放 0.4 后为 12.8px / 0.8px。
        expect(css).toContain("font-size: 12.8px");
        expect(css).toContain("-webkit-text-stroke: 0.8px #000000");
        expect(css).toContain("left: 50%");
        expect(css).toContain("top: 88%");
        expect(css).toContain("max-width: 90%");
        expect(css).toContain("text-shadow:");
        // 预览舞台不拦截指针事件，不干扰面板操作。
        expect(css).toContain("pointer-events: none");
    });

    it("拖动外观滑块时预览立即更新并回调样式变更；设置落盘后不回退", async () => {
        const {panel, root, callbacks} = await mountPanel();
        tab(root, "外观").click();
        await flush();

        const sizeSlider = root.querySelector<HTMLInputElement>('input[aria-label="字号"]');
        expect(sizeSlider).not.toBeNull();
        sizeSlider!.value = "40";
        sizeSlider!.dispatchEvent(new Event("input", {bubbles: true}));

        expect(callbacks.onStyleChange).toHaveBeenCalledWith({fontSize: 40});
        // 40 * 0.4 = 16px，不等异步存储完成就已生效。
        expect(previewCss(root)).toContain("font-size: 16px");

        // 应用层落盘后调用 setSettings(settings, false)：预览保持新字号，且不重建面板 DOM。
        const saved: GlobalSettings = {
            ...DEFAULT_SETTINGS,
            style: {...DEFAULT_SETTINGS.style, fontSize: 40},
        };
        panel.setSettings(saved, false);
        expect(previewCss(root)).toContain("font-size: 16px");
        expect(root.querySelector('input[aria-label="字号"]')).toBe(sizeSlider);
    });

    it("取色器拖动时只做本地即时预览，松手才回调持久化", async () => {
        const {root, callbacks} = await mountPanel();
        tab(root, "外观").click();
        await flush();

        const colorInput = root.querySelector<HTMLInputElement>('input[type="color"][aria-label="字体颜色"]');
        expect(colorInput).not.toBeNull();
        colorInput!.value = "#ff0000";
        colorInput!.dispatchEvent(new Event("input", {bubbles: true}));

        expect(previewCss(root)).toContain("color: #ff0000");
        expect(callbacks.onStyleChange).not.toHaveBeenCalled();

        colorInput!.dispatchEvent(new Event("change", {bubbles: true}));
        expect(callbacks.onStyleChange).toHaveBeenCalledWith({color: "#ff0000"});
    });

    it("文字阴影开关与字体切换会立即反映到预览", async () => {
        const {root, callbacks} = await mountPanel();
        tab(root, "外观").click();
        await flush();

        // 默认开启阴影：先关掉，预览里的 text-shadow 应变为 none。
        const shadowToggle = [...root.querySelectorAll<HTMLButtonElement>("button")]
            .find((el) => el.closest(".row")?.textContent?.includes("文字阴影"));
        expect(shadowToggle?.textContent).toBe("已开启");
        shadowToggle?.click();
        expect(previewCss(root)).toContain("text-shadow: none");
        expect(callbacks.onStyleChange).toHaveBeenCalledWith({shadow: false});

        const fontSelect = root.querySelector<HTMLSelectElement>('select[aria-label="字幕字体"]');
        expect(fontSelect).not.toBeNull();
        const nextFont = fontSelect!.options[1]?.value;
        expect(nextFont).toBeTruthy();
        if (nextFont && nextFont !== fontSelect!.value) {
            fontSelect!.value = nextFont;
            fontSelect!.dispatchEvent(new Event("change", {bubbles: true}));
            expect(callbacks.onStyleChange).toHaveBeenCalledWith({fontFamily: nextFont});
            expect(previewCss(root)).toContain(`font-family: ${nextFont}`);
        }
    });
});
