import type {SubtitleStyleSettings} from "../settings/settings-service";
import {normalizeFontFamily} from "../settings/font-presets";

export interface SubtitleCssOptions {
  /**
   * 像素缩放系数：1 表示按播放器真实像素渲染；外观页的实时预览用较小值等比缩小，
   * 让 40px 之类在真实视频里合适的字号仍能在 300px 宽的预览框里看清。
   */
  scale?: number;
  /** 定位模式：字幕舞台可接收指针事件并显示移动光标。 */
  positioning?: boolean;
  stageClass?: string;
  lineClass?: string;
}

/**
 * 生成字幕舞台与字幕行的 CSS。渲染器（OverlayRenderer）与面板的「外观 › 实时预览」
 * 共用这一份生成逻辑，保证预览里看到的样式和播放器里实际显示的一致。
 */
export function buildSubtitleCss(
    style: SubtitleStyleSettings,
    options: SubtitleCssOptions = {},
): string {
  const scale = options.scale ?? 1;
  const positioning = options.positioning === true;
  const stage = options.stageClass ?? "subtitle-stage";
  const line = options.lineClass ?? "subtitle-line";
  // 预览缩小时，描边、阴影、内边距、圆角也要按同一比例缩小，否则细描边会显得过粗。
  const px = (value: number): string => `${Math.round(value * scale * 100) / 100}px`;

  return `
      .${stage} {
        position: absolute;
        left: ${style.xPercent}%;
        top: ${style.yPercent}%;
        transform: translate(-50%, -50%);
        max-width: ${style.maxWidthPercent}%;
        width: max-content;
        text-align: center;
        pointer-events: ${positioning ? "auto" : "none"};
        cursor: ${positioning ? "move" : "default"};
        touch-action: none;
        user-select: none;
        -webkit-user-select: none;
      }
      .${line} {
        /* 字幕用中文字幕字体栈，避免中文回退到西文字体后字形发虚、字重不统一。 */
        font-family: ${normalizeFontFamily(style.fontFamily)};
        font-size: ${px(style.fontSize)};
        font-weight: ${style.fontWeight};
        color: ${style.color};
        line-height: ${style.lineHeight};
        letter-spacing: 0.02em;
        white-space: pre-wrap;
        text-shadow: ${style.shadow ? `0 ${px(2)} ${px(4)} rgba(0,0,0,0.85), 0 0 ${px(8)} rgba(0,0,0,0.55)` : "none"};
        -webkit-text-stroke: ${px(style.outlineWidth)} ${style.outlineColor};
        paint-order: stroke fill;
        background-color: ${style.backgroundOpacity > 0 ? hexToRgba(style.backgroundColor, style.backgroundOpacity / 100) : "transparent"};
        padding: ${style.backgroundOpacity > 0 ? `${px(4)} ${px(8)}` : "0"};
        border-radius: ${px(4)};
      }
      .${line} .seg-bold { font-weight: 700; }
      .${line} .seg-italic { font-style: italic; }
      .${line} .seg-underline { text-decoration: underline; }
  `;
}

export function hexToRgba(hex: string, alpha: number): string {
  const h = hex.replace("#", "");
  const r = parseInt(h.substring(0, 2), 16);
  const g = parseInt(h.substring(2, 4), 16);
  const b = parseInt(h.substring(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}