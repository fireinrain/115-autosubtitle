# 115 AutoSubtitle

115 网页播放器字幕助手 — 自动搜索、下载并叠加字幕到 115 网盘在线播放器上。

[![点击安装](https://img.shields.io/badge/Tampermonkey-%E7%82%B9%E5%87%BB%E5%AE%89%E8%A3%85-brightgreen?logo=tampermonkey)](https://github.com/fireinrain/115-autosubtitle/releases/latest/download/115-subtitle-assistant.user.js)

---

## 功能介绍

- **自动识别视频番号**：从 115 播放页文件名中提取番号（如 `DVAJ-758`、`FC2-PPV-1234567`）
- **手动番号修正**：手动输入与自动识别不同时保存到当前视频，下次打开优先使用，面板标注“手动”
- **双播放页支持**：兼容旧版 `115vod.com` 与新版 `115.com/players/video/*` 播放器，控制栏「字幕」按钮后新增 CC 入口
- **全屏字幕支持**：新版播放页「网页全屏」与「桌面全屏」下字幕均可正常显示，退出全屏自动恢复
- **三字幕源搜索**：并行搜索迅雷字幕（JSON API）+ SubtitleCat（HTML 解析）+ AVSub / AVSubtitles（HTML 解析 + ZIP 解包），独立容错；结果区按 `全部 / 迅雷 / SubtitleCat / AVSub` 分来源 Tab 展示并带各自数量，默认「全部」，点击 Tab 只看该来源；可在面板「设置 → 字幕来源」里单独开启/关闭某个来源（默认只开启迅雷字幕和 SubtitleCat，AVSub 默认关闭、需要时手动开启），关闭的来源不参与并发请求、也不显示来源 Tab；结果列表会用当前番号对字幕标题做贪婪过滤（不区分大小写，`IPX-743` 可命中 `ipx743`、`IPX 743`、`IPX_743` 等写法，但不会误命中 `IPX-7430`），标题总数、来源 Tab 数量与列表展示的都是过滤后的结果
- **搜索结果排序**：番号匹配、语言偏好、时长匹配权重自动排序；悬停标题可查看匹配原因
- **字幕选中即加载**：选中字幕后自动下载、解析、缓存并在视频上叠加显示
- **查看字幕内容**：支持在弹窗中预览字幕全文，关闭即退出
- **下载字幕文件**：一键下载字幕文件到本地（ASS/SSA 会先转换为 VTT）
- **本地字幕导入**：拖拽或选择本地 SRT/VTT/ASS/SSA 文件直接加载（ASS/SSA 自动转换为 VTT）
- **时间轴偏移**：字幕整体提前或延迟，±500ms 微调 + 滑块
- **字幕样式**：字号、颜色、描边、位置、背景透明度自由调整；「外观」页顶部提供实时预览，调整样式时即时查看效果；支持拖动字幕直接定位
- **本地缓存**：已选字幕存入 IndexedDB，下次打开同一视频自动恢复；没有缓存时才自动搜索，并缓存 15 分钟内的搜索结果
- **同番号缓存复用**：同番号但不同视频文件不会自动共享字幕；当其他视频文件缓存过同一番号的字幕、而当前视频还没选字幕时，「字幕」页会显示「同番号缓存可复用」区，点「复用」为当前视频复制一份并选中（原视频缓存保留），也可先「查看」
- **缓存管理**：在「字幕」页点击 **缓存字幕管理**，会在主面板旁弹出独立的侧边管理窗口，列出全部本地缓存字幕（按最近使用排序，使用中高亮）；支持不区分大小写的搜索（标题 / 番号 / 来源等）、每页 20 条上下翻页，每条可查看、导出原始字幕文件或单独删除，勾选后可批量导出 ZIP（「导出所选」/「导出全部」），也可一键清空；另支持按番号去重、按天/容量清理、清理远程同步索引、为旧缓存补齐来源信息
- **在线结果高亮**：在「字幕」页点击在线字幕的「使用」后，对应结果行背景高亮并显示「使用中」，按钮变为「已使用」
- **自动上传字幕到 115 目录**：在面板「设置 → 115 自动上传」中开启「自动上传字幕」后，于「字幕」Tab 对在线字幕点击「使用」/「复用」时，会把当前字幕文件自动上传到当前视频所在目录（已登录 115.com 时生效）；同时开启「上传同番号目录」后，还会按番号搜索 115 目录、贪婪匹配目录名含该番号的文件夹并分别上传（当前目录始终包含）。目标目录已有同名文件时跳过，不覆盖也不生成副本
- **来源诊断**：设置页可检测各字幕来源（迅雷字幕 / SubtitleCat / AVSub）是否可访问；请求带并发/频率限制、一次退避重试与失败来源 60s
  冷却（手动搜索可强制重试）
- **缓存清理**：支持按天清理未使用缓存，超过容量上限时按最近使用时间自动清理
- **字幕快捷键**：Alt+, / Alt+. 调整偏移，Alt+0 重置，Alt+C 开关字幕；输入框内不生效
- **跨播放域名缓存索引**：通过 GM 存储同步缓存元数据；在另一个 115 播放域名打开同一视频时，可自动重新下载并恢复有来源信息的字幕；支持事件推送、手动刷新和清理远程索引

---

## 效果展示

<table>
  <tr>
    <td width="50%" align="center"><img src="./docs/Xnip2026-12-30_01-20-18.jpg" width="320" alt="字幕面板与缓存列表"><br><sub>字幕面板：番号识别、搜索入口与当前视频已缓存字幕</sub></td>
    <td width="50%" align="center"><img src="./docs/Xnip2026-12-30_01-20-41.jpg" width="320" alt="外观设置与实时预览"><br><sub>外观：实时预览，字号 / 字体 / 描边 / 颜色调整</sub></td>
  </tr>
  <tr>
    <td align="center"><img src="./docs/Xnip2026-12-30_01-20-53.jpg" width="320" alt="缓存概况与维护"><br><sub>缓存：缓存概况、管理与清理入口</sub></td>
    <td align="center"><img src="./docs/Xnip2026-12-30_01-21-10.jpg" width="320" alt="字幕来源与 AVSub 设置"><br><sub>设置：字幕源开关、检测与 AVSub 账号</sub></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><img src="./docs/Xnip2026-12-30_01-21-32.jpg" width="720" alt="缓存字幕管理侧边窗口"><br><sub>缓存字幕管理：独立侧边窗口，支持搜索、分页、勾选导出与单条管理</sub></td>
  </tr>
</table>

## 快速安装

1. 安装 [Tampermonkey](https://www.tampermonkey.net/) 浏览器扩展
2. 点击下方按钮安装脚本：

[![点击安装](https://img.shields.io/badge/Tampermonkey-%E7%82%B9%E5%87%BB%E5%AE%89%E8%A3%85-brightgreen?logo=tampermonkey)](https://github.com/fireinrain/115-autosubtitle/releases/latest/download/115-subtitle-assistant.user.js)

3. Tampermonkey 会自动弹出安装确认页，点击"安装"即可

---

## 如何使用

1. 打开 115 在线播放页面，支持两种地址：
    - 旧版：`https://115vod.com/?pickcode=...`
    - 新版：`https://115.com/players/video/<pickcode>?name=...`
2. 等待视频加载，脚本会自动识别文件名中的番号并搜索字幕
3. 播放器控制栏「字幕」按钮后会新增 **CC** 按钮，点击打开字幕助手面板
4. 搜索结果以列表展示，每条包含：标题、格式、语言、匹配分数
5. 点击操作按钮：

   | 按钮 | 功能 |
      |------|------|
   | **使用** | 下载字幕 → 解析 → 缓存 → 加载到播放器上叠加显示 |
   | **查看** | 下载字幕 → 弹出预览窗口显示前 30 条字幕内容 |
   | **下载** | 下载字幕文件 → 触发浏览器下载保存 |

6. 右侧面板可调整字幕样式（大小、颜色、描边、位置、背景透明度）
7. 时间偏移滑块可微调字幕与视频的同步

---

## 字幕来源

| 来源              | 方式             | 支持格式                                   |
|-----------------|----------------|----------------------------------------|
| **迅雷字幕**        | JSON API，番号搜索  | SRT / ASS / SSA（ASS/SSA 自动转 VTT）       |
| **SubtitleCat** | HTML 页面解析，中文优先 | SRT（zh-CN > zh-TW）                     |
| **AVSub**（AVSubtitles） | HTML 页面解析（`avsubtitles.com`），按番号精确匹配影片页，下载 ZIP 后解包；可在「设置 → AVSub 账号（可选）」填写账号密码自动登录，留空按访客请求 | SRT / VTT / ASS / SSA（兼容性取决于包内文件） |
| **本地导入**        | 拖拽 / 点击选择      | SRT / VTT / ASS / SSA（ASS/SSA 自动转 VTT） |

所有在线请求通过域名白名单校验，防止恶意跳转。

**AVSub 账号（可选）**：在面板「设置 → AVSub 账号（可选）」填写邮箱/用户名和密码后，脚本会在搜索/下载前用 `login_do.php` 自动登录（借助 Tampermonkey 共享 Cookie 保持会话）；账号密码只保存在本机浏览器存储中，不会写入日志。两项都留空则按访客请求（未登录访客每天仅能下载 5 条字幕，超限时站点返回 HTML 限流提示，脚本会把站点原话作为下载失败原因展示；下载遇到 403/会话失效时会自动重登并重试一次）。

> ASS/SSA 默认按「纯文本 + 时间轴」处理：下载、导入或恢复时先提取 `Dialogue` 事件并转换为 VTT，
> 后续播放、缓存和导出都使用 VTT。样式表、定位、动画、卡拉 OK、绘图和完整排版不会保留。
> 由于只保留基础文字，转换后的缓存格式统一显示为 **VTT**。

---

## 自动上传字幕到 115 目录

脚本复用当前浏览器在 `115.com` 的登录态调用 115 网页版上传接口，不需要单独填写 115 账号。相关设置位于面板「设置 → 115 自动上传」：

| 开关 | 说明 |
|------|------|
| **自动上传字幕**（默认关闭） | 开启后，在「字幕」Tab 对在线字幕点击「使用」、复用同番号缓存或选择本视频已缓存字幕时，自动把该字幕文件上传到当前视频所在目录 |
| **上传同番号目录**（默认关闭） | 需先开启上一个开关。再按当前番号搜索 115 目录，对目录名包含该番号的文件夹逐个上传（当前视频所在目录始终会传，匹配到的目录按 `cid` 去重）；未识别番号时只上传当前目录 |

说明与限制：

- 支持新版 `115.com/players/*`（使用 URL 数字 `fid`）和旧版 `115vod.com/?pickcode=...` 播放页（自动用 `pick_code` 反查当前文件所在目录）；仍复用当前浏览器在 `115.com` 的登录态，旧版页面需已登录 115.com。
- 目标目录已有同名文件时跳过（不覆盖、也不生成副本）；单个目录失败不影响其他目录。
- 字幕文件超过 20 MB 时拒绝上传。
- 上传失败只在面板提示，不影响字幕正常加载与显示；手动导入本地字幕不会触发自动上传。
- 接口实测记录见 [`docs/115-upload-api-inspection.md`](docs/115-upload-api-inspection.md)。

---

## 已知限制

- ASS/SSA 会自动转换为仅含时间轴和纯文本的 VTT；样式表、定位、动画、卡拉 OK、绘图和完整排版不会保留，也不支持完整 ASS 渲染。
- 新版播放页的「网页全屏」与「桌面全屏」已验证可显示字幕（2026-12-30）；旧播放页的「网页全屏」已验证，「桌面全屏」仍待实测。若 `document.fullscreenElement` 是 `<video>`，overlay 不会显示，会弹出明确提示；暂未实现原生
  TextTrack 回退。
- 跨播放域名同步只同步元数据，不复制字幕正文：
    - 本地导入的字幕、旧版本缓存以及没有来源下载信息的记录不能自动恢复；
  - 支持 `GM_addValueChangeListener` 实时推送；不可用时仍保留面板打开时的 15s 轮询；
  - 旧缓存可通过设置页「补齐来源信息」补上下载地址，只匹配 providerId + sourceId 完全一致的在线结果；
    - 下载地址可能过期，失败时会回退到自动搜索。
- 自动搜索会缓存 15 分钟内的结果（按番号 + 时长桶/文件名）；手动搜索始终重新请求。

完整清单、优先级和验收建议见 [`docs/optimization-backlog.md`](docs/optimization-backlog.md)。

---

## 开发

```bash
# 安装依赖
npm install

# 开发模式（启动 Vite dev server，Tampermonkey 加载 localhost 版本）
npm run dev

# 构建
npm run build

# 运行测试
npm test

# 类型检查
npm run typecheck

# Lint
npm run lint
```

开发时，先在 Tampermonkey 中安装 `dist/115-subtitle-assistant.user.js`，然后执行 `npm run dev`，将脚本的 `@require` 指向
`http://127.0.0.1:5173/src/index.ts` 即可实现热更新调试。

### 项目结构

```
src/
├── app/bootstrap.ts               启动入口，连接各模块
├── player/
│   ├── m115-video-adapter.ts      旧/新 115 播放器适配
│   ├── player-controller.ts       字幕加载与渲染循环
│   └── overlay-renderer.ts        Shadow DOM 字幕叠加层
├── identity/
│   └── video-identity.ts          文件名归一化与番号提取
├── providers/
│   ├── xunlei-provider.ts         迅雷字幕源
│   ├── subtitlecat-provider.ts    SubtitleCat 字幕源
│   ├── avsub-provider.ts          AVSub（avsubtitles.com）字幕源
│   └── local-provider.ts          本地字幕导入
├── search/
│   ├── search-engine.ts           并行搜索引擎
│   ├── search-cache.ts            自动搜索 15 分钟 TTL 缓存
│   ├── code-title-filter.ts       番号标题/目录名贪婪匹配
│   ├── result-matcher.ts          结果评分排序
│   └── provider-manager.ts        Provider 注册与状态
├── upload/
│   └── m115-drive-upload.ts       115 目录查询/搜索与字幕自动上传
├── subtitle/
│   ├── parsers.ts                 SRT/VTT 解析与格式分派
│   ├── ass-parser.ts              ASS/SSA 时间轴与文本提取
│   ├── ass-to-vtt.ts              ASS/SSA → VTT 转换
│   ├── timeline-engine.ts         时间轴引擎
│   ├── encoding-detector.ts       编码检测
│   └── preview.ts                 字幕预览/解码
├── storage/
│   ├── database.ts                IndexedDB 封装
│   ├── subtitle-repository.ts     字幕缓存 CRUD / 去重 / 元数据投影
│   ├── subtitle-zip.ts            缓存 ZIP 导出
│   └── metadata-sync.ts           跨播放域名 GM 元数据同步与事件推送
├── ui/
│   └── panel.ts                   控制面板 UI
├── settings/
│   ├── settings-service.ts        设置持久化与迁移
│   └── font-presets.ts            字幕字体预设
└── index.ts                       入口
```

测试在 `tests/`，构建与发布流程见 `.github/workflows/build-and-commit.yml`。

---

## 技术栈

- TypeScript + Vite
- vite-plugin-monkey（油猴脚本打包）
- Vitest + jsdom（单元测试）
- IndexedDB（本地缓存）
- Shadow DOM（字幕渲染隔离）

---

## 感谢

如果本脚本对您有帮助，欢迎在 GitHub 上给项目点赞/Star 或提交 Pull Request 。

## License

MIT