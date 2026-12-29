import {afterEach, describe, expect, it} from "vitest";
import {PlayerController} from "../../src/player/player-controller";
import type {PlayerAdapter, PlayerContext} from "../../src/player/player-adapter";

function setFullscreen(el: Element | null): void {
    Object.defineProperty(document, "fullscreenElement", {
        configurable: true,
        get: () => el,
    });
}

function makeContext(video: HTMLVideoElement, overlayHost: HTMLElement): PlayerContext {
    return {
        video,
        playerRoot: overlayHost,
        overlayHost,
        metadata: {
            platform: "115",
            fileId: "pickcode-1",
            fileName: "BBAN-617.mp4",
            sourcePageUrl: "https://115.com/players/video/pickcode-1",
        },
    };
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe("PlayerController overlay 全屏宿主", () => {
    let controller: PlayerController | null = null;

    afterEach(() => {
        controller?.dispose();
        controller = null;
        document.body.innerHTML = "";
        Reflect.deleteProperty(document, "fullscreenElement");
    });

    it("同一个 video 的 overlayHost 变化时会把 overlay 迁移到新宿主", async () => {
        const host1 = document.createElement("div");
        const host2 = document.createElement("div");
        const video = document.createElement("video");
        host1.appendChild(video);
        document.body.append(host1, host2);

        const state: {emit: ((context: PlayerContext | null) => void) | null} = {emit: null};
        const adapter: PlayerAdapter = {
            id: "test",
            detect: () => makeContext(video, host1),
            observe: (onChange) => {
                state.emit = onChange;
                return () => undefined;
            },
        };

        controller = new PlayerController(adapter);
        controller.start();
        await tick();
        expect(document.querySelector(".userscript-subtitle-root")?.parentElement).toBe(host1);

        // 模拟 115 全屏/重排时同一个 video 被移动到新的播放器容器。
        host2.appendChild(video);
        state.emit?.(makeContext(video, host2));

        expect(document.querySelector(".userscript-subtitle-root")?.parentElement).toBe(host2);
        expect(host1.querySelector(".userscript-subtitle-root")).toBeNull();
    });

    it("全屏元素不包含 overlayHost 但包含 video 时临时移入全屏元素，退出后恢复", async () => {
        const layoutWrapper = document.createElement("div");
        const playerRoot = document.createElement("div");
        const video = document.createElement("video");
        playerRoot.appendChild(video);
        layoutWrapper.appendChild(playerRoot);
        document.body.appendChild(layoutWrapper);

        const adapter: PlayerAdapter = {
            id: "test",
            detect: () => makeContext(video, layoutWrapper),
            observe: () => () => undefined,
        };

        controller = new PlayerController(adapter);
        controller.start();
        await tick();
        expect(document.querySelector(".userscript-subtitle-root")?.parentElement).toBe(layoutWrapper);

        setFullscreen(playerRoot);
        document.dispatchEvent(new Event("fullscreenchange"));
        expect(document.querySelector(".userscript-subtitle-root")?.parentElement).toBe(playerRoot);

        setFullscreen(null);
        document.dispatchEvent(new Event("fullscreenchange"));
        expect(document.querySelector(".userscript-subtitle-root")?.parentElement).toBe(layoutWrapper);
    });
});