# 更新日志

本项目的所有重要变更均记录在此文件中。

格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [1.6.0] - 2026-12-25

### 新增

- **手机端「立即索取」与企业微信一键拉取进度** — Worker 新增 `/pull` 手机极简索取页与 `POST /api/v1/monitor/pull` 接口，秒级读取最近心跳快照并将最新进度（在线/离线状态、今日已完成与剩余课时、当前课程与视频进度、单次限额）立即推送至企业微信（及其他配置渠道）。
- **每条推送自带可点击操作链接** — 企业微信、飞书、钉钉、Server酱、Telegram 推送底部自动附带「📲 立即索取最新进度」与「📊 实时看板」可点击链接（Bark 通知点击直达 `/pull`），包括 Cron 离线告警。
- **监控看板与弹窗便捷入口** — `/monitor` 看板每台设备卡片新增「📲 立即索取」按钮；脚本远程监控配置弹窗新增「复制索取链接」按钮，可直接发到企业微信群公告或收藏随时点开索取。

## [1.5.0] - 2026-12-25

### 新增

- **每日课时额度（默认 8 课时）与满额自停** — 新增按自然日（00:00 自动清零）统计的「今日课时额度」模块，默认每日上限 8 课时并开启满额自动停止；侧边面板提供实时进度条、每日上限调节、`−/+` 手动校准今日已完成数以及满额自停开关，同步支持备份导入导出。
- **全量手机推送与 Worker 看板附带今日已完成/剩余课时** — 所有手机推送消息（每节完成、定时汇报、达标停止、人脸失败、视频卡顿、测试推送、Cron 离线告警）及 Webhook 载荷均自动附带「今日课时：已完成 X/8 课时，还剩 Y 课时」，关键通知标题同步展示精简进度；Cloudflare Worker 手机看板新增「今日」进度条与额度状态卡。

## [1.4.0] - 2026-12-24

### 新增

- **单次刷课限额（按节数 / 按时长 / 到节点）** — 支持按本轮完成节数、有效播放时长或指定章节/课时节点自动暂停并关闭自动刷课；「到节点」模式提供「本节结束 / 本章结束 / 下一节」快捷选点与目标全称预览卡，长课时名不再截断看不全。
- **远程监控与多渠道推送** — 侧边面板改为极简状态摘要卡，点击「配置监控」打开独立设置弹窗，清晰区分「仅消息推送（直连）」与「Cloudflare Worker 中继 + 看板」两种运行模式；支持 Bark、Telegram、飞书、钉钉、企业微信、Server酱、自定义 Webhook，支持手机实时看板、定时进度汇报与 Cron 离线告警。

### 修复

- **修复新版样式被旧版 `#bfw-styles` 阻塞的问题** — `injectStyles()` 改为始终覆写更新样式并移至 `<head>` 末尾，`buildUI()` 挂载前自动清理残留面板实例，彻底避免双脚本或升级并存时控件裸奔成白底默认样式。
- **修复「到节点」与表单控件样式污染及窄屏溢出** — 全量补充 `.bfw-panel` 强作用域、`box-sizing: border-box` 与自定义暗色下拉箭头，弹窗全面适配手机窄屏。
- **刷课可靠性增强** — 仅统计视频真实推进的有效播放时长，核验百分网 100% 进度同步，新增三级缓冲假死自愈，并在达标停止时保留「自动点击验证按钮」开关状态。

### 变更

- **仓库与更新源迁移** — 元信息、更新检查与 Worker 目录统一指向 `likeisall/baifenwang-auto-study`，更新检查支持直接读取 GitHub Releases。

## [1.3.0] - 2026-06-29

### 新增

- **数据导入导出备份** — 面板新增「导出备份」与「导入备份」按钮，可将全部用户脚本数据（设置、学习进度、图片池）打包为 ZIP 文件并触发浏览器下载（`src/utils/import-export.js`）。导出端支持按数据类别分项选择、实时进度条、预计文件大小预览；图片以原始 JPEG 二进制存储（STORE 模式，无重压缩）。导入端支持点击或拖拽选择 `.zip` 备份文件，解析后展示备份信息摘要（版本、时间、各数据项数量），每类数据可选择「替换」或「合并」策略。学习进度合并时按会话 ID 自动去重、课程数据取最大值策略；图片池合并时为新图片分配新 ID 以避免冲突。构建系统通过 Rollup 插件（`scripts/prepend-jszip-plugin.js`）在构建时从 CDN 获取 JSZip v3.10.1 UMD 包并注入输出，消除 `@require` 与 `@grant none` 竞态。

### 内部改进

- **JSZip 构建注入**：双 Rollup 配置新增 `prependJszip` 插件，在 `==/UserScript==` 头后注入 JSZip 源码，标记 `jszip` 为外部依赖，构建时从 jsDelivr CDN 单次获取并缓存。跨 watch rebuild 复用缓存，避免重复网络请求。
- **图片池与进度追踪器重载接口**：`image-pool.js` 新增 `reloadPool()` 导出、`progress-tracker.js` 新增 `reloadProgress()` 导出，供导入流程在直接写入存储后刷新内存状态。

## [1.2.0] - 2026-06-27

### 新增

- **智能肤色人脸检测裁剪** — 将原有的固定垂直偏置裁剪（0.38 bias）升级为 YCbCr 肤色启发式检测管线（`src/utils/face-detect.js`），上传图片时自动识别面部区域，裁剪更精准、减少颈部误裁。管线包含六层分析：8×6 密度网格编码（`GatherGrid`）、连通分量提取（`collectSkinComponents`，4-邻接漫水填充）、六维评分排序（面积、垂直位置、边缘密度、宽高比、占比、维度收窄，阈值 `SKIN_COMPONENT_SCORE_THRESHOLD` = 2.35）、孔洞计数评分与无孔区域拒识、形态学开运算去噪（`SKIN_OPENING_ENABLED`）、方向性非对称扩展（上/下/侧三个独立阈值防止颈部渗入）与密度断崖检测（`SKIN_CLIFF_DETECT_ENABLED`）定位下巴→颈部过渡。检测成功时使用密度加权质心替代几何中心框作为精确关注点，裁剪偏置收紧至 0.40（vs 兜底 0.38）；失败时静默回退至固定偏置，降级对用户透明。整条管线在降采样画布上一遍扫描完成（最长边 100px），增量成本 < 8ms。配置文件新增 50+ 可调参数（`FACE_DETECT_CONFIG`，`src/config/pool.js:117-319`）。

- **人脸预览测试面板** — 图片池面板新增入口，点击图片可打开模态框（`src/ui/face-preview.js`）。功能包括：实时预览图片变异后的最终效果（调用 `mutateImageWithMeta` 渲染至 canvas）、逐项查看变异参数详情（亮度、对比度、饱和度、色调、翻转、旋转、缩放、JPEG 质量）、可视化人脸检测几何信息（肤色区域边界框、裁剪矩形、关注点叠加层）、图片导航（上一张/下一张/随机，支持 pin 锁定防止跳转）、一键推送当前变异结果到活跃摄像头流（`pushImageToActiveStream`，无需重建 MediaStream）。检测结果按层级标注标签（「肤色启发式」/「固定偏置」），便于用户理解每张图的裁剪决策。

- **已验证人脸去重** — 图片池新增去重机制（`NO_REPEAT_ENABLED`），人脸验证成功后自动排除该图片，避免同一面孔连续出现。支持两种模式（`NO_REPEAT_MODE`）：`session` 模式在课程内排除所有成功验证的图片，切换课程时自动重置排除名单（`course-processor.js` 检测 `currentCourseId` 变更）；`last` 模式仅排除最近一次成功的图片，适合图片较少的小池子。边界情况处理：所有图片均被排除时自动回退至全池选择并输出 debug 日志；被排除的图片从池中移除时自动清理相应排除记录（`removeImage`、`clearPool`）；自动序列启动和重置时同步清零。

### 内部改进

- **裁剪管线精简**：移除从未在浏览器中交付的 FaceDetector API 检测层，裁剪管线从三级降为两级（肤色启发式 → 固定偏置兜底），减少 ~130 行死代码，消除对 `FaceDetector` 构造函数的运行时检测开销。

- **CI/CD 修复**：Release 工作流中 R2 上传改用 S3 兼容 API（`s3:PutObject`），R2 资源按项目 slug 命名空间隔离（`baifenwang-auto-study/`），构建工作流允许 GitHub Actions 推送 dist 产物回 master，发布元数据通过 `scripts/inject-release.mjs` 直接注入 Worker 源码替代运行时请求。

## [1.1.0] - 2026-06-26

### 新增

- **学习进度追踪系统** — 持久化学习会话记录（开始/结束时间、课程、章节、课时、时长），今日/本周/全部三级统计面板，课程明细列表（按最后学习时间排序），最近 10 次会话日志，历史数据一键清除。通过 `beforeunload` 同步刷盘防止数据丢失，自动丢弃短于 30s 且无课时完成的废弃记录，页面重载时按会话 ID 去重。

- **七日学习趋势图** — Canvas 双线折线图，同时展示每日学习时长（分钟）和完成课时数，双 Y 轴自动刻度，颜色图例和圆点数据标记。图表在统计面板展开时按需绘制，通过数据指纹缓存跳过冗余重绘，统计头部整行可点击切换展开/折叠。

- **版本更新检查系统** — 异步更新 API 检测，24 小时缓存（localStorage 持久化），首次启动 5 秒后自动检查，两步式获取（先 `/api/v1/check` 查是否有更新 → 有则 `/api/v1/releases/:ver` 取完整 changelog），8 秒超时保护。网络错误静默丢弃，不影响主脚本运行。

- **更新角标与更新日志卡片** — 面板底部显示更新按钮：检测中转菊花动画，有更新时绿色脉冲动画，已最新时灰色安静态。点击弹出更新日志卡片（XSS 安全 DOM 构建，使用 `textContent`／`href` 属性），展示版本号、发布日期、类型标记色的条目列表、逐条标题和描述；支持立即安装（`downloadURL` 打开）、忽略此版本（持久化保存，下次同版本不再提醒）、手动重新检查（清除缓存后重新请求）。

- **页面版本兼容性检测** — 自动扫描页面 DOM 检测版本号（多选择器容错 + 正则 `版本号[：:]\s*([\d.]+)` 提取），与白名单比对返回四级兼容性评级：`tested`（绿色「完全兼容」）、`unknown`（黄色「未在此版本测试」）、`incompatible`（红色「已知不兼容」）、`missing`（灰色「未检测到版本号」）。结果展示在面板底部版本号旁，包含页面版本与脚本版本对照。

- **Cloudflare Worker 更新 API** — 独立 Worker 脚本（`worker/`），部署至 `baifenwang-auto-study.tarxf.com`。提供 `/api/v1/check?version=X`（语义化版本比较）、`/api/v1/releases/:ver`（单个发布元数据 + changelog）、`/latest.user.js`（重定向至最新 GitHub Release 资产）、`/health`（健康检查）四个端点。changelog 内嵌于 Worker 源码，无需运行时访问 GitHub API，无速率限制、无冷启动延迟。

- **图片池动态权重开关** — 图片池头部新增切换按钮，一键开关动态加权选图功能，开关状态持久化保存。

- **GitHub Actions CI/CD** — 两套自动化工作流：
  - **`build.yml`**：master 分支 push 触发，Node 22 环境 `npm ci` → `npm run build`，自动提交 `dist/` 产物并推送回 master。
  - **`release.yml`**：`v*` 标签 push 触发，标签格式校验（`vX.Y.Z[-(alpha|beta|rc)...]`），构建并计算 SHA256 校验和，创建 GitHub Release（含安装直链和校验和），上传至 Cloudflare R2（版本化路径 + latest 指针，仅有正式版更新 latest），同步注入 changelog 至 `update-api` 仓库并部署 Worker。

### 修复

- **自动人脸验证**：修复比对重试耗尽后的无限重启循环——新增三重守卫（`checkAndStartSequence` 提前返回、`clickCompareButton` 拒绝执行、`handleCompareFailRecovery` 过渡到终端状态），Watchdog 超时从 10s 延长至 40s（留足冷却期 + 重试间隔 + 管道延迟），冷却期与重试间隔彻底解耦。
- **比对失败误判**：新增 `COMPARE_COOLDOWN_MS`（8 秒冷却期），在点击「开始对比」后等待服务器响应，避免页面同时显示「重新拍照」和「开始对比」按钮时被误判为失败。
- **SPA 导航**：弹窗关闭后重新检测新弹窗并恢复自动序列（应对单页应用导航导致 DOM 重建），课程处理器在 SPA 导航前移除视频事件监听器再置空引用。
- **比对被拒处理**：修正 `handleCompareFailRecovery` 路径——被拒后延迟重试间隔（指数退避：2s→15s，仅加长不减短）、记录失败反馈至图片质量评分、过渡状态到 `camera_opening` 防止重入。
- **课程卡顿检测**：手动暂停视频后卡顿检测定时器保持活跃，恢复正常播放时自动接管。
- **课时统计**：采用增量式计数替代绝对值读取，防止 `studyStatus` 状态翻转导致的统计数据虚增。
- **章节检测**：React Fiber `studyStatus` 过期不准确时，回退至 sidebar `playIngName` DOM class 检测当前章节。
- **图片变异**：修复 `mutateImage` 中缩小抖动产生黑边的 bug（`drawImage` 目标尺寸为 0 时的除零保护）。
- **进度条溢出**：章节和总体进度条限制至 100%，防止重播已完成课程时进度条超出容器。
- **趋势图渲染**：面板折叠时 canvas 宽度为 0 跳过绘制，展开后延迟重绘确保容器尺寸就绪。
- **会话去重**：页面重载后按会话 ID 和结束时间去重，废弃短时无内容会话自动丢弃。
- **无更新角标交互**：修复无更新状态下角标不可点击的问题，移除右键重新检查逻辑，统一为左键手动重新检查。
- **过期更新缓存**：当前版本已等于或超过缓存中的最新版本时，自动丢弃过期缓存条目。
- **Firefox 兼容性**：添加无参数 `captureStream()` 兜底调用（Firefox 不支持 `captureStream(fps)` 参数）。

### 变更

- **面板交互**：抽屉面板改为点击把手切换展开/关闭（替代悬浮展开/移出关闭），非固定模式下点击面板外部区域自动关闭，固定模式不受影响。
- **统计面板**：统计区域头部整行可点击展开/折叠（替代仅 toggle 按钮可点击），移除 toggle 按钮 hover 样式。
- **CDN 域名**：更新 API 和下载 URL 切换至 `https://baifenwang-auto-study.tarxf.com`，`updateURL` 使用 GitHub raw 作为回退。
- **构建系统**：合并双 Rollup 配置为单文件（`rollup.config.js` + `rollup.min.config.js`），`npm run build` 同时输出未压缩版（`dist/baifenwang-auto-study.user.js`，符合 GreasyFork 源码可读性要求）和压缩版（`dist/baifenwang-auto-study.min.user.js`，Terser）。移除 GreasyFork 专有构建变体。
- **存储后端**：移除无效的 GM 沙箱存储后端（`GM_setValue` / `GM.getValue`），精简为 `localStorage → 内存 Map` 两级降级。`getSetting()` 添加同步 `localStorage` 回退防止设置初始化竞态。
- **版本号同步工具**：`bump-version.js` 覆盖范围扩展至全部 7 处版本引用（`config.js`、`package.json`、`package-lock.json`、`metablock.json`、`worker/package.json`、`worker/package-lock.json`、`worker/src/index.js`）。
- **CSS 构建变体**：移除 GreasyFork 专用的 `rollup.greasyfork.config.js`，合并入统一构建流程。

### 内部改进

- **架构优化**：合并两个独立的 `document.body` MutationObserver 为单一共享工具模块（`utils/dom-observer.js`），一处观察多处订阅，错误隔离。
- **配置拆分**：将 `config.js` 按域拆分为 `config/media.js`（视频替换/捕获/覆盖层选择器）和 `config/pool.js`（图片池/人脸检测/裁剪编辑器），`config.js` 作为统一入口重新导出所有常量。
- **模块清理**：移除废弃的 `generateFaceImage` 模块（自图片池迁移后未使用），移除死代码 `MATCH_PATTERNS` 导出，移除无效网络拦截器。
- **资源管理**：缓存 `AudioContext` 单例防止反复创建导致浏览器资源泄漏，全局错误边界包裹引导阶段防止静默初始化失败。
- **性能优化**：dHash 计算 canvas 跨上传批次复用减少内存分配，图片突变复用单个离屏 canvas 避免重复创建，React Fiber key 和容器缓存避免重复 `Object.keys` 扫描，drawLoop 从 60fps 降至 15fps（静态 canvas 图片无需高频刷新）。
- **UI 文案**：全面润色中文界面文案，项目名从「百分王」修正为「百分网」，侧边栏标签优化为「刷课助手」。

## [1.0.0] - 2026-06-23

### 新增

- **视频流拦截** — 代理 `getUserMedia`，用图片池中的图片替换真实摄像头，通过 canvas 渲染（15fps，含亮度随机扰动）
- **持久化图片池** — 支持点击/拖拽上传，dHash 感知哈希去重，变异引擎（亮度、对比度、饱和度、色调、翻转、旋转、缩放、JPEG 质量随机化），保存原图供裁剪编辑
- **质量评分与加权选图** — 按图片成功率追踪，分三档权重（高=2.5×、中=1.0×、低=0.15×），悬浮展示使用次数和成功率徽章
- **三级人脸检测智能裁剪** — 浏览器原生 FaceDetector API → YCbCr 肤色聚类（降采样 canvas）→ 固定垂直偏置兜底
- **裁剪编辑器** — 8 个可拖拽调整手柄，4:3 宽高比锁定，拖动移动裁剪框，实时预览缩略图，一键重新人脸检测
- **人脸验证自动化** — MutationObserver 检测验证弹窗，顺序自动点击（打开摄像头→拍照→对比），失败指数退避重试（基础 2s，上限 30s，最多 5 次），支持暂停/恢复的自动对比开关
- **自动刷课** — 读取 React Fiber 状态获取完整课程树（章节/课时/学习进度/状态），双进度条（本章+总体），带重试的自动播放（最多 10 次），卡顿检测与自动恢复（30s 阈值），SPA 导航自适应
- **防切屏检测** — 全向拦截：`document.hidden`、`visibilityState`、`hasFocus`、`visibilitychange`、`blur`、`pagehide`/`pageshow` 事件及其 onxxx setter，捕获阶段 `stopImmediatePropagation()` 抑制，可通过设置开关还原
- **视频叠加层控件** — 在伪流 `<video>` 上叠加模式徽章与刷新/切换按钮，通过 `srcObject` setter 钩子与 MutationObserver 双重检测
- **侧边抽屉面板** — 32px 悬浮把手 → 348px 滑出面板，固定开启，5 个独立开关，带时间戳的日志查看器（自动滚动），图片池缩略图网格（绿色边框=高成功率 / 红色虚线=低成功率），隐私模糊开关，视频帧捕获按钮
- **多后端存储适配器** — GM_setValue → GM 异步 API → localStorage → 内存 Map 无缝降级，设置与图片池共用
- **彩色控制台日志** — 四档日志级别（DEBUG/INFO/WARN/ERROR），可配置输出阈值
- **Rollup 构建流水线** — IIFE 输出，`rollup-plugin-userscript-metablock` 自动注入脚本头，Terser 双次压缩
- **视频帧捕获工具** — 查找最小可见摄像头视频，校验帧质量（过滤全黑/低色彩帧），保存至图片池
- **版本号同步工具** — `npm run bump:patch|minor|major` 同步更新 `config.js`、`package.json`、`metablock.json`
- **MIT 开源许可证**
