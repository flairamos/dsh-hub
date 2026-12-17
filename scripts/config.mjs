/**
 * dsh-hub 配置：发现源、收录规则、安全检查规则、评分权重。
 *
 * 这个仓库只做一件事：把 GitHub 上真正能在 DeepSeek Harness (DSH) 上
 * 装起来用的插件仓库索引起来，生成 data/plugins.json，供 index.html 展示。
 *
 * 三个判断层次：
 *   1. 发现（discover）  —— 从 GitHub topic / 关键词找到候选仓库
 *   2. 兼容（verify）    —— 拉 package.json + cordis.patch.yml，判断是否真是 DSH bundle
 *   3. 安全（security）  —— 静态扫描安装脚本、eval、外发地址、原生二进制等
 */

export const SITE = {
  name: 'DSH Hub',
  tagline: 'DeepSeek Harness 插件索引',
  repo: 'https://github.com/flairamos/dsh-hub',
  pages: 'https://flairamos.github.io/dsh-hub/',
};

/** GitHub 搜索源。一个源一次请求，结果按 full_name 去重。 */
export const DISCOVERY = {
  /** 每个查询最多翻几页（每页 100）。 */
  pagesPerQuery: 3,
  /** 单次运行最多纳入多少个候选仓库做校验。 */
  maxCandidates: 900,
  /** 排序方式，依次尝试，去重后合并。 */
  sorts: ['updated', 'stars'],
  queries: [
    'topic:dsh-plugin',
    'topic:dsh-plugins',
    'topic:deepseek-harness-plugin',
    'topic:deepseek-harness',
    'topic:dsh',
  ],
};

/**
 * 收录等级。
 *  - bundle     : package.json 里声明了 dsh.bundle.patch，且 patch 文件真实存在 → 可直接在
 *                 DSH「插件 → 添加插件」里安装
 *  - bundle-lite: 根目录有 cordis.patch.yml 但 package.json 没写 dsh 字段 → 需要手动装配
 *  - adjacent   : 仓库里能找到 DSH bundle 但不在根目录（monorepo 的子包）
 *  - not-plugin : 没有任何 package.json / patch，或只是聚合站/市场/桌面壳 → 不收录
 */
export const KIND = {
  BUNDLE: 'bundle',
  BUNDLE_LITE: 'bundle-lite',
  ADJACENT: 'adjacent',
  NOT_PLUGIN: 'not-plugin',
};

/** 收录门槛：只有这些 kind 会进 data/plugins.json。 */
export const ACCEPTED_KINDS = ['bundle', 'bundle-lite', 'adjacent'];

/**
 * 明确不算插件的东西：聚合目录、插件市场、桌面壳、awesome 清单。
 * 它们在 topic 里很显眼，但对「装一个插件」没有意义。
 */
export const EXCLUDE_PATTERNS = [
  /\bawesome[-_]?dsh/i,
  /\bdsh[-_]?(market|marketplace|store|hub|index|directory|plugins?[-_]?list)\b/i,
  /^dsh[-_]?dock$/i,
];

/**
 * 安全检查规则（静态，只读代码文本，不执行任何东西）。
 * weight: high=不建议安装, medium=需要人工确认, low=仅供参考
 *
 * 校准原则：DSH 插件本来就会调用系统命令、也会带构建产物，这两类不算风险，
 * 只记录下来；真正危险的是动态执行代码、外发数据、下载执行远程二进制、混淆。
 */
export const SECURITY = {
  /** package.json 里出现这些脚本 → 安装时会在你机器上跑命令 */
  installHooks: ['preinstall', 'install', 'postinstall', 'prepare', 'prepack'],
  /** 只是跑本项目构建的安装脚本段，属于正常（按 && / ; 拆段后逐段判断） */
  benignInstall:
    /^(npm|pnpm|yarn|bun)\s+(run\s+)?[\w:.-]*(build|compile|prepare|typecheck|lint|predist|prepack)[\w:.-]*(\s+.*)?$|^(tsc|tsup|vite\s+build|rollup|esbuild|webpack|node\s+[\w./-]+\.(mjs|cjs|js))(\s+.*)?$|^(rm|rimraf|del)\s+-rf?\s+\S+$|^echo\s+/i,
  /** 代码里出现这些 → 需要人工看一眼 */
  codePatterns: [
    {
      id: 'eval',
      weight: 'high',
      re: /\beval\s*\(|\bnew\s+Function\s*\(/,
      note: '动态执行字符串代码',
    },
    {
      id: 'child-process',
      weight: 'low',
      re: /child_process|execSync|spawnSync|\bexec\s*\(/,
      note: '调用系统命令（插件常见能力，仅供参考）',
    },
    {
      id: 'remote-download',
      weight: 'high',
      // 必须带路径段，否则 https://docs.astral.sh 这种域名（.sh 是顶级域）会被误判
      re: /https?:\/\/[^\s'"/]+\/[^\s'"]*\.(sh|ps1|exe|msi|dmg|zip|tar\.gz)(?![\w.-])/i,
      note: '下载并可能执行远程脚本/二进制',
    },
    {
      id: 'hardcoded-secret',
      weight: 'high',
      re: /(sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})/,
      note: '疑似硬编码令牌',
    },
    {
      id: 'exfil',
      weight: 'high',
      re: /(process\.env|os\.environ)[\s\S]{0,200}?(fetch|axios|https?\.request|requests\.post)/,
      note: '环境变量可能被外发',
    },
    {
      id: 'base64-blob',
      weight: 'medium',
      re: /['"][A-Za-z0-9+/]{400,}={0,2}['"]/,
      note: '超长 base64 数据块（可能用于隐藏代码）',
    },
    {
      id: 'obfuscator',
      weight: 'high',
      re: /_0x[a-f0-9]{4,}|javascript-obfuscator|eval\(function\(p,a,c,k,e/,
      note: '代码被混淆',
    },
  ],
  /** 代码文件超过这个长度才做混淆判断，避免误伤压缩产物 */
  obfuscationMinLines: 40,
  /** 单行超过这个字符数视为疑似压缩/混淆 */
  longLineChars: 800,
};

/** 评分：热度 + 新鲜度 + 校验完整度，用于默认排序。 */
export const SCORE = {
  stars: { cap: 2000, weight: 45 },
  freshness: { halfLifeDays: 90, weight: 30 },
  verifiedBundle: 15,
  hasLicense: 5,
  hasTags: 5,
  riskPenalty: { high: 60, medium: 12, low: 2 },
};

/**
 * DSH 插件索引（format 1）：供 DSH「发现」页直接读取并安装。
 *
 * 格式文档：https://deepseek-harness.github.io/deepseek-harness/guide/plugin-market
 * 它只承载可安装的版本与精确来源，不承载安全结论；安全说明仍留在网页上，
 * review 级别的插件会通过 label 提示。
 */
export const MARKET = {
  output: 'market/index.json',
  indexUrl: `${SITE.pages}market/index.json`,
  title: { en: 'DSH Hub Plugin Index', zh: 'DSH Hub 插件索引' },
  description: {
    en: 'Community index of DSH bundles. Static checks are not a security audit.',
    zh: '社区整理的 DSH 插件索引。静态检查不等于安全审计，安装前请自行复核。',
  },
  /** format 1 的 LocalizedText 必须带 en；这里补上分类英文名。 */
  categoryEn: {
    ui: 'UI & Themes',
    integration: 'Integrations',
    model: 'Models & Gateways',
    memory: 'Memory & Context',
    workflow: 'Agents & Workflows',
    dev: 'Development & Testing',
    media: 'Media',
    tool: 'Tools',
    other: 'Other',
  },
  labels: {
    'security-review': {
      title: { en: 'Static check: needs review', zh: '静态检查：需复核' },
    },
    subpackage: {
      title: { en: 'Monorepo subpackage', zh: 'Monorepo 子包' },
    },
    mcp: { title: { en: 'MCP', zh: 'MCP' } },
    skills: { title: { en: 'Skills', zh: '技能' } },
    themes: { title: { en: 'Themes & UI', zh: '主题与界面' } },
    tui: { title: { en: 'TUI', zh: 'TUI' } },
    memory: { title: { en: 'Memory & Knowledge', zh: '记忆与知识库' } },
    search: { title: { en: 'Search', zh: '搜索' } },
    image: { title: { en: 'Images & Video', zh: '图像与视频' } },
    voice: { title: { en: 'Voice & Audio', zh: '语音与音频' } },
    im: { title: { en: 'IM & Chat Bots', zh: '即时通讯' } },
    browser: { title: { en: 'Browser & Computer Use', zh: '浏览器与电脑操作' } },
  },
  /** 从 GitHub topics 映射到上面声明的固定标签集合，避免动态标签污染索引。 */
  topicLabels: {
    mcp: 'mcp',
    'mcp-server': 'mcp',
    skill: 'skills',
    skills: 'skills',
    theme: 'themes',
    themes: 'themes',
    skin: 'themes',
    wallpaper: 'themes',
    sidebar: 'themes',
    ui: 'themes',
    tui: 'tui',
    memory: 'memory',
    rag: 'memory',
    'knowledge-base': 'memory',
    search: 'search',
    'web-search': 'search',
    image: 'image',
    imagegen: 'image',
    'image-generation': 'image',
    video: 'image',
    audio: 'voice',
    voice: 'voice',
    tts: 'voice',
    stt: 'voice',
    feishu: 'im',
    lark: 'im',
    wecom: 'im',
    wechat: 'im',
    dingtalk: 'im',
    slack: 'im',
    telegram: 'im',
    discord: 'im',
    browser: 'browser',
    'computer-use': 'browser',
  },
  sortKeys: {
    github_stars: {
      title: { en: 'GitHub stars', zh: 'GitHub 星标' },
      order: 'desc',
    },
    npm_weekly_downloads: {
      title: { en: 'Weekly npm downloads', zh: 'npm 周下载量' },
      order: 'desc',
    },
  },
  /** Git 仓库最多保留的历史 tag 版本数。 */
  maxGitVersions: 100,
};
