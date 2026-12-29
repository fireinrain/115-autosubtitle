import {describe, expect, it} from "vitest";
import {OverlayRenderer} from "../../src/renderer/overlay-renderer";
import {buildSubtitleCss} from "../../src/renderer/subtitle-css";
import {DEFAULT_SETTINGS} from "../../src/settings/settings-service";
import type {SubtitleCue} from "../../src/subtitle/subtitle-model";

function cue(id: number, text: string): SubtitleCue {
    return {id, startMs: 0, endMs: 10_000, text, sourceOrder: id};
}

describe("OverlayRenderer", () => {
    it("切换 id 相同但内容不同的 Cue 时会重新渲染", () => {
        const host = document.createElement("div");
        document.body.appendChild(host);
        const renderer = new OverlayRenderer();
        renderer.mount(host);

        renderer.setCues([cue(0, "old subtitle")]);
        const shadow = host.firstElementChild?.shadowRoot;
        const stage = shadow?.querySelector(".subtitle-stage");
        expect(stage?.textContent).toContain("old subtitle");

        // 两个不同字幕文件都可能从 id=0 开始；必须按对象身份判断变化。
        renderer.setCues([cue(0, "new subtitle")]);
        expect(stage?.textContent).toContain("new subtitle");
        expect(stage?.textContent).not.toContain("old subtitle");

        renderer.dispose();
        host.remove();
    });

    it("样式与定位模式生成的 CSS 与共享字幕样式工具一致", () => {
        const host = document.createElement("div");
        document.body.appendChild(host);
        const renderer = new OverlayRenderer();
        renderer.mount(host);

        const style = {
            ...DEFAULT_SETTINGS.style,
            fontSize: 40,
            outlineWidth: 3,
            outlineColor: "#112233",
            backgroundOpacity: 50,
            xPercent: 30,
            yPercent: 70,
        };
        renderer.setStyle(style);
        const styleEl = host.firstElementChild?.shadowRoot?.querySelector("style");
        expect(styleEl?.textContent).toBe(buildSubtitleCss(style));

        renderer.setPositioningMode(true);
        const positioningCss = styleEl?.textContent ?? "";
        expect(positioningCss).toContain("pointer-events: auto");
        expect(positioningCss).toContain("-webkit-text-stroke: 3px #112233");
        expect(positioningCss).toContain("rgba(0, 0, 0, 0.5)");
        expect(positioningCss).toContain("left: 30%");

        renderer.dispose();
        host.remove();
    });
});
