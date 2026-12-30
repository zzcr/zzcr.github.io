/**
 * BlueRegion Usage 面板配置模板（示例）
 * ===============================================================
 * 使用方法：复制本文件为 config.js，按需修改下方配置项。
 * !! 注意：config.js 会包含你的 API Key，请勿提交 git / 请勿截图分享 !!
 * 优先级：浏览器 localStorage 中保存的配置 > config.js。
 */

window.APP_CONFIG = {
  // 网关地址（必填）：BlueRegion API 网关基础地址，必须是合法 http(s) URL
  // 示例：'https://gateway.example.com'；本地联调可用 'http://localhost:8765'
  gatewayBaseUrl: 'http://localhost:8765',

  // API Key（必填）：网关签发的个人 Key，请求时以 Bearer 方式携带
  apiKey: 'api-key-xxxxxxxx',

  // 趋势图天数（1-15，默认 14）：仅"今日"周期下，趋势图回看的天数
  trendDays: 14,

  // 主题：auto（跟随系统）| light（浅色）| dark（深色），默认 auto
  theme: 'auto',

  // 大数字缩写风格：wan（万 / 亿，默认）| intl（K / M / B）
  numberStyle: 'wan',

  // 自动刷新间隔（分钟，可在页头「自动刷新」下拉里改）：0 = 关闭（默认），可选 120（高）/ 480（低）；
  // 界面只显示高 / 低，不写固定时间 —— 实际间隔按你的账号末两位数字错开（倒数第二位奇数加、偶数减，
  // 倒数第一位是偏移分钟数），再叠 0~60 秒随机；页面在后台时不刷新，切回前台且已超过间隔会在随机延迟后补一次
  autoRefresh: 0,

  // 每日 Credit 限额（可选）：今日用量超出该值，Credit 卡红字提示「已超出」。
  // 留空（null）表示不限；可在网页首次登录或「配置限额」中填写，例如 100。
  dailyCreditLimit: null,

  // 每周 Credit 限额（可选）：本周用量对应额度。
  weeklyCreditLimit: null,

  // 每月 Credit 限额（可选）：本月用量对应额度，同时用于「本月进度条」的月均 pacing，例如 3000。
  monthlyCreditLimit: null,

  // Credit 统计口径（可选，默认 'server'；也可在页面「设置 → Credit 统计口径」里切换）：
  //   'gateway' 网关系数：Credit = Σ Tokens × 网关 /v1/models 发布的 Credit 系数（每次刷新同步，按调价历史分段）。
  //            同一模型各厂商系数不同，用量按「厂商 × 模型」归属到目录路由（如 火山 × glm-5.4 → volcengine/glm-5.4）
  //   'server'  成本价：后端按 Token 类型 × 当日目录价 × 厂商折扣计量，随用量接口下发
  creditBasis: 'server',

  // Credit 系数本地覆盖（可选，仅网关系数口径用到）：用量里的模型 ID 能按「厂商前缀/模型」或裸 ID 在目录里
  // 找到唯一路由时自动取系数；找不到、或用量接口未返回厂商拆分而同名模型有多条厂商路由时，可在
  // 这里按「模型 ID → 路由 ID 或系数」指定，键写「模型明细」表里出现的模型 ID。值支持三种写法：
  //   'volcengine/glm-5.3'             字符串：沿用目录里某条路由/模型的系数与版本历史
  //   1.5                              数字：直接指定当日系数（每百万 Tokens 的 Credit）
  //   { credit: 1.5, history: [{ from: '2026-11-01', credit: 1.2 }] }   系数 + 版本历史
  // 只想改这几项、不想动其他配置时，本文件可以只写这几个键（网关地址 / Key 仍取浏览器里保存的）。
  creditOverrides: {
    // 'glm-5.3': 'volcengine/glm-5.3'
  }
};
