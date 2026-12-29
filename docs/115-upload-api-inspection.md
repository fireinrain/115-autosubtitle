# 115 目录字幕上传 API 实测记录

> 检查日期：2026-12-29（2026-12-30 补充 pickcode 反查实测）
> 浏览器：Chrome（桌面端，已登录 115 账号，通过本机 DevTools 调试端口连接真实页面）
> 目标页面：`https://115.com/players/video/<pickcode>?name=<文件名>&fid=<fid>`（已隐去具体 pickcode / 文件名）
> 对应实现：`src/upload/m115-drive-upload.ts`
> 说明：本文只记录接口形态与验证结论，不包含 Cookie、userkey、OSS 签名、policy 等敏感值。

## 1. 结论摘要

- 115 网页端上传字幕不需要私有接口，走的是 115 网页版公开使用的 `webapi.115.com` + `proapi.115.com` + `uplb.115.com` + 阿里云 OSS 表单上传流程。
- 当前视频所在目录通过 `files/get_info?file_id=<fid>` 得到父目录 `cid`，其中 `fid` 取自播放页 URL 的数字参数。
- 旧版 `115vod.com/?pickcode=...` 播放页没有数字 `fid`，但可通过 `files/get_info?pick_code=<pickcode>` 反查，响应同时返回 `fid` 与父目录 `cid`（2026-12-30 实测）。
- 同番号目录通过 `webapi.115.com/files/search` 搜索，但 115 的搜索是宽松匹配（搜 `BBAN-617` 会返回 `BBAN-618`、`BBAN-611` 等），必须在本地用番号正则做边界过滤。
- 上传分三步：`sampleinitupload.php` 取 OSS 表单参数 → 直接 POST 到 `init.host`（阿里云 OSS）→ 由 OSS 回调 115 落库。
- **关键坑**：OSS 请求地址必须与 `init.host` 完全一致（如 `https://fhnfile.oss-cn-shenzhen.aliyuncs.com`），不能在末尾追加 `/`。追加 `/` 时 OSS 返回 HTTP 200 但正文为 115 回调的 `{"state":false,"message":"参数错误。"}`。
- 同名文件重复上传不会覆盖，会生成同名副本；因此上传前先列目录检查同名文件并跳过。

## 2. 接口明细

### 2.1 当前视频所在目录

```
GET https://webapi.115.com/files/get_info?file_id=<fid>
```

- `file_id` 必须是数字文件 ID（播放页 URL 的 `fid` 参数）；把 pickcode 传给 `file_id` 会返回 `state:false` / `参数错误。`。
- 参数名必须是 `pick_code`；2026-12-30 在已登录的 `115.com` 播放页实测：
  `GET https://webapi.115.com/files/get_info?pick_code=<pickcode>` 返回 `state:true`，`data[0]` 同时包含 `fid`、`cid`、`n`、`pc` 等字段，可据此定位旧版播放页当前视频的父目录。
- 响应 `data[0].cid` 为文件父目录 ID。
- 目录名通过再次请求 `get_info?file_id=<cid>` 取 `data[0].n`；该请求失败不影响上传，仅影响提示名称。
- `cid="0"` 表示根目录。

### 2.2 目录列表（用于同名文件检查）

```
GET https://webapi.115.com/files?aid=1&cid=<cid>&offset=0&limit=100&show_dir=1&format=json
```

- 响应 `{state, count, data: [{n, cid, fid?}]}`。
- 目录项只有 `cid`、没有 `fid`；文件项同时有 `fid`（文件 ID）与 `cid`（父目录 ID）。
- `limit=100` 有效，按 `count` 翻页。

### 2.3 目录搜索（同番号文件夹）

```
GET https://webapi.115.com/files/search?aid=1&cid=0&format=json&offset=0&limit=100&mode=0&show_dir=1&search_value=<番号>&type=0
```

- `type=1` 实测返回 0 条，必须用 `type=0`。
- 结果中目录项只有 `cid`，文件项有 `fid`；实现里只取无 `fid` 的目录项。
- 搜索是宽松的：必须本地用 `matchesCodeInTitle` 做番号边界匹配（大小写不敏感，不误配 `IPX-7430`）。

### 2.4 上传账号信息

```
GET https://proapi.115.com/app/uploadinfo?t=<毫秒时间戳>
```

- 依赖 115.com 登录 Cookie；响应包含 `uploadinfo`、`user_id`、`userkey` 等。
- 本实现只使用 `user_id` 作为 `userid` 参数，不使用 `userkey`，也不记录该响应。

### 2.5 上传初始化

```
POST https://uplb.115.com/3.0/sampleinitupload.php
Content-Type: application/x-www-form-urlencoded

userid=<user_id>&filename=<文件名>&filesize=<字节数>&target=U_1_<cid>
```

- 根目录 `cid="0"` 时为 `U_1_0`。
- 响应没有 `state` 字段，直接返回 `{object, accessid, host, policy, signature, expire, callback}`。
- 实测 `host` 为 `https://fhnfile.oss-cn-shenzhen.aliyuncs.com`。

### 2.6 OSS 直传

```
POST <init.host>   // 不带末尾斜杠、不带路径
Content-Type: multipart/form-data; boundary=<boundary>
```

字段顺序：`key`（= `init.object`）、`policy`、`OSSAccessKeyId`（= `init.accessid`）、`success_action_status=200`、`callback`、`signature`、`file`（文件放最后）。

- 成功响应：`{"state":true,"code":0,"message":"","data":{"file_id":...,"file_name":...,"cid":...}}`。
- 实测手工构造的 multipart 字节流与浏览器 `FormData` 序列化结果逐字节一致（同一 boundary 下比较长度与每个字节），且用手工体真实上传成功并返回 `state:true`，随后已删除探针文件。
- 失败响应示例：请求 URL 带 `/` 时返回 `{"state":false,"message":"参数错误。"}`。

### 2.7 删除（仅用于清理探针文件）

```
POST https://webapi.115.com/rb/delete
Content-Type: application/x-www-form-urlencoded

pid=<cid>&fid=<file_id>&ignore_warn=1
```

响应 `{"state":true}`。实现中不使用该接口。

## 3. 参考前端代码

- `https://cdnassets.115.com/ajax/ossUpload.js`
- `https://cdnres.115.com/site/static/js/wl_disk2014/min/h5-upload2014-min.js?_vh=c84452d_92`

`BeforeUpload` 中调用 `sampleinitupload.php`，参数包括 `userid / filename / filesize / target=U_<aid>_<cid>`，成功后走 OSS multipart 上传。

## 4. 验证范围与未验证项

- 已验证：在真实 115 播放页内用页面 `fetch(..., {credentials:"include"})` 完成目录查询、目录搜索、初始化、OSS 手工 multipart 上传、列表确认与探针删除。
- 未验证：通过 Tampermonkey `GM_xmlhttpRequest` 的完整链路（主世界注入页面没有 GM API）；发布前需保持 `vite.config.ts` 的 `@connect` 白名单包含 `webapi.115.com`、`proapi.115.com`、`uplb.115.com`、`fhnfile.oss-cn-shenzhen.aliyuncs.com`，并在真实 Tampermonkey 中手工验收一次。
- 若 115 后续将上传切换至其他 OSS 区域域名，需要同步更新 `@connect` 与 `resolveOssEndpoint` 的域名校验。

## 5. 探针清理记录

测试期间创建的 `__autosubtitle_probe__.srt`、`__autosubtitle_probe_dup__.srt`、`__autosubtitle_mp_probe__.srt` 探针文件均已通过 `rb/delete` 删除，并重新拉取目录确认无残留。