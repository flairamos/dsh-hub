/**
 * 分类：按 topics + 描述 + 仓库名给插件归类。
 * 规则按「具体 → 宽泛」排序，先命中先返回，避免「记忆」把「记忆型主题」全吃掉。
 */

export const CATEGORIES = [
  { id: 'ui', name: '界面与主题', desc: '侧栏、卡片、主题、TUI、背景装饰' },
  { id: 'integration', name: '平台集成', desc: '飞书 / 企微 / 微信 / Lark / Slack / 邮箱 等外部平台' },
  { id: 'model', name: '模型与网关', desc: '接入新模型、供应商、配额与路由' },
  { id: 'memory', name: '记忆与上下文', desc: '长期记忆、知识库、压缩与上下文管理' },
  { id: 'workflow', name: '多 Agent 与工作流', desc: '子代理、编排、群聊、任务链路' },
  { id: 'dev', name: '开发与测试', desc: '代码、调试、测试、工程化' },
  { id: 'media', name: '图像与多媒体', desc: '绘图、生图、3D、音视频' },
  { id: 'tool', name: '工具与能力', desc: '给 Agent 增加具体工具能力' },
  { id: 'other', name: '其他', desc: '暂未归类的插件' },
];

/** 优先级从高到低。 */
const RULES = [
  {
    id: 'integration',
    re: /飞书|lark|企业微信|企微|wecom|wechat|微信|钉钉|dingtalk|slack|telegram|discord|qq\b|邮件|email|im\b|webhook|notification|通知|notify/i,
  },
  {
    id: 'model',
    // 只认「接入模型 / 供应商 / 配额路由」这类，光提一句「模型」不算
    re: /供应商|provider|网关|gateway|配额|quota|额度|api ?key|apikey|openrouter|ollama|用量|usage|计费|billing|接入.{0,10}模型|模型.{0,10}(接入|供应商|切换|额度)/i,
  },
  {
    id: 'memory',
    // 只认记忆/知识库/上下文管理本身，光出现「会话」「context」不算
    re: /记忆|memory|知识库|knowledge|wiki\b|rag\b|长期|长时|context.{0,12}(manage|compress|window|budget)|上下文.{0,6}(管理|压缩|窗口)|压缩上下文|compaction|召回/i,
  },
  {
    id: 'workflow',
    re: /subagent|子代理|多代理|multi.?agent|编排|orchestrat|group.?chat|群聊|工作流|workflow|delegate|调度|team/i,
  },
  {
    id: 'ui',
    re: /theme|主题|皮肤|skin|ui\b|界面|侧栏|sidebar|tui\b|terminal|终端|dock|panel|面板|卡片|card|decoration|背景|background|badge|图标|icon|品牌|brand|logo|wordmark/i,
  },
  {
    id: 'dev',
    re: /debug|调试|test|测试|lint|代码|code|git\b|review|审核|审批|approval|重构|refactor|ci\b|build|编译|rust|python|sql\b/i,
  },
  {
    id: 'media',
    re: /image|图片|生图|绘图|draw|canvas|画布|video|视频|audio|音频|3d|stl|music|音乐|ppt|幻灯/i,
  },
  {
    id: 'tool',
    re: /tool|工具|skill|技能|mcp|toolbox|能力|excel|表格|文档|docx|pdf|calendar|日历|todo/i,
  },
];

export function classify(record) {
  const haystack = [
    record.name,
    record.packageName ?? '',
    record.description ?? '',
    (record.topics ?? []).join(' '),
    (record.patchIds ?? []).join(' '),
  ]
    .join(' ')
    .toLowerCase();

  for (const rule of RULES) {
    if (rule.re.test(haystack)) return rule.id;
  }
  return 'other';
}
