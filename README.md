# DSH Hub · DeepSeek Harness 插件索引

把 GitHub 上**真正能在 DeepSeek Harness（DSH）里装上用**的插件挑出来，逐个校验结构、做一次静态安全筛查，然后生成一个可以搜索、按分类和标签筛选的静态索引页。

> 仓库地址：<https://github.com/flairamos/dsh-hub>
> 在线地址：<https://flairamos.github.io/dsh-hub/>

![首页预览](docs/preview.png)

## 为什么不是「topic:dsh-plugin 全收」

GitHub 上带 `dsh-plugin` topic 的仓库有 3.5 万个（还在涨），但里面混着大量装不进 DSH 的东西：插件市场网站、`awesome-*` 清单、桌面客户端外壳、只是顺带提了一句 DSH 的工具。直接按 topic 收录，索引会变成垃圾场。

所以这里做两件事：

1. **校验结构**：这个仓库到底有没有 DSH bundle 的骨架？
2. **筛查风险**：装它的时候会在你机器上跑什么？

## 收录标准

DSH 的插件（bundle）有明确契约：`package.json` 里声明 `dsh.bundle.patch`，指向一个装配清单 `cordis.patch.yml`，清单用 `insert` 把插件行插进 profile。索引按这个契约判定：

| 等级 | 判定条件 | 页面标记 |
| --- | --- | --- |
| 可直装 | `package.json` 声明 `dsh.bundle.patch`，且指向的 patch 文件真实存在、能解析出 `insert` / `name` | **可直装** |
| 需手动装配 | 根目录有 `cordis.patch.yml`，但 `package.json` 没写 dsh 字段 | **需手动装配** |
| 子包 | monorepo 里 `packages/*` 才有真 bundle，根目录不是 | **子包** |

其余一律不收。显式排除的有：`awesome-*` 清单、插件市场/商店/桌面壳（如 `dsh-market`、`dsh-dock`）、以及只打了 topic 却没有任何 bundle 结构的仓库。

## 安全检查边界

每个通过结构校验的仓库会做一次**纯静态**扫描，不执行任何代码：

- 安装期脚本：`preinstall` / `install` / `postinstall` / `prepare`，尤其是里面下载或执行远程内容的
- 动态执行：`eval` / `new Function`
- 下载并执行远程脚本或二进制（`.sh` / `.ps1` / `.exe` / `.zip` …）
- 疑似把 `process.env` 外发到网络
- 硬编码令牌（`sk-`、`ghp_`、`AKIA` 开头）
- 代码混淆（`_0x…`、`javascript-obfuscator`）
- 依赖指向 git / 任意 URL 而非 npm 注册表
- 仓库已归档、缺失许可证

结果分三级：**静态检查通过** / **需复核** / **高风险**。

另外每条会记录一个「扫描覆盖度」，因为它决定这次检查到底有多少含金量：

| 覆盖度 | 含义 |
| --- | --- |
| 已读入口源码 | 入口文件是可读源码，逐行扫过 |
| 仅构建产物 | 入口是压缩后的 bundle（单行几十万字符），只能查强特征，没法逐行核查 |
| 未取到入口文件 | 入口文件没拉到，实际没扫描 |

> ⚠️ 这只是初步筛查，**不是代码审计**。静态检查挡不住精心伪装的恶意插件，也一定会漏掉运行时才出现的行为。安装任何第三方插件前请自己看一遍代码，DSH 的插件拿到的是你本机的执行权限。

刻意不算风险的两项：调用系统命令（`child_process`）和压缩后的构建产物——这在 DSH 插件里太常见了，标红只会淹没真正的信号，所以只作为「仅供参考」记录。

## 索引清单

除了网页，仓库里还有一份自动生成的 Markdown 清单：[docs/INDEX.md](docs/INDEX.md)。它按分类列出全部插件，带仓库链接、简介、标签和安全等级。每周自动更新时，`git diff` 就是「这一周新增/移除了哪些插件」。

```bash
node scripts/markdown.mjs   # 从 data/plugins.json 重新生成 docs/INDEX.md
```

## 快速开始

要求 Node.js 20 或更高版本，零运行时依赖，不需要 `npm install`。

```bash
# 抓取 + 校验 + 生成 data/plugins.json（打 GitHub 搜索 API，未认证 10 次/分钟）
npm run crawl

# 复用 data/cache/candidates.json，不再打搜索 API
npm run crawl:fast

# 本地预览
npm run dev
# 打开 http://127.0.0.1:4173

# 校验数据完整性
npm run check
```

常用参数：

```bash
node scripts/build.mjs --limit=40    # 只处理前 40 个候选，调试用
node scripts/build.mjs --fresh       # 不合并上一版数据，完全重建
node scripts/build.mjs --from-cache  # 同 npm run crawl:fast
```

配了 `GITHUB_TOKEN` 环境变量时搜索限额更高，抓得更快：

```powershell
$env:GITHUB_TOKEN = 'ghp_xxx'; npm run crawl
```

## 部署到 GitHub Pages

1. 推到 `main`。
2. **Settings → Pages → Build and deployment**：Source 选 **Deploy from a branch**，Branch 选 `main`、目录 `/ (root)`。
3. 站点地址：`https://<user>.github.io/dsh-hub/`。

页面全部用相对路径，放在用户主页仓库或项目仓库都能跑。

## 每周自动更新

工作流：`.github/workflows/crawl.yml`

- 每周一 04:17 UTC（北京时间 12:17）自动跑，手动触发走 **Actions → Weekly DSH Plugin Crawl → Run workflow**。
- 用仓库自带的 `GITHUB_TOKEN` 提高搜索限额，不需要额外配 secret。
- 跑完自动 `git commit` 更新 `data/plugins.json` 和 `docs/INDEX.md`，Pages 随即重新部署。
- 这一周没有变化时也会提一个空提交：GitHub 会在公开仓库 **60 天无提交后自动停用定时任务**，这个空提交当心跳，顺便让「这周跑过了」在提交历史里可见。

## 数据结构

`data/plugins.json`：

```json
{
  "generatedAt": "2026-11-27T04:00:00.000Z",
  "stats": { "total": 120, "installable": 110, "needsManual": 10,
             "clean": 96, "review": 20, "risky": 4 },
  "categories": [{ "id": "ui", "name": "界面与主题", "count": 12 }],
  "plugins": [
    {
      "id": "github:feigo313/dsh-structured",
      "full_name": "feigo313/dsh-structured",
      "owner": "feigo313",
      "name": "dsh-structured",
      "url": "https://github.com/feigo313/dsh-structured",
      "description": "Structured output for DSH: …",
      "category": "ui",
      "tags": ["dsh-structured", "dsh", "deepseek-harness", "structured-output"],
      "repoTag": "dsh-structured",
      "topics": ["dsh", "deepseek-harness", "structured-output"],
      "kind": "bundle",
      "packageName": "dsh-structured",
      "packageVersion": "1.3.2",
      "packageDir": ".",
      "license": "MIT",
      "stars": 10,
      "hasClient": true,
      "entry": "./lib/index.js",
      "patch": { "path": "cordis.patch.yml", "entries": 1, "ids": ["dsh-structured"] },
      "compatibility": { "version": "0.2.2-rc.2", "count": 12 },
      "install": "DSH → 插件 → 添加插件 → 填本地目录或仓库地址",
      "security": {
        "level": "clean",
        "coverage": "source",
        "findings": [],
        "scannedFiles": ["lib/index.js", "lib/client.js"],
        "note": "静态扫描未发现中高风险项，并已阅读入口源码；这不等于代码审计"
      },
      "pushed_at": "2026-11-27T03:49:20Z",
      "firstSeenAt": "2026-11-27T04:00:00.000Z",
      "lastSeenAt": "2026-11-27T04:00:00.000Z",
      "score": 78
    }
  ]
}
```

几个字段说明：

- `id` 是去重键，固定为 `github:<owner>/<repo>`（小写）。
- `tags[0]` 永远是仓库名（页面上的主标签），后面是 GitHub topics。
- `description` 取 GitHub 仓库的 About（即 `description`）；为空时退回 README 第一段正文。
- `compatibility` 来自 `package.json` 的 `dsh.compatibility.dshReleases`，表示作者声明的兼容 DSH 版本。
- `score` = 星标（对数）+ 新鲜度（半衰期 90 天）+ 结构完整度 − 风险惩罚，只用于默认排序。
- `security.coverage` 记录这次扫描到底看到了什么：`source`（读到源码）、`artifact`（只看到构建产物）、`none`（没取到文件）。入口文件不存在时会退回读 `src/` 下的源码。
- 本轮没抓到、但 45 天内见过的插件会保留，不会因为一次抓取失败就从索引里消失。

## 目录结构

```text
.
├── .github/workflows/crawl.yml   # 每周抓取 + 校验 + 提交
├── assets/
│   ├── app.js                    # 卡片渲染、搜索、筛选、详情弹窗
│   ├── styles.css                # 响应式卡片网格（跟随系统深浅色）
│   └── favicon.svg
├── data/
│   ├── plugins.json              # 前端读取的数据（由脚本生成）
│   └── cache/                    # 搜索结果缓存（不提交）
├── docs/
│   ├── INDEX.md                  # 自动生成的 Markdown 清单
│   └── preview.png               # 首页预览图
├── scripts/
│   ├── config.mjs                # 发现源、收录规则、安全规则、评分权重
│   ├── discover.mjs              # GitHub 搜索：topic + 排序 + 翻页
│   ├── verify.mjs                # 结构校验：文件树 → package.json → cordis.patch.yml
│   ├── security.mjs              # 静态安全扫描
│   ├── classifier.mjs            # 分类规则
│   ├── score.mjs                 # 评分
│   ├── build.mjs                 # 主流程
│   ├── markdown.mjs              # 生成 docs/INDEX.md
│   ├── serve.mjs                 # 本地静态服务器
│   ├── validate.mjs              # 数据校验
│   └── lib/http.mjs              # 带并发闸门和重试的 HTTP
├── index.html
└── package.json
```

## 自定义

- **改发现范围**：`scripts/config.mjs` 的 `DISCOVERY.queries`（默认 `topic:dsh-plugin` 等 5 个）。
- **改收录规则**：同文件的 `ACCEPTED_KINDS` 和 `EXCLUDE_PATTERNS`。
- **改安全规则**：同文件的 `SECURITY.codePatterns`，加一条正则即可。
- **改分类**：`scripts/classifier.mjs` 的 `RULES`，顺序即优先级。
- **改排序**：`scripts/score.mjs`。

## 已知限制

- **GitHub 搜索 API 未认证限额 10 次/分钟**，且按 IP 计。共享出口 IP 很容易被限流，脚本会自动等待重试；正式跑建议配 `GITHUB_TOKEN`。
- **单次抓取只覆盖搜索前几页**（默认每查询 3 页 × 100 条）。3.5 万个带 topic 的仓库不可能一次全抓，索引是「抽样 + 每周增量」，不是全量目录。
- **结构校验靠静态文件判断**，不真正安装。声称兼容但跑不起来的插件，结构校验拦不住。
- **分类靠关键词规则**，会有误判；点卡片进详情可以自己判断。

## 相关

- [container-hub](https://github.com/flairamos/container-hub)：同款思路的 AI 工具导航。

## License

本项目代码以 [MIT License](LICENSE) 发布。收录仓库的标题、简介、许可证等信息版权归各仓库作者所有。
