import {describe, expect, it} from "vitest";
import {OverlayRenderer} from "../../src/renderer/overlay-renderer";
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
});
