# 发布备忘（GitHub + NPM）

> 2026-08-15 首次发布：`dsh-dingo@0.1.0`；2026-08-16 升 1.0.0（功能完整版）；
> 2026-08 进入 2.0（会话 1:1 常驻卡片 + 自动命名）；2026-11-15 发布 **2.5.0**
> （适配 DSH 0.2.2：自动命名恢复、草稿全量、面板交互、手机浮层拖拽/全屏、`/dingo.sessions`）；
> 2026-11-30 发布 **2.6.0**（跟随宿主主题：结构色走 `--dsw-alias-*`，私有语义色两档字面色，
> 新增 `appearance` 配置）；2026-12-04 发布 **2.7.0**（待处理书签：紧跟草稿、压过等待；
> 2.6.1 的归档会话过滤也随本次一起上线——2.6.1 未单独 publish）；
> 2026-12-04 发布 **2.8.0**（待处理标记搬到宿主：`~/.dsh/dsh-dingo/pending.json` +
> `/dingo pending` RPC，Chrome / DSH-Lite / 手机浮层共享；localStorage 降级为首屏缓存，
> 首次运行一次性迁移）。
> 2026-12-04 发布 **2.8.1**（去掉标记卡上重复的「✓ 完成」：与点实心书签完全同效，
> 并排常驻像两个状态；只留书签承担标记/移出）。
> 2026-12-04 发布 **2.8.2**（书签金退成黄铜 `#c9a86a` / `#8a6a3b`——初版与 warn 只差
> ΔE 25/22；折叠侧栏时的面板 `createPortal` 到 `body` 改 fixed 夹边定位，不再被裁切/被对话盖住；
> README 新增 Palette / 色谱章节，WCAG 测试覆盖全部 9 个语义色）。
> 2.8.2 已于 2026-12-04 22:21（UTC+8）上架 registry.npmjs.org latest。
> 2026-12-05 发布 **2.8.3**（自动命名按钮改为把标准 Prompt 发进当前会话：`sessionController.prompt`
> 投一条 `RENAME_PROMPT`，由主 agent 用当前上下文调 `rename_current_session` 写回；回退链保留宿主内
> `deriveMessages()` 原样前缀追加一问 / `sessionTitle.refresh` / 旧 5 条消息 + `deepseek-v4-flash`）。
> 2.8.3 已于 2026-12-05 16:40（UTC+8）上架 registry.npmjs.org latest。
> 2026-12-06 发布 **2.8.4**（待处理补卡标题改为实时标题优先 `pendingCardTitle(live, snapshot)`，修复
> 宿主重命名后 Dingo 会话清单仍显示旧名）。该版本首次 `npm publish` 只返回 202 并进入「待 2FA 批准」
> 暂存区，需在 npmjs.com 版本页批准后才上架；批准于 19:36（UTC+8）完成，`latest=2.8.4`。
> 注意：默认 registry 是 npmmirror（`~/.npmrc`），token 只配在 `//registry.npmjs.org/` 下，
> 故 `whoami` / `publish` 都必须显式加 `--registry=https://registry.npmjs.org/`。
> 本文档记录完整发布流程与踩坑，方便后续发版直接照做。

## 发版流程

```bash
# 1. 本地验证
npm run verify          # typecheck + vitest + build（publish 前 prepublishOnly 也会跑）

# 2. 提交并推送 GitHub
git add -A && git commit -m "…"
git push origin main

# 3. 升版本（patch/minor/major）
npm version patch       # 自动改 package.json + git tag

# 4. 发布 NPM（注意：DSH 沙箱内需指定可写缓存，见下）
npm_config_cache="$PWD/.npm-cache" npm publish
rm -rf .npm-cache       # 发布后清理临时缓存

# 5. 验证
npm view dsh-dingo version   # 应显示新版本（刚发布有短暂传播延迟，重试即可）
```

## ⚠️ DSH 沙箱踩坑：npm EPERM 与"root-owned files"

- **症状**：在 DSH 会话（bash 工具）里跑 `npm whoami` / `npm publish`，
  报 `EPERM open ~/.npm/_cacache/tmp/…`，提示"Your cache folder contains
  root-owned files, run: sudo chown -R …"。
- **真相**：`~/.npm` 所有权完全正常（无 root 文件），
  **不需要 chown**。这是 DSH 文件沙箱（workspace-write 模式）拦截了
  HOME 目录写入，npm 把 EPERM 误诊成 root 所有权问题。
- **绕行**：把 npm 缓存指到工作区内（可写）：
  `npm_config_cache="$PWD/.npm-cache" npm <cmd>`，发布后删掉该目录。
- **沙箱外**（用户自己的终端）：npm 一切正常，无此问题。

## ⚠️ 2FA 账号：publish 必须用「绕过 2FA」的 token

- **症状**：`npm whoami` 正常返回账号，但 `npm publish` 报
  `EOTP This operation requires a one-time password`。
- **原因**：账号开了 2FA（auth-and-writes）时，**Token 有效 ≠ 能发布**。
  网页上新建的 **Granular Access Token** 默认仍要求发布时输入动态码；我在非交互 shell 里没法输入。
- **解法**（二选一）：
  1. 建 Granular token 时勾上 **"Bypass two-factor authentication when publishing"**，
     权限给 `Read and write`、包选 `dsh-dingo` 或 All packages；
  2. 用 **Classic Token → Automation**（Automation 天生绕过 2FA）。
  判断 token 类型：`npm_` 开头 40 位 = Granular；36 位 UUID = Classic。
- 注意动态码 30s 过期，**别通过聊天转交**——让发布者在本机终端里直接 `npm publish` 更快。

## ⚠️ 发布成功但 registry 查不到：先等扫描，别急着重发

- **症状**：`npm publish` 输出 `+ dsh-dingo@x.y.z` 且退出码 0，但
  `npm view` / 直接查 registry 仍然 404、`latest` 还是旧版本。
- **原因**：registry 对新上传返回 **HTTP 202 Accepted**（日志里 `PUT ... 202`），
  表示进入异步安全扫描，完成后版本才会出现在 packument 里。
- **处理**：轮询 `curl -s -o /dev/null -w '%{http_code}' https://registry.npmjs.org/dsh-dingo/<版本>`
  直到 200（2.5.0 实测约 3 分钟）。**期间不要重复 publish**，否则会撞版本已存在。
- 另注意 `npm view` 会读本地缓存（`.npm-cache/_cacache`），验证线上状态请直接 curl registry。

## 插件市场（awesome-dsh-plugin）

DSH 的「发现」页不抓 npm，只读精选表 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin)：
提交一个 `data/plugins/february2015__dsh-dingo.yml` 的 PR，合并后站点与市场通常在一天内出现。条目字段：

```yaml
url: https://github.com/february2015/dsh-dingo
name: february2015/dsh-dingo
category: notify
description:
  en: One sentence, ending with a period.
  zh: 一句话，句号结尾。
icon: https://raw.githubusercontent.com/february2015/dsh-dingo/main/docs/assets/icon-180.png
```

列表只收 GitHub 托管的位图 icon（拒 SVG），所以市场图标用 `docs/assets/icon-180.png`，包内展示图标仍是
`icon.svg`（`icon` 字段 + `./icon` 导出）。`screenshots.json` 是本仓库详情的截图清单，同样只能是仓库内的位图。

包侧的展示元数据（不影响运行，但详情页靠它渲染）：`locale/en.json`、`locale/zh.json` 的
`meta.title` / `meta.description` / `meta.detail`；`meta.detail` 必须指向包内子目录的 `.md`，
文档里正好一行图片，图片与文档同目录。三个文件都必须进 `files`，否则从 npm 安装后详情页是空白。

## 包信息

- npm 包名：`dsh-dingo`（registry.npmjs.org，登录账号 robinwlive；latest 已升至 2.8.2）
- GitHub：https://github.com/february2015/dsh-dingo（**主分支策略：`main` 即发版线**。
  早期用的 `v2.0` 分支已在 2.5.0 时快进合并进 `main` 并删除，之后一律在 `main` 上提交、打 tag、推送）
- 打包内容（`files` 字段）：`lib/`（构建产物 + 类型）、`cordis.patch.yml`、
  `README.md`（英文默认）、`README.zh.md`（中文）、`LICENSE`；
  `prepare` / `prepack` 都会自动跑 `build` 重建 `lib/`（git / npm 安装时同样生效）。
- 安装：`dsh plugin --profile web add dsh-dingo`（`web` 为本机 profile 名）
