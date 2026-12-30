/**
 * 视图切换、数据编排、手动刷新
 * 视图：#view-onboarding（引导）/ #view-panel（面板）
 * token 口径：req_tokens 含缓存命中（OpenAI 规范），展示拆分为
 *   输入（缓存未命中）= req_tokens - cached_tokens、输入（缓存命中）、输出
 * Credit 口径（配置 creditBasis 二选一，见 CREDIT_BASES）：
 *   gateway 网关系数 —— Σ 逐日 Tokens × 当日生效的网关 Credit 系数 ÷ 百万；系数取自 /v1/models
 *     （每次刷新同步，credit_history 按 [from, 下一条 from) 区间生效），用量按（厂商, 模型）归属到
 *     「厂商/模型」路由（by-model 的 routes / daily-credit 的 groups）；旧后端无厂商拆分时按窗口主力厂商推测
 *   server  成本价 —— by-model 行级 credit 直读（折后单价 × 分类 token，按日生效价分段求和，
 *     价目/折扣不出服务端）；趋势图优先用 daily-credit 的逐日值（与横轴同范围），
 *     旧后端无该端点时回退本月 by-model 的 daily[].credit；行无 credit（旧后端）时回退
 *     逐日分段：每日总 Tokens × 当日生效系数 ÷ 百万，再无历史（旧目录）时回退 总量 × 当前系数
 *   均无返回 null（展示 --）
 */
(function () {
  'use strict';

  var C = window.BRU.config;
  var F = window.BRU.format;
  var API = window.BRU.api;
  var CH = window.BRU.charts;

  // Promise.allSettled 兜底（ES2020 特性，老内核降级为等价实现）
  // 注意: 原生方法必须保持 this=Promise 调用，不能直接解构引用
  var allSettled = Promise.allSettled
    ? function (arr) { return Promise.allSettled(arr); }
    : function (arr) {
    return Promise.all(arr.map(function (p) {
      return p.then(
        function (v) { return { status: 'fulfilled', value: v }; },
        function (e) { return { status: 'rejected', reason: e }; }
      );
    }));
  };

  // 周期语义：今日/本周/本月均为日历对齐（后端按 UTC+8 切分）。
  // KPI 用 summary(window)（含环比 compare）；daily 供趋势图（本周=周一至今、本月=1日至今）；
  // performance 的 hours = 周期起点至今的小时数（向上取整）；今日额外拉 hourly 分时
  function periodParams(key) {
    var now = new Date();
    if (key === 'week') {
      var wd = (now.getDay() + 6) % 7;  // 周一=0 … 周日=6
      return { window: 'week', days: wd + 1, hours: wd * 24 + now.getHours() + 1 };
    }
    if (key === 'month') {
      var dom = now.getDate();
      return { window: 'month', days: dom, hours: (dom - 1) * 24 + now.getHours() + 1 };
    }
    return { window: 'today', days: null, hours: 24 };
  }

  // 后端 compare.window -> 展示文案
  var COMPARE_LABELS = { yesterday: '较昨日', prev_week: '较上周', prev_month: '较上月' };

  var state = {
    cfg: null,              // 生效配置
    consumer: '',           // 网关注入的消费者 ID（/v1/models 回显）
    creditOverrides: {},    // 本地 Credit 系数覆盖（config.js → creditOverrides），见 applyCreditOverrides
    autoAlias: {},          // 裸模型 ID -> 目录条目 的自动解析缓存（唯一后缀匹配），见 autoResolveEntry
    routeAlias: {},         // '模型@厂商' -> 目录条目 的路由解析缓存，见 routeEntry
    catalogById: {},        // 模型 id -> 目录条目（含 creditOverrides 合并后的条目）
    modelCatalog: [],       // 网关可用模型列表 [{id, name, credit, creditHistory}]（已合并本地覆盖；系数仅旧计量回退用）
    creditMap: {},          // 模型 id -> 当前生效 Credit 系数（旧后端回退计量用；null = 未提供）
    creditHistMap: {},      // 模型 id -> [{from, credit}] 系数版本历史（旧后端回退计量用）
    catalogSyncedAt: null,  // 模型目录最近一次成功同步时间（Date，来自缓存或本次请求）
    catalogSort: 'credit-asc', // 可用模型目录排序三态（none / model-asc / model-desc / credit-asc / credit-desc / date-asc / date-desc）
    catalogQuery: '',       // 可用模型目录本地模糊搜索关键词（仅前端过滤，不发请求）
    period: 'today',
    cooldownTimer: null,
    cooldownLeft: 0,
    manualFirstInFlight: false, // 仅手动刷新的首批核心请求在途期间为 true
    consecutiveFails: 0,    // 连续失败次数
    inFlight: false,
    inFlightPeriod: null,
    loadSeq: 0,
    tipDismissed: false,    // 顶部说明横幅本次会话内是否暂隐（仅内存状态，不写入 localStorage）
    tableRows: [],          // 明细表当前数据
    tableQuery: '',         // 明细表本地筛选词
    tableSort: { key: 'total_tokens', dir: -1 },
    expandedModels: {},     // 明细表已展开厂商拆分的模型（model id -> true）；默认全部折叠
    cache: { kpi: null, kpiPeriod: null, trend: null, trendPeriod: null, creditTrend: null, creditTrendPeriod: null, hourly: null, hourlyCredit: null, model: null, modelPeriod: null, provider: null, providerPeriod: null, byModelMonth: undefined } // 主题切换/数字风格/切换周期重建用；byModelMonth: undefined=未取回 / null=取数失败 / []=无调用
  };

  var autoTimer = null;   // 自动刷新定时器（null = 仅手动刷新）
  var lastLoadAt = 0;     // 最近一次 loadAll 的起点时刻（自动刷新到点判断、回前台补刷判断）

  // ---------- 本地缓存（window.BRU.cache）----------
  // 网关 403（Key 超量临时封禁）等异常时回退最近一次成功快照：
  // 目录/.consumer 无 TTL 长期有效；用量快照按 period:endpoint 存储，超 30 天丢弃。
  var CACHE = window.BRU.cache;

  // ---------- DOM 工具 ----------
  function $(id) { return document.getElementById(id); }
  function show(el) { if (el) el.classList.remove('hidden'); }
  function hide(el) { if (el) el.classList.add('hidden'); }

  /** 卡片状态层：loading / empty / error / ready */
  function setCardState(cardEl, st, msg, retryFn) {
    var layer = cardEl.querySelector('.card-state');
    if (!layer) return;
    layer.className = 'card-state state-' + st;
    if (st === 'ready') { layer.innerHTML = ''; hide(layer); return; }
    show(layer);
    if (st === 'loading') {
      layer.innerHTML = '<div class="skeleton"></div><div class="skeleton sk-60"></div><div class="skeleton sk-40"></div>';
    } else if (st === 'empty') {
      layer.innerHTML = '<div class="state-text">该周期暂无调用记录</div>';
    } else if (st === 'error') {
      layer.innerHTML = '';
      var div = document.createElement('div');
      div.className = 'state-text state-error-text';
      div.textContent = msg || '加载失败';
      var btn = document.createElement('button');
      btn.className = 'btn btn-sm';
      btn.textContent = '重试';
      btn.addEventListener('click', retryFn || loadAll);
      layer.appendChild(div);
      layer.appendChild(btn);
    }
  }

  // ---------- 主题 ----------
  var mediaDark = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

  function resolveTheme() {
    var t = (state.cfg && state.cfg.theme) || 'auto';
    if (t === 'auto') {
      // DSH 集成：页面内「自动」优先跟随宿主 DSH 主题；独立打开时回退到系统主题。
      if (window.__BRU_DSH_THEME__ === 'dark' || window.__BRU_DSH_THEME__ === 'light') {
        return window.__BRU_DSH_THEME__;
      }
      return (mediaDark && mediaDark.matches) ? 'dark' : 'light';
    }
    return t;
  }

  function applyTheme(rebuild) {
    document.documentElement.setAttribute('data-theme', resolveTheme());
    // 同步主题切换按钮高亮
    var cur = (state.cfg && state.cfg.theme) || 'auto';
    ['light', 'dark', 'auto'].forEach(function (t) {
      var b = $('theme-' + t);
      if (b) {
        b.classList.toggle('active', t === cur);
        b.setAttribute('aria-pressed', t === cur ? 'true' : 'false');
      }
    });
    if (rebuild) {
      // 主题变化：销毁重建图表，同时重绘目录价格色阶适配深浅背景
      CH.disposeAll();
      renderCachedCharts();
      if (state.modelCatalog && state.modelCatalog.length) renderModelCatalog(state.modelCatalog);
    }
  }

  if (mediaDark && mediaDark.addEventListener) {
    mediaDark.addEventListener('change', function () {
      if ((state.cfg && state.cfg.theme || 'auto') === 'auto') applyTheme(true);
    });
  }

  function setTheme(t) {
    if (!state.cfg) return;
    state.cfg.theme = t;
    var stored = C.readLocal() || {};
    C.saveLocal(Object.assign({}, stored, { theme: t }));
    applyTheme(true);
  }

  // ---------- 视图切换 ----------
  function switchView(name) {
    if (name === 'panel') { hide($('view-onboarding')); show($('view-panel')); }
    else { hide($('view-panel')); show($('view-onboarding')); }
  }

  /** 401：整页退回引导视图并红字提示 */
  function backToOnboarding(msg) {
    // DSH 集成：401 时保留已填写的网关地址与 Key，避免用户重新输入全部配置。
    // 独立页面保持原有行为（不预填，由用户重新输入）。
    if (typeof window.__BRU_PERSIST__ === 'function' && state.cfg) {
      if ($('onboard-url')) $('onboard-url').value = state.cfg.gatewayBaseUrl || '';
      if ($('onboard-key')) $('onboard-key').value = state.cfg.apiKey || '';
    }
    switchView('onboarding');
    var err = $('onboard-error');
    err.textContent = msg;
    show(err);
  }

  // ---------- KPI 渲染 ----------
  /** 环比徽章：升红降绿（A 股风格），无基准时留空 */
  function setDelta(id, change, label) {
    var el = $(id);
    if (!change) { el.textContent = ''; el.className = 'kpi-delta'; return; }
    var arrow = change.dir > 0 ? '▲' : (change.dir < 0 ? '▼' : '—');
    el.textContent = arrow + ' ' + change.text + ' ' + label;
    el.className = 'kpi-delta ' + (change.dir > 0 ? 'delta-up' : (change.dir < 0 ? 'delta-down' : 'delta-flat'));
  }

  function renderKpis(kpi) {
    var prevKpi = (state.cache.kpi && state.cache.kpiPeriod === state.period) ? state.cache.kpi : null;
    state.cache.kpi = Object.assign({}, kpi, {
      ttftMs: kpi.ttftMs !== undefined ? kpi.ttftMs : (prevKpi ? prevKpi.ttftMs : undefined)
    });
    state.cache.kpiPeriod = state.period;
    $('kpi-requests').textContent = F.fullNumber(kpi.requestCount);
    $('kpi-total-tokens').textContent = F.abbrev(kpi.totalTokens, state.cfg.numberStyle);
    $('kpi-uncached-tokens').textContent = F.abbrev(kpi.uncachedTokens, state.cfg.numberStyle);
    $('kpi-cached-tokens').textContent = F.abbrev(kpi.cachedTokens, state.cfg.numberStyle);
    $('kpi-rsp-tokens').textContent = F.abbrev(kpi.rspTokens, state.cfg.numberStyle);
    $('kpi-cache-rate').textContent = kpi.cacheRateText;
    if (kpi.ttftMs !== undefined) $('kpi-ttft').textContent = F.latency(kpi.ttftMs);
    // 悬停显示完整值
    $('kpi-total-tokens').title = F.fullNumber(kpi.totalTokens);
    $('kpi-uncached-tokens').title = F.fullNumber(kpi.uncachedTokens);
    $('kpi-cached-tokens').title = F.fullNumber(kpi.cachedTokens);
    $('kpi-rsp-tokens').title = F.fullNumber(kpi.rspTokens);
    // 环比徽章（基准 = 上一等长周期）
    var cmp = kpi.compare, label = kpi.compareLabel;
    setDelta('kpi-requests-delta', cmp && F.pctChange(kpi.requestCount, cmp.request_count), label);
    setDelta('kpi-total-delta', cmp && F.pctChange(kpi.totalTokens, (cmp.req_tokens || 0) + (cmp.rsp_tokens || 0)), label);
    setDelta('kpi-uncached-delta', cmp && F.pctChange(kpi.uncachedTokens, Math.max(cmp.req_tokens - cmp.cached_tokens, 0)), label);
    setDelta('kpi-cached-delta', cmp && F.pctChange(kpi.cachedTokens, cmp.cached_tokens), label);
    setDelta('kpi-rsp-delta', cmp && F.pctChange(kpi.rspTokens, cmp.rsp_tokens), label);
    setDelta('kpi-cache-rate-delta',
      cmp && cmp.req_tokens > 0 && kpi.cacheHitRate !== null
        ? F.ppChange(kpi.cacheHitRate, cmp.cached_tokens / cmp.req_tokens) : null, label);
  }

  // ---------- Credit 统计口径 ----------
  // 两种口径并存，由配置 creditBasis 选择（'gateway' | 'server'），可在设置抽屉切换：
  //   gateway 网关系数：Credit = Σ Tokens × 网关发布的 Credit 系数（/v1/models，每次刷新同步，
  //            按生效日历史分段）。同一模型各厂商的系数不同，用量必须按（厂商, 模型）归属到
  //            目录路由后再取系数，如 火山 × glm-5.4 -> volcengine/glm-5.4，智谱 × glm-5.4 -> zhipu/glm-5.4。
  //   server  成本价：后端按 token 类型 × 当日目录价 × 厂商折扣计量，随 by-model 行级 credit 下发。
  var CREDIT_BASES = {
    gateway: {
      name: '网关系数',
      desc: 'Σ 逐日（Tokens × 当日生效的网关 Credit 系数）÷ 1,000,000；系数来自 /v1/models（每次刷新同步，含调价历史）'
    },
    server: {
      name: '成本价',
      desc: '服务端按日生效价目与折扣计量：Σ 逐日（未命中×输入价 + 命中×缓存价 + 输出×输出价），单价单位 Credit/百万 Tokens'
    }
  };
  // VMP provider label（中文厂商名）-> 网关模型目录里的路由前缀
  var PROVIDER_PREFIX = {
    '火山': 'volcengine', '智谱': 'zhipu', '百炼': 'dashscope',
    '腾讯': 'tencent', '百度': 'baidu', '月之暗面': 'moonshot', '稀宇': 'minimax'
  };

  function creditBasis() {
    return (state.cfg && state.cfg.creditBasis) === 'gateway' ? 'gateway' : 'server';
  }

  /** 某天 (YYYY-MM-DD) 生效的系数：版本历史最后一条 from <= 当天；无历史回退当前系数 */
  function historyCreditOn(hist, dateStr, fallback) {
    if (hist && hist.length && dateStr) {
      var v = null;  // 日期早于首条历史（如 08-01 前）= 无生效系数，当天不计
      for (var i = 0; i < hist.length; i++) {
        if (hist[i].from <= dateStr) v = hist[i].credit; else break;
      }
      return v;
    }
    return (fallback === null || fallback === undefined) ? null : fallback;
  }

  /**
   * 裸模型 ID -> 目录条目的自动解析（带缓存）：
   * 网关 /v1/models 新模型多登记为 '供应商/模型'（如 zhipu/glm-5.4），而用量日志（by-model）报的是
   * 请求用的裸 ID（如 glm-5.4），精确匹配会落空、用量被当成"缺系数"。这里按后缀 '/' + 裸 ID 匹配目录：
   * 命中唯一条目 → 自动沿用它的系数与版本历史；命中多个（同名模型有多个供应商路由，系数不同）→
   * 返回 null 交由告警列出让用户选；目录里有裸 ID 本体时精确匹配优先。
   */
  function autoResolveEntry(modelId) {
    var m = state.autoAlias[modelId];
    if (m !== undefined) return m;  // 已缓存（条目或 null）
    var cat = state.modelCatalog || [], cands = [];
    for (var i = 0; i < cat.length; i++) {
      var e = cat[i];
      if (!e || !e.id) continue;
      if (e.id === modelId) { cands = [e]; break; }  // 精确匹配优先，不再找后缀
      if (e.id.slice(-(modelId.length + 1)) === '/' + modelId) cands.push(e);
    }
    m = cands.length === 1 ? cands[0] : null;
    state.autoAlias[modelId] = m;
    return m;
  }

  /** 裸 ID 在目录里的候选条目（精确 + 后缀），用于告警里提示可指定哪些路由 */
  function aliasCandidates(modelId) {
    var cat = state.modelCatalog || [], out = [];
    for (var i = 0; i < cat.length; i++) {
      var e = cat[i];
      if (e && e.id && (e.id === modelId || e.id.slice(-(modelId.length + 1)) === '/' + modelId)) out.push(e.id);
    }
    return out;
  }

  /** 某天 (YYYY-MM-DD) 某模型生效的系数：目录精确/唯一后缀匹配 + creditOverrides 覆盖后的结果 */
  function creditOn(modelId, dateStr) {
    var v = historyCreditOn(state.creditHistMap[modelId], dateStr, state.creditMap[modelId]);
    if (v !== null) return v;
    var entry = autoResolveEntry(modelId);  // 裸 ID -> '供应商/ID' 唯一路由
    if (entry) {
      v = historyCreditOn(entry.creditHistory, dateStr, entry.credit);
      if (v !== null) return v;
    }
    return null;
  }

  /**
   * (厂商, 模型) -> 目录条目（带缓存）。优先级：
   *   1) creditOverrides 显式指定的裸模型条目（用户明确指定，优先于厂商前缀推测）；
   *   2) 「厂商前缀/模型」精确路由（火山 × glm-5.4 -> volcengine/glm-5.4）；
   *   3) 目录里的裸模型条目（登记为「自动(多家)」的模型）；
   *   4) 唯一后缀匹配（兜底）。都找不到返回 null —— 该 厂商 × 模型 没有系数。
   */
  function routeEntry(modelId, provider) {
    var key = modelId + '@' + (provider || '');
    if (Object.prototype.hasOwnProperty.call(state.routeAlias, key)) return state.routeAlias[key];
    var byId = state.catalogById || {}, found = null, prefix = PROVIDER_PREFIX[provider], own = byId[modelId];
    if (own && own.localOverride) found = own;
    if (!found && prefix && byId[prefix + '/' + modelId]) found = byId[prefix + '/' + modelId];
    if (!found && own) found = own;
    if (!found) found = autoResolveEntry(modelId);
    state.routeAlias[key] = found;
    return found;
  }

  /** 某天某（厂商, 模型）生效的网关系数；无系数返回 null */
  function routeCreditOn(modelId, provider, dateStr) {
    var entry = routeEntry(modelId, provider);
    return entry ? historyCreditOn(entry.creditHistory, dateStr, entry.credit) : null;
  }

  /** 目录条目是否就是该（厂商, 模型）的精确归属：裸模型条目（系数与厂商无关）或「厂商前缀/模型」路由；
   *  creditOverrides 指定的别名条目（localOverride 为字符串）代表另一条路由，不算精确 */
  function routeIsExact(modelId, provider, entry) {
    if (!entry) return false;
    if (typeof entry.localOverride === 'string') return false;
    var prefix = PROVIDER_PREFIX[provider];
    return entry.id === modelId || (!!prefix && entry.id === prefix + '/' + modelId);
  }

  /** 当前窗口流量最大的厂商（by-provider）。用量接口未下发厂商拆分时，用它推测多路由模型的归属 */
  function dominantProvider() {
    var best = null, bestTokens = 0;
    (state.cache.provider || []).forEach(function (p) {
      var tk = p.total_tokens || 0;
      if (tk > bestTokens) { bestTokens = tk; best = p.provider; }
    });
    return best;
  }

  /** 成本价口径（或旧后端的目录系数回退）：单行 by-model 的 Credit，算不出返回 null */
  function serverRowCredit(r) {
    if (typeof r.credit === 'number') return r.credit;
    if (r.credit === null) return null;
    var i, c, sum = 0, has = false;
    if (r.daily && r.daily.length) {
      for (i = 0; i < r.daily.length; i++) {
        c = creditOn(r.model, r.daily[i].date);
        if (c !== null) { has = true; sum += (r.daily[i].total_tokens || 0) * c / 1e6; }
      }
      return has ? sum : null;
    }
    c = creditOn(r.model, null);
    return c !== null ? (r.total_tokens || 0) * c / 1e6 : null;
  }

  /** 旧后端系数回退（本地估算）统一提示文案：数值旁「估」标记与各卡片的 title 共用 */
  var EST_TIP = '服务端未返回 Credit（接口未下发该字段，可能是服务端计算超时 / 上游不可用 / 旧版本后端），' +
    '当前数值为本地按展示系数估算：总 Tokens × 当日生效 Credit 系数 ÷ 1,000,000，非真实计费，仅供参考';

  /** 该行 Credit 是否来自旧后端系数回退估算（r.credit 字段缺失、只能用目录展示系数算出来） */
  function creditEstimated(r) {
    if (typeof r.credit === 'number' || r.credit === null) return false;
    return modelCreditUsage(r) !== null;
  }

  /**
   * 网关系数口径：单行 by-model 的统计。
   *   sum     已计价部分的 Credit；missing 算不出系数的用量 [{id, provider, tokens}]（不在 sum 里，必须提示）；
   *   approx  归属为近似的说明（字符串数组，空数组 = 全部精确归属）。两种情形：
   *            a) 用量接口返回 routes（按厂商的逐日拆分）时逐厂商归属，但某 厂商×模型 在目录里没有对应路由，
   *               退而套用该模型唯一可用的路由；
   *            b) 旧后端没有 routes，整行按窗口主力厂商归属，多路由模型的结果只是近似。
   */
  function gatewayRowStat(r) {
    var sum = 0, has = false, missingMap = {}, approx = [];
    var routes = r.routes && r.routes.length ? r.routes : null;
    function add(tokens, provider, date) {
      var entry = routeEntry(r.model, provider);
      var c = entry ? historyCreditOn(entry.creditHistory, date, entry.credit) : null;
      if (c !== null) {
        has = true;
        sum += tokens * c / 1e6;
        if (tokens > 0 && !routeIsExact(r.model, provider, entry)) {
          var note = r.model + (provider ? '（' + provider + '）' : '') + ' → ' + entry.id;
          if (approx.indexOf(note) < 0) approx.push(note);
        }
      } else if (tokens > 0) {
        // 按 (模型, 厂商) 合并缺系数的 Tokens：跨多天缺系数只记一条，不能把天数当成模型数
        var key = r.model + '\u0000' + (provider || '');
        if (missingMap[key]) missingMap[key].tokens += tokens;
        else missingMap[key] = { id: r.model, provider: provider || null, tokens: tokens };
      }
    }
    if (routes) {
      routes.forEach(function (rt) {
        (rt.daily || []).forEach(function (d) { add(d.total_tokens || 0, rt.provider, d.date); });
      });
    } else {
      var provider = dominantProvider(), days = r.daily || [];
      if (days.length) days.forEach(function (d) { add(d.total_tokens || 0, provider, d.date); });
      else add(r.total_tokens || 0, provider, null);
      // 厂商本身是推测的：多路由模型即使套上了主力厂商的路由，也只算近似
      if (approx.length === 0 && (r.total_tokens || 0) > 0 && aliasCandidates(r.model).length > 1) approx.push(r.model);
    }
    var missing = Object.keys(missingMap).map(function (k) { return missingMap[k]; });
    return { sum: has ? sum : null, missing: missing, approx: approx };
  }

  /** 缺失计量的模型数（按模型 ID 去重；一个模型可有多个厂商各缺一条） */
  function missingModelCount(missing) {
    var ids = {};
    (missing || []).forEach(function (m) { ids[m.id] = true; });
    return Object.keys(ids).length;
  }

  /** 单行 by-model 在指定口径下的统计：{sum, missing, approx} */
  function rowCreditStat(r, basis) {
    if (basis === 'gateway') return gatewayRowStat(r);
    var v = serverRowCredit(r), missing = [];
    if (v === null && (r.total_tokens || 0) > 0) {
      missing.push({ id: r.model, provider: null, tokens: r.total_tokens || 0, serverNull: r.credit === null });
    }
    return { sum: v, missing: missing, approx: [] };
  }

  /** 单行 by-model 在当前口径下的 Credit 用量；算不出返回 null（展示 --） */
  function modelCreditUsage(r) {
    return rowCreditStat(r, creditBasis()).sum;
  }

  /**
   * 单条 route（某模型下的单个厂商）在当前口径下的 Credit 合计；算不出返回 null（展示 --）。
   *   成本价口径：后端 routes[].credit 已按厂商逐日分段算好，直接用；
   *   网关系数口径：按该 (模型, 厂商) 路由逐日生效系数计量，与 gatewayRowStat 同一套归属逻辑。
   * 只给合计，不提供输入/缓存/输出三类分项。
   */
  function routeCreditStat(r, rt) {
    if (creditBasis() !== 'gateway') return typeof rt.credit === 'number' ? rt.credit : null;
    var sum = 0, has = false;
    (rt.daily || []).forEach(function (d) {
      var c = routeCreditOn(r.model, rt.provider, d.date);
      if (c !== null) { has = true; sum += (d.total_tokens || 0) * c / 1e6; }
    });
    return has ? sum : null;
  }

  /**
   * 列表内 Credit 统计（当前分页 / 本月两个窗口共用）：
   *   sum     已计价部分之和（无任何可计价用量 = null，展示 --）
   *   missing 有用量但算不出计量的部分（口径相关：网关系数缺 /v1/models 系数，或成本价缺价目/折扣）。
   *           这部分不在 sum 里，必须提示用户，否则合计会"悄悄偏低"
   *   approx  网关系数口径下归属为近似的说明（成本价口径恒为空数组）
   */
  function creditStats(list, basis) {
    basis = basis || creditBasis();
    var sum = 0, has = false, missing = [], approx = [], estimated = [];
    (list || []).forEach(function (r) {
      var st = rowCreditStat(r, basis);
      if (st.sum !== null) { has = true; sum += st.sum; }
      missing = missing.concat(st.missing);
      st.approx.forEach(function (a) { if (approx.indexOf(a) < 0) approx.push(a); });
      // 成本价口径下, 行无 credit 字段、只能靠目录展示系数估算出来的模型 (数值旁标「估」并提示非真实计费)
      if (basis === 'server' && typeof r.credit !== 'number' && r.credit !== null && st.sum !== null) {
        estimated.push(r.model);
      }
    });
    return { sum: has ? sum : null, missing: missing, approx: approx, basis: basis, estimated: estimated };
  }

  /** 网关系数口径下「归属为近似」的用户可读说明（用于提示与悬停） */
  function approxText(list, approx) {
    var noRoutes = (list || []).some(function (r) { return (r.total_tokens || 0) > 0 && !(r.routes && r.routes.length); });
    var parts = [];
    if (noRoutes) {
      parts.push('用量接口未返回厂商拆分，多路由模型按当前窗口流量最大的厂商（' + (dominantProvider() || '未知') + '）推测归属');
    }
    if (approx.some(function (a) { return a.indexOf(' → ') > 0; })) {
      parts.push('部分 厂商×模型 在 /v1/models 里没有对应路由，按该模型唯一可用的路由计入：' +
        approx.filter(function (a) { return a.indexOf(' → ') > 0; }).join('，'));
    }
    return parts.join('；') || '厂商归属为推测';
  }

  /**
   * daily-credit / hourly-credit 的单个时间桶在当前口径下的 Credit（算不出返回 null）。
   * 网关系数口径用桶内的 厂商×模型 Tokens 拆分（groups）逐路由取系数；旧后端的桶没有 groups，返回 null。
   */
  function seriesCredit(entry, dateStr) {
    if (!entry) return null;
    if (creditBasis() !== 'gateway') return typeof entry.credit === 'number' ? entry.credit : null;
    var groups = entry.groups;
    if (!groups || !groups.length) return null;
    var sum = 0, has = false;
    groups.forEach(function (g) {
      var c = routeCreditOn(g.model, g.provider, dateStr);
      if (c !== null) { has = true; sum += (g.tokens || 0) * c / 1e6; }
    });
    return has ? sum : null;
  }

  /** 秒级时间戳 -> UTC+8 日期 'YYYY-MM-DD'（hourly 桶取当日生效系数用；与后端日切口径一致，不随浏览器时区漂移）。
   *  时钟字符串（测试桩 / 老缓存）也能解析；无法解析返回 null */
  function dateOfTs(ts) {
    if (typeof ts === 'number' && isFinite(ts)) return new Date((ts + 8 * 3600) * 1000).toISOString().slice(0, 10);
    if (typeof ts === 'string' && ts) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(ts)) return ts;
      // 无时区的 'YYYY-MM-DD HH:MM[:SS]' 视为 UTC+8 本地时间（只影响测试桩 / 老缓存）
      var bare = ts.match(/^(\d{4}-\d{2}-\d{2})[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/);
      if (bare) return bare[1];
      var t = Date.parse(ts);
      return isNaN(t) ? null : new Date(t + 8 * 3600 * 1000).toISOString().slice(0, 10);
    }
    var d = new Date(ts);
    return isFinite(d.getTime()) ? new Date(d.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10) : null;
  }

  /**
   * 本月 by-model 逐日 Credit 聚合：date -> Credit 合计（趋势图 Credit 折线数据源）。
   * 1) 新后端：daily[].credit 为服务端按当日生效价目/折扣算好的值，直接累加；
   * 2) daily[].credit === null：服务端明确该日无价目/折扣，断线且不回退旧系数；
   * 3) 行有窗口 credit 但逐日字段缺失（旧缓存）：按当日 tokens 占比分摊，保证每日合计 = 窗口 credit；
   * 4) 旧后端（行无 credit）：当日总 Tokens × 当日生效系数 ÷ 百万（与 modelCreditUsage 回退一致）。
   */
  /** 最近一次 buildDailyCreditMap 是否含旧后端系数回退估算（供趋势图提示用） */
  var dailyCreditEstimated = { any: false, models: [] };

  function buildDailyCreditMap(list) {
    if (creditBasis() === 'gateway') return gatewayDailyMap(list);
    var byDate = {};
    dailyCreditEstimated = { any: false, models: [] };
    (list || []).forEach(function (r) {
      var days = r.daily || [];
      if (!days.length) return;
      var dayTotal = 0;
      days.forEach(function (d) { dayTotal += (d.total_tokens || 0); });
      var hasServerDaily = days.some(function (d) { return typeof d.credit === 'number'; });
      days.forEach(function (d) {
        var v = null;
        if (typeof d.credit === 'number') {
          v = d.credit;
        } else if (d.credit === null) {
          v = null;
        } else if (typeof r.credit === 'number' && !hasServerDaily) {
          v = dayTotal > 0 ? r.credit * (d.total_tokens || 0) / dayTotal : null;
        } else if (r.credit === null) {
          v = null;  // 新后端明确「价目/折扣缺失」：不回退目录系数
        } else if (!hasServerDaily) {
          var c = creditOn(r.model, d.date);
          v = c !== null ? (d.total_tokens || 0) * c / 1e6 : null;
          if (v !== null && dailyCreditEstimated.models.indexOf(r.model) < 0) {
            dailyCreditEstimated.any = true;
            dailyCreditEstimated.models.push(r.model);
          }
        }
        if (v !== null) byDate[d.date] = (byDate[d.date] || 0) + v;
      });
    });
    return byDate;
  }

  /** 网关系数口径：本月 by-model 的逐日 Credit（趋势图回退数据源），归属规则同 gatewayRowStat */
  function gatewayDailyMap(list) {
    var byDate = {}, provider = dominantProvider();
    (list || []).forEach(function (r) {
      var routes = r.routes && r.routes.length ? r.routes : null;
      var cells = [];
      if (routes) {
        routes.forEach(function (rt) {
          (rt.daily || []).forEach(function (d) { cells.push([d.date, d.total_tokens || 0, rt.provider]); });
        });
      } else {
        (r.daily || []).forEach(function (d) { cells.push([d.date, d.total_tokens || 0, provider]); });
      }
      cells.forEach(function (cell) {
        var c = routeCreditOn(r.model, cell[2], cell[0]);
        if (c !== null) byDate[cell[0]] = (byDate[cell[0]] || 0) + cell[1] * c / 1e6;
      });
    });
    return byDate;
  }

  /** 归一化限额配置：空/非法/负数 -> null（未配置） */
  function toNum(v) {
    if (v === undefined || v === null || v === '') return null;
    var n = Number(v);
    return (!isFinite(n) || n < 0) ? null : n;
  }

  /** 限额紧凑显示：整数不带小数点，其余最多 2 位小数（如 500 -> "500"、0.5 -> "0.5"） */
  function compactCredit(v) {
    var n = Number(v);
    if (!isFinite(n)) return '';
    return n.toFixed(2).replace(/\.?0+$/, '');
  }

  var LIMIT_LABELS = { today: '每日限额', week: '每周限额', month: '每月限额' };
  var LIMIT_KEYS = { today: 'dailyCreditLimit', week: 'weeklyCreditLimit', month: 'monthlyCreditLimit' };

  /** 当前分页对应的 Credit 限额（未配置返回 null） */
  function periodLimit() {
    return toNum((state.cfg || {})[LIMIT_KEYS[state.period]]);
  }

  /** Credit 用量卡：按当前口径统计；并列给出另一口径的合计，计量缺失时告警、无任何可计价用量时降级 -- */
  function renderCreditKpi(list) {
    var basis = creditBasis(), other = basis === 'gateway' ? 'server' : 'gateway';
    var st = creditStats(list, basis), sum = st.sum;
    var el = $('kpi-credit');
    var valText = sum === null ? '--' : F.credit(sum);
    var limit = periodLimit();
    var est = st.estimated.length > 0;
    var estBadge = est ? '<span class="credit-est" title="' + EST_TIP + '">估</span>' : '';
    if (sum !== null && limit !== null) {
      el.innerHTML = valText + estBadge + '<span class="kpi-credit-limit">/' + compactCredit(limit) + '</span>';
    } else {
      el.innerHTML = valText + estBadge;
    }
    // 卡片标题标明当前口径；副行并列另一口径的合计（两套计价规则不同，数字不同是正常的）
    var label = $('kpi-credit-label');
    if (label) label.textContent = 'Credit 用量 · ' + CREDIT_BASES[basis].name;
    var altSt = creditStats(list, other);
    var approx = st.approx.length > 0;
    var alt = $('kpi-credit-alt'), notes = [];
    if (alt) {
      if (altSt.sum !== null) notes.push(CREDIT_BASES[other].name + '口径 ' + F.credit(altSt.sum));
      if (approx) notes.push('厂商归属为近似');
      alt.textContent = notes.join(' · ');
      alt.className = 'kpi-alt' + (approx ? ' kpi-alt-warn' : '');
    }
    var tips = [];
    if (sum === null) {
      tips.push(basis === 'gateway'
        ? '无法按网关系数计量：网关模型目录（/v1/models）里没有这些模型的 Credit 系数'
        : '后端未提供计量数据（价目缺失且目录无系数）');
    } else if (basis === 'server') {
      // 口径说明按实际数据源区分：全部行都有服务端 credit = 服务端计量；否则是旧后端系数回退（估算）
      var serverPriced = list.length > 0 && list.every(function (r) { return typeof r.credit === 'number'; });
      tips.push(serverPriced ? CREDIT_BASES.server.desc
        : '旧后端回退口径：Σ 逐日（模型总Tokens × 当日生效 Credit 系数）÷ 1,000,000（估算）');
    } else {
      tips.push(CREDIT_BASES.gateway.desc);
    }
    if (altSt.sum !== null) {
      tips.push('对照 · ' + CREDIT_BASES[other].name + '口径合计 ' + F.credit(altSt.sum) +
                '：' + CREDIT_BASES[other].desc);
    }
    if (approx) {
      tips.push('厂商归属：' + approxText(list, st.approx) + '；可在 config.js 的 creditOverrides 指定路由');
    }
    if (est) tips.push(EST_TIP);
    el.title = tips.join('\n');
    renderCreditWarn(st.missing, st.estimated);
    renderCreditRemain(sum);
  }

  /**
   * Credit 卡告警子行：两件事——① 服务端没返回 Credit、当前为本地估算；② 有用量但算不出计量的部分（不在合计里）。
   * 悬停列出原因与可选路由；两者都没有时不占位。
   */
  function renderCreditWarn(missing, estimated) {
    var box = $('kpi-credit-warn');
    if (!box) return;
    box.className = 'kpi-warn';
    var hasEst = estimated && estimated.length;
    var hasMissing = missing && missing.length;
    if (!hasEst && !hasMissing) { box.textContent = ''; box.title = ''; return; }
    var texts = [], tips = [];
    if (hasEst) {
      texts.push('⚠ 服务端未返回 Credit（可能计算超时或接口未下发），当前为本地按展示系数估算');
      tips.push(EST_TIP + '\n涉及模型：' + estimated.join('、'));
    }
    if (hasMissing) {
      texts.push('⚠ ' + missingModelCount(missing) + ' 个模型缺 Credit 计量数据，用量未计入');
      tips.push('以下用量没计入上方合计：\n' + missing.map(function (m) {
        if (m.serverNull) return '· ' + m.id + ' —— 服务端未提供该模型的价目/折扣，无法计量';
        var cands = aliasCandidates(m.id), who = m.provider ? '（厂商 ' + m.provider + '）' : '';
        var amount = ((m.tokens || 0) / 1e6).toFixed(2) + 'M Tokens';
        if (cands.length > 1) {
          return '· ' + m.id + who + ' ' + amount + ' —— 目录里有 ' + cands.length + ' 条路由（' + cands.join('、') +
            '），无法确定归属；可在 config.js 的 creditOverrides 指定，如 "' + m.id + '": "' + cands[0] + '"';
        }
        return '· ' + m.id + who + ' ' + amount + ' —— 模型目录（/v1/models）里没有它的 Credit 系数';
      }).join('\n'));
    }
    box.textContent = texts.join('；');
    box.title = tips.join('\n\n');
  }

  /** by-model 取数失败时 Credit 卡的落点：不能停在「…」，也不能沿用上一周期的旧值 */
  function setCreditUnavailable(msg) {
    var el = $('kpi-credit');
    if (!el) return;
    el.textContent = '--';
    el.classList.remove('kpi-loading');
    el.title = msg;
    var alt = $('kpi-credit-alt');
    if (alt) { alt.textContent = ''; alt.className = 'kpi-alt'; }
    renderCreditWarn([]);
    renderCreditRemain(null);
  }

  /** Credit 卡剩余额度子行：按分页匹配 每日/每周/每月限额，未超过绿、超过红 */
  function renderCreditRemain(used) {
    var box = $('kpi-credit-remain');
    if (!box) return;
    var limit = periodLimit();
    var label = LIMIT_LABELS[state.period] || '限额';
    box.className = 'kpi-remain';
    if (limit === null || used === null) { box.textContent = ''; return; }
    var diff = limit - used;
    if (diff >= 0) {
      box.textContent = '离' + label + '还差 ' + F.credit(diff);
      box.className = 'kpi-remain kpi-remain-ok';
    } else {
      box.textContent = '已超出' + label + ' ' + F.credit(-diff);
      box.className = 'kpi-remain kpi-remain-over';
    }
  }

  /**
   * 读取最新的月度模型快照：月视图与非月视图统一写 month:byModel，
   * 历史遗留键 month:byModelMonth 只读兼容（按 at 取较新者，避免两份月缓存不同步）
   */
  function readLatestMonthByModel(base) {
    var a = CACHE.readUsage(base, 'month', 'byModel');
    var b = CACHE.readUsage(base, 'month', 'byModelMonth');
    if (a && b) return b.at > a.at ? b : a;
    return a || b || null;
  }

  function sumTokens(list) {
    var total = 0;
    (list || []).forEach(function (r) { total += (r.total_tokens || 0); });
    return total;
  }

  /** 列表内累计已命中缓存输入 Tokens，用于识别 req_cached_tokens 补齐修正 */
  function sumCachedTokens(list) {
    var total = 0;
    (list || []).forEach(function (r) { total += (r.cached_tokens || 0); });
    return total;
  }

  function sumSummaryTokens(d) {
    return d ? ((d.req_tokens || 0) + (d.rsp_tokens || 0)) : 0;
  }

  /** 当前周（周一至今）是否完全落在当前自然月内 */
  function isWeekWithinCurrentMonth(d) {
    d = d || new Date();
    var wd = (d.getDay() + 6) % 7;
    return d.getDate() > wd;
  }

  /** 读取同一本地日历日内有效且未跨天的周期快照（跨天旧缓存绝不参与对比） */
  function readSameDaySnap(base, period, endpoint, now) {
    now = now || new Date();
    var todayStr = F.todayStr(now);
    var snap = (period === 'month' && endpoint === 'byModel')
      ? readLatestMonthByModel(base)
      : CACHE.readUsage(base, period, endpoint);
    if (!snap || !snap.data) return null;
    if (F.todayStr(new Date(snap.at)) !== todayStr) return null;
    if (snap.data.date && snap.data.date !== todayStr) return null;
    return snap;
  }

  function subsetPeriodsFor(targetPeriod, now) {
    now = now || new Date();
    if (targetPeriod === 'week') return ['today'];
    if (targetPeriod === 'month') return isWeekWithinCurrentMonth(now) ? ['week', 'today'] : ['today'];
    return [];
  }

  /** 检测当前汇总 KPI 是否落后于同日有效子周期（today <= week, today <= month, 同月 week <= month） */
  function isSummaryBehindSubsets(sumData, period, base, now) {
    if (!sumData || period === 'today') return false;
    var curTot = sumSummaryTokens(sumData);
    var curReq = sumData.request_count || 0;
    return subsetPeriodsFor(period, now).some(function (subP) {
      var snap = readSameDaySnap(base, subP, 'summary', now);
      if (!snap || !snap.data || !snap.data.data) return false;
      var sd = snap.data.data;
      return sumSummaryTokens(sd) > curTot || (sd.request_count || 0) > curReq;
    });
  }

  /** 检测当前 by-model 列表是否落后于同日有效子周期 */
  function isByModelBehindSubsets(list, period, base, now) {
    if (!Array.isArray(list) || period === 'today') return false;
    var curTok = sumTokens(list);
    return subsetPeriodsFor(period, now).some(function (subP) {
      var snap = readSameDaySnap(base, subP, 'byModel', now);
      if (!snap || !snap.data) return false;
      return sumTokens(snap.data.data || []) > curTok;
    });
  }

  /** 检测月度配额条数据是否落后于当前视图或同日今日视图 */
  function isMonthBehindCurrent(monthList, curList, curPeriod, base, now) {
    if (!Array.isArray(monthList)) return false;
    var mTok = sumTokens(monthList);
    if (curList && (curPeriod === 'today' || (curPeriod === 'week' && isWeekWithinCurrentMonth(now)))) {
      if (sumTokens(curList) > mTok) return true;
    }
    var todaySnap = readSameDaySnap(base, 'today', 'byModel', now);
    if (todaySnap && todaySnap.data && sumTokens(todaySnap.data.data || []) > mTok) return true;
    if (isWeekWithinCurrentMonth(now)) {
      var weekSnap = readSameDaySnap(base, 'week', 'byModel', now);
      if (weekSnap && weekSnap.data && sumTokens(weekSnap.data.data || []) > mTok) return true;
    }
    return false;
  }

  /** 仅汇总服务端返回的数字 credit（忽略本地 overrides 回退），用于同日回退比对 */
  function sumServerCredit(list) {
    var sum = 0, has = false;
    (list || []).forEach(function (r) {
      if (r && typeof r.credit === 'number' && isFinite(r.credit)) {
        has = true;
        sum += r.credit;
      }
    });
    return has ? sum : null;
  }

  /** 判断同日 summary 新响应是否比同日已有缓存快照更旧 / 出现倒退 */
  function isSummaryRegressed(nextPayload, prevSnap, allowDowngrade) {
    if (!nextPayload || !nextPayload.data || !prevSnap || !prevSnap.data || !prevSnap.data.data) return false;
    var prev = prevSnap.data;
    if (nextPayload.consumer && prev.consumer && nextPayload.consumer !== prev.consumer) return false;
    if (acceptsFreshDowngrade(nextPayload, prevSnap, allowDowngrade)) return false;
    if (typeof nextPayload.as_of === 'number' && typeof prev.as_of === 'number' && nextPayload.as_of < prev.as_of) {
      return true;
    }
    var nextTok = sumSummaryTokens(nextPayload.data);
    var prevTok = sumSummaryTokens(prev.data);
    var nextReq = nextPayload.data.request_count || 0;
    var prevReq = prev.data.request_count || 0;
    if (nextPayload.warning === 'data_stale' && prev.warning !== 'data_stale' &&
        nextTok <= prevTok && nextReq <= prevReq) {
      return true;
    }
    return nextTok < prevTok || nextReq < prevReq;
  }

  /**
   * 手动刷新 (fresh=1) 时是否允许接受同日下修:
   * 仅当响应不是 data_stale、且服务端评估时刻不早于本地同日快照时放行 —— 后端冷却期命中旧缓存或
   * 旧实例的响应评估时刻更旧, 仍按回退处理; 指标写入错位造成的虚高被后续聚合修正时,
   * 不能把真实下修一直掩盖到次日。
   */
  function acceptsFreshDowngrade(nextPayload, prevSnap, allowDowngrade) {
    if (!allowDowngrade) return false;
    if (!nextPayload || nextPayload.warning === 'data_stale') return false;
    if (!prevSnap || !prevSnap.data) return false;
    var nextAsOf = nextPayload.as_of, prevAsOf = prevSnap.data.as_of;
    if (typeof nextAsOf !== 'number' || typeof prevAsOf !== 'number') return false;
    return nextAsOf >= prevAsOf;
  }

  /** 判断同日 by-model 新响应是否比同日已有缓存快照更旧 / 出现倒退 */
  function isByModelRegressed(nextPayload, prevSnap, allowDowngrade) {
    if (!nextPayload || !Array.isArray(nextPayload.data) || !prevSnap || !prevSnap.data || !Array.isArray(prevSnap.data.data)) {
      return false;
    }
    if (acceptsFreshDowngrade(nextPayload, prevSnap, allowDowngrade)) return false;
    var prev = prevSnap.data;
    if (typeof nextPayload.as_of === 'number' && typeof prev.as_of === 'number' && nextPayload.as_of < prev.as_of) {
      return true;
    }
    var nextTok = sumTokens(nextPayload.data);
    var prevTok = sumTokens(prev.data);
    if (nextPayload.warning === 'data_stale' && prev.warning !== 'data_stale' && nextTok <= prevTok) {
      return true;
    }
    if (nextTok < prevTok) return true;
    if (nextTok === prevTok) {
      var nextCached = sumCachedTokens(nextPayload.data);
      var prevCached = sumCachedTokens(prev.data);
      if (nextCached > prevCached) return false; // req_cached_tokens 补齐落地，属于更新后的真实修正值
      var nextCred = sumServerCredit(nextPayload.data);
      var prevCred = sumServerCredit(prev.data);
      if (prevCred !== null && (nextCred === null || nextCred + 1e-9 < prevCred)) {
        return true;
      }
    }
    return false;
  }

  /** 判断同日 daily-credit 新响应当日值是否比已有快照更旧 / 出现倒退 */
  function isDailyCreditRegressed(nextPayload, prevSnap, todayStr, allowDowngrade) {
    if (!nextPayload || !Array.isArray(nextPayload.data) || !prevSnap || !prevSnap.data || !Array.isArray(prevSnap.data.data)) {
      return false;
    }
    if (acceptsFreshDowngrade(nextPayload, prevSnap, allowDowngrade)) return false;
    var prev = prevSnap.data;
    if (nextPayload.warning === 'data_stale' && prev.warning !== 'data_stale') return true;
    if (!todayStr) return false;
    var nextVal = null, prevVal = null;
    for (var i = 0; i < nextPayload.data.length; i++) {
      var nr = nextPayload.data[i];
      if (nr && nr.date === todayStr && typeof nr.credit === 'number' && isFinite(nr.credit)) {
        nextVal = nr.credit;
        break;
      }
    }
    for (var j = 0; j < prev.data.length; j++) {
      var pr = prev.data[j];
      if (pr && pr.date === todayStr && typeof pr.credit === 'number' && isFinite(pr.credit)) {
        prevVal = pr.credit;
        break;
      }
    }
    return prevVal !== null && (nextVal === null || nextVal + 1e-9 < prevVal);
  }

  /** 汇总逐时 Credit 数组中的所有数字项；全空或均非数字返回 null */
  function sumHourlyCredit(list) {
    var sum = 0, has = false;
    (list || []).forEach(function (h) {
      if (h && typeof h.credit === 'number' && isFinite(h.credit)) {
        has = true;
        sum += h.credit;
      }
    });
    return has ? sum : null;
  }

  /** 判断同日 hourly-credit 新响应合计是否比已有快照更旧 / 出现倒退（含空值与 STALE） */
  function isHourlyCreditRegressed(nextPayload, prevSnap, allowDowngrade) {
    if (!nextPayload || !Array.isArray(nextPayload.data) || !prevSnap || !prevSnap.data || !Array.isArray(prevSnap.data.data)) {
      return false;
    }
    if (acceptsFreshDowngrade(nextPayload, prevSnap, allowDowngrade)) return false;
    var prev = prevSnap.data;
    if (nextPayload.warning === 'data_stale' && prev.warning !== 'data_stale') return true;
    var nextSum = sumHourlyCredit(nextPayload.data);
    var prevSum = sumHourlyCredit(prev.data);
    return prevSum !== null && (nextSum === null || nextSum + 1e-9 < prevSum);
  }

  /** 从月度 by-model 的逐日明细中提取当日切片的 Tokens 与 Credit 合计 */
  function todaySliceFromMonth(monthList, todayStr) {
    var tokens = 0, credit = 0, hasCredit = false;
    if (!todayStr || !Array.isArray(monthList)) return { tokens: 0, credit: 0, hasCredit: false };
    monthList.forEach(function (r) {
      ((r && r.daily) || []).forEach(function (d) {
        if (d && d.date === todayStr) {
          tokens += (d.total_tokens || 0);
          if (typeof d.credit === 'number' && isFinite(d.credit)) {
            hasCredit = true;
            credit += d.credit;
          }
        }
      });
    });
    return { tokens: tokens, credit: credit, hasCredit: hasCredit };
  }

  /** 检测今日 by-model 是否落后于同次取数中的 summary / 本月当日切片 / 逐日 Credit / 逐时 Credit */
  function isTodayByModelBehindOthers(todayList, summaryData, monthList, dailyCreditList, hourlyCreditList, todayStr) {
    if (!Array.isArray(todayList)) return false;
    var curTok = sumTokens(todayList);
    var curCred = sumServerCredit(todayList);
    if (summaryData && sumSummaryTokens(summaryData) > curTok) return true;
    if (todayStr && Array.isArray(monthList)) {
      var slice = todaySliceFromMonth(monthList, todayStr);
      if (slice.tokens > curTok) return true;
      if (slice.hasCredit && curCred !== null && slice.credit > curCred + 1e-4) return true;
    }
    if (todayStr && Array.isArray(dailyCreditList) && curCred !== null) {
      for (var i = 0; i < dailyCreditList.length; i++) {
        var dc = dailyCreditList[i];
        if (dc && dc.date === todayStr && typeof dc.credit === 'number' && isFinite(dc.credit)) {
          if (dc.credit > curCred + 1e-4) return true;
          break;
        }
      }
    }
    if (Array.isArray(hourlyCreditList) && curCred !== null) {
      var hSum = sumHourlyCredit(hourlyCreditList);
      if (hSum !== null && hSum > curCred + 1e-4) return true;
    }
    return false;
  }

  /**
   * 检测到跨周期倒挂（如 今日 > 本周/本月 或 同月本周 > 本月）或今日缓存回退时，
   * 携带 fresh=1 仅向后端重拉滞后的真实接口，绝不在客户端合成或篡改缓存数值。
   */
  function refreshStalePeriodsOnce(cfg, period, checks, seq) {
    var p = periodParams(period);
    var trendDays = p.days || cfg.trendDays || 14;
    var jobs = {};
    if (checks.summary) {
      jobs.summary = API.summary(cfg, p.window, { fresh: true });
      jobs.daily = API.daily(cfg, trendDays, { fresh: true });
      // 与 daily 同范围重拉 Credit 折线，否则趋势图 Credit 线会停在旧缓存上
      jobs.dailyCredit = API.dailyCredit(cfg, trendDays, { fresh: true });
    }
    if (checks.byModel) {
      jobs.byModel = API.byModel(cfg, p.window, { fresh: true });
    }
    if (checks.month && period !== 'month') {
      jobs.byModelMonth = API.byModel(cfg, 'month', { fresh: true });
    }
    var names = Object.keys(jobs);
    if (!names.length) return Promise.resolve();

    return allSettled(names.map(function (n) { return jobs[n]; })).then(function (r) {
      if (seq !== state.loadSeq || state.period !== period) return;
      var out = {};
      names.forEach(function (n, i) { out[n] = r[i]; });

      var now = new Date();
      var todayStr = F.todayStr(now);
      var prevSumSnap = readSameDaySnap(cfg.gatewayBaseUrl, period, 'summary', now);
      var prevBmSnap = readSameDaySnap(cfg.gatewayBaseUrl, period, 'byModel', now);
      var prevMonthSnap = readSameDaySnap(cfg.gatewayBaseUrl, 'month', 'byModel', now);
      var prevDcSnap = readSameDaySnap(cfg.gatewayBaseUrl, period, 'dailyCredit', now);
      var stillRegressed = false;
      var histRes = {};

      var latestSum = null;
      if (out.summary && out.summary.status === 'fulfilled') {
        var v = out.summary.value;
        if (isSummaryRegressed(v, prevSumSnap, true)) {
          stillRegressed = true;
          latestSum = prevSumSnap.data.data;
        } else {
          var d = v.data;
          latestSum = d;
          CACHE.saveUsage(cfg.gatewayBaseUrl, period, 'summary', v);
          renderKpis({
            requestCount: d.request_count,
            totalTokens: (d.req_tokens || 0) + (d.rsp_tokens || 0),
            uncachedTokens: Math.max((d.req_tokens || 0) - (d.cached_tokens || 0), 0),
            cachedTokens: d.cached_tokens || 0,
            rspTokens: d.rsp_tokens,
            cacheHitRate: d.cache_hit_rate,
            cacheRateText: F.hitRate(d.cache_hit_rate),
            ttftMs: checks.getPerfData
            ? (checks.getPerfData() ? extractTtft(checks.getPerfData()) : undefined)
            : (checks.perfData === null ? null : (checks.perfData ? extractTtft(checks.perfData) : undefined)),
            compare: v.compare || null,
            compareLabel: COMPARE_LABELS[(v.compare || {}).window] || '环比'
          });
          setKpiState('ready');
          $('last-updated').textContent = '更新于 ' + F.timeOfDay(v.as_of);
        }
      }

      if (out.daily && out.daily.status === 'fulfilled') {
        var drows = out.daily.value.data || [];
        CACHE.saveUsage(cfg.gatewayBaseUrl, period, 'daily', out.daily.value);
        state.cache.trend = drows;
        renderTrendChart(drows);
      }

      // 旧后端无 daily-credit（404）时保留原有 Credit 线，不清空
      if (out.dailyCredit && out.dailyCredit.status === 'fulfilled') {
        if (isDailyCreditRegressed(out.dailyCredit.value, prevDcSnap, todayStr, true)) {
          stillRegressed = true;
        } else {
          CACHE.saveUsage(cfg.gatewayBaseUrl, period, 'dailyCredit', out.dailyCredit.value);
          state.cache.creditTrend = out.dailyCredit.value.data || [];
          state.cache.creditTrendPeriod = period;
          histRes.dailyCredit = out.dailyCredit;
        }
      }

      if (out.byModel && out.byModel.status === 'fulfilled') {
        if (isByModelRegressed(out.byModel.value, prevBmSnap, true)) {
          stillRegressed = true;
        } else {
          var list = out.byModel.value.data || [];
          CACHE.saveUsage(cfg.gatewayBaseUrl, period, 'byModel', out.byModel.value);
          state.cache.model = list;
          state.tableRows = list;
          renderModelChart(list);
          renderTable(list);
          renderCreditKpi(list);
          if (period === 'month') state.cache.byModelMonth = list;
          histRes.byModel = out.byModel;
        }
      }

      if (out.byModelMonth && out.byModelMonth.status === 'fulfilled') {
        if (isByModelRegressed(out.byModelMonth.value, prevMonthSnap, true)) {
          stillRegressed = true;
        } else {
          var mList = out.byModelMonth.value.data || [];
          CACHE.saveUsage(cfg.gatewayBaseUrl, 'month', 'byModel', out.byModelMonth.value);
          state.cache.byModelMonth = mList;
          histRes.byModelMonth = out.byModelMonth;
        }
      }

      if (Object.keys(histRes).length && typeof updateCreditHistory === 'function' &&
          state && state.cfg && state.cfg.gatewayBaseUrl === cfg.gatewayBaseUrl) {
        updateCreditHistory(state.cfg, period, histRes, Date.now());
      }

      rerenderTrendWithCredit();
      if (state.cache.byModelMonth !== undefined) renderQuotaBar(state.cache.byModelMonth);

      // 重拉后仍滞后（例如旧后端未部署 fresh=1 或处于后端冷却窗口）：保持真实后端值不合成，给出温和提示
      if (!latestSum) {
        var sSnap = CACHE.readUsage(cfg.gatewayBaseUrl, period, 'summary');
        latestSum = (sSnap && sSnap.data && sSnap.data.data) || null;
      }
      var stillBehind =
        (latestSum && isSummaryBehindSubsets(latestSum, period, cfg.gatewayBaseUrl, now)) ||
        (state.cache.model && isByModelBehindSubsets(state.cache.model, period, cfg.gatewayBaseUrl, now)) ||
        (state.cache.byModelMonth && isMonthBehindCurrent(state.cache.byModelMonth, state.cache.model, period, cfg.gatewayBaseUrl, now));
      if (stillRegressed || checks.keptRegressed) {
        showHeaderNotice('部分接口命中后端缓存，已保留同日较新数据，稍后刷新即可同步', 'info');
      } else if (stillBehind) {
        showHeaderNotice('本周/本月接口命中后端缓存，当前略滞后于最新今日/本周统计，稍后点击刷新即可同步', 'info');
      } else {
        hideHeaderNotice();
      }
    });
  }

  /**
   * 本月 Credit 消耗速度（pacing，独立于分页）：
   * 轨道满格 = 月限额；实心 = 已用占月限额比例；竖线 = 匀速基准（月限额 ÷ 当月天数 × 本月第几天）；
   * 主句给出「按当前日均速度的月底预估」，高出基准的部分单独着橙色，超出月限额时橙色闪烁。
   * monthList：undefined = 本月数据还没取回（不渲染）；null = 取数失败且无缓存快照（明示，不能当成 0）；
   *            [] = 本月无调用（用量 0）
   */
  function renderQuotaBar(monthList) {
    var monthly = toNum((state.cfg || {}).monthlyCreditLimit);
    var meta = $('quota-meta'), note = $('quota-note'), fill = $('quota-fill');
    var hint = $('quota-hint'), marker = $('quota-marker');
    var scale = $('quota-scale'), scaleMax = $('quota-scale-max');
    if (!meta || !fill) return;
    if (monthList === undefined) return;

    /** 无月限额 / 无系数：隐藏进度条基准与刻度，只留说明文案 */
    function degrade(text, showHint) {
      if (hint) { if (showHint) show(hint); else hide(hint); }
      meta.textContent = text;
      meta.className = 'quota-meta';
      note.textContent = '';
      note.className = 'quota-note';
      fill.style.width = '0';
      fill.className = 'quota-fill';
      if (marker) hide(marker);
      if (scale) hide(scale);
    }

    if (monthly === null) {
      degrade('尚未配置每月 Credit 限额', true);
      return;
    }

    if (monthList === null) {
      degrade('本月用量获取失败（by-model 请求未成功且无可用缓存），无法估算本月进度，请刷新重试', false);
      return;
    }
    if (hint) hide(hint);

    if (monthly === 0) {
      degrade('月限额配置为 0，本月任何 Credit 消耗都会超出', false);
      return;
    }

    var st = creditStats(monthList);
    var used = !monthList.length ? 0 : st.sum;  // 空列表 = 本月无调用 = 0；有记录但全无系数 = null
    if (used === null) {
      // 文案取 HEAD(新计量体系口径), 形式取 pr-3 的 degrade() 收敛
      degrade('本月有调用记录，但后端未提供计量数据（价目缺失且目录无系数），无法统计本月用量', false);
      return;
    }

    var now = new Date();
    var day = now.getDate();
    var dim = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
    var expected = monthly * day / dim;             // 匀速基准：到今天应该花到哪
    var usedPct = used / monthly * 100;
    var projected = used / day * dim;               // 按当前日均速度估算的月底用量
    var ratio = projected / monthly * 100;
    var ahead = used > expected;       // 等价于「按当前日均速度月底会超月限额」
    var overLimit = used > monthly;    // 本月已实际超出月限额
    // 部分模型缺计量数据时，"已用"只是已计价部分：在备注里点明，避免被当成完整月用量
    var gap = (st.missing.length ? '（另有 ' + missingModelCount(st.missing) + ' 个模型缺计量数据，用量未计入）' : '') +
      (st.estimated && st.estimated.length ? '（服务端未返回 Credit，本月已用为本地按展示系数估算）' : '');

    if (scale) show(scale);
    if (scaleMax) scaleMax.textContent = '月限额 ' + F.credit(monthly);
    if (marker) {
      show(marker);
      // 100% 会被轨道圆角裁掉，月末收进一点保证竖线可见
      marker.style.left = Math.min(day / dim * 100, 99.5) + '%';
      marker.title = '匀速基准：第 ' + day + '/' + dim + ' 天应花到 ' + F.credit(expected) + ' Credit';
    }

    fill.style.width = Math.min(Math.max(usedPct, 0), 100) + '%';
    // 高出匀速基准的一段单独着色，分界正好落在基准竖线上
    fill.style.setProperty('--split', (ahead && used > 0 ? expected / used * 100 : 100) + '%');
    fill.className = 'quota-fill' + (overLimit ? ' over' : (ahead ? ' ahead' : ''));

    meta.className = 'quota-meta' + (ahead ? ' quota-meta-over' : '');
    if (used === 0) {
      meta.textContent = '本月暂无 Credit 消耗';
    } else if (ahead) {
      meta.textContent = '按当前日均速度，月底预计用 ' + F.credit(projected) + ' Credit，将超月限额 ' +
        F.credit(projected - monthly) + '（' + ratio.toFixed(1) + '%）';
    } else {
      meta.textContent = '按当前日均速度，月底预计用 ' + F.credit(projected) +
        ' Credit，占月限额 ' + ratio.toFixed(1) + '%';
    }

    var cmp = '与匀速基准持平';
    if (ahead) cmp = '比匀速基准多 ' + F.credit(used - expected);
    else if (used < expected) cmp = '比匀速基准少 ' + F.credit(expected - used);
    note.innerHTML = '已用 ' + F.credit(used) + ' Credit（月限额的 ' + usedPct.toFixed(1) + '%）· ' +
      '<span class="quota-pace-chip"></span>匀速基准 ' + F.credit(expected) +
      ' Credit（第 ' + day + '/' + dim + ' 天）· ' + cmp + gap;
    note.className = 'quota-note ' + (overLimit || ahead ? 'quota-note-over' : 'quota-note-ok');
  }

  /** 校验通过后的配置归一化，确保 gatewayBaseUrl 与数值/限额字段形态统一 */
  function normalizeCfg(cfg) {
    return {
      gatewayBaseUrl: String(cfg.gatewayBaseUrl || '').trim().replace(/\/+$/, ''),
      apiKey: String(cfg.apiKey || '').trim(),
      trendDays: (cfg.trendDays !== undefined && cfg.trendDays !== '') ? Number(cfg.trendDays) : 14,
      theme: cfg.theme || 'auto',
      numberStyle: cfg.numberStyle || 'wan',
      autoRefresh: toNum(cfg.autoRefresh) || 0,
      creditBasis: cfg.creditBasis === 'gateway' ? 'gateway' : 'server',
      dailyCreditLimit: toNum(cfg.dailyCreditLimit),
      weeklyCreditLimit: toNum(cfg.weeklyCreditLimit),
      monthlyCreditLimit: toNum(cfg.monthlyCreditLimit)
    };
  }

  /** 将三类限额写回 state.cfg 并持久化到 localStorage（不覆盖 gatewayBaseUrl/apiKey），随后重渲染 */
  function applyLimits(daily, weekly, monthly) {
    var cfg = Object.assign({}, state.cfg, {
      dailyCreditLimit: toNum(daily),
      weeklyCreditLimit: toNum(weekly),
      monthlyCreditLimit: toNum(monthly)
    });
    state.cfg = cfg;
    var stored = C.readLocal() || {};
    C.saveLocal(Object.assign({}, stored, {
      dailyCreditLimit: cfg.dailyCreditLimit,
      weeklyCreditLimit: cfg.weeklyCreditLimit,
      monthlyCreditLimit: cfg.monthlyCreditLimit
    }));
    if (state.cache.model) renderCreditKpi(state.cache.model);
    if (state.cache.byModelMonth !== undefined) renderQuotaBar(state.cache.byModelMonth);
    rerenderTrendWithCredit();
  }

  /** 进度条卡片的「配置限额」小菜单：展开三段输入并写入配置 */
  function initQuotaCard() {
    var btn = $('btn-quota-config'), form = $('quota-form'), msg = $('q-msg');
    function closeForm() {
      hide(form);
      btn.textContent = '配置限额';
      if (msg) hide(msg);
    }
    btn.addEventListener('click', function () {
      if (form.classList.contains('hidden')) {
        var cfg = state.cfg || {};
        $('q-daily-limit').value = cfg.dailyCreditLimit == null ? '' : cfg.dailyCreditLimit;
        $('q-weekly-limit').value = cfg.weeklyCreditLimit == null ? '' : cfg.weeklyCreditLimit;
        $('q-monthly-limit').value = cfg.monthlyCreditLimit == null ? '' : cfg.monthlyCreditLimit;
        if (msg) hide(msg);
        show(form);
        btn.textContent = '收起';
      } else {
        closeForm();
      }
    });
    $('q-cancel').addEventListener('click', closeForm);
    $('q-save').addEventListener('click', function () {
      var daily = numField($('q-daily-limit'));
      var weekly = numField($('q-weekly-limit'));
      var monthly = numField($('q-monthly-limit'));
      var v = C.validate(Object.assign({}, state.cfg, {
        dailyCreditLimit: daily, weeklyCreditLimit: weekly, monthlyCreditLimit: monthly
      }));
      if (!v.ok) {
        if (msg) { msg.textContent = v.errors[0]; show(msg); }
        return;
      }
      applyLimits(daily, weekly, monthly);
      var pending = window.__BRU_PERSIST_PENDING__;
      if (pending && typeof pending.then === 'function') {
        pending.then(function (ok) {
          if (!ok) showHeaderNotice('限额已保存在当前浏览器，但 DSH 配置目录同步失败', 'warn');
        });
      }
      closeForm();
    });
  }

  var KPI_IDS = ['kpi-requests', 'kpi-total-tokens', 'kpi-uncached-tokens', 'kpi-cached-tokens', 'kpi-rsp-tokens', 'kpi-credit', 'kpi-cache-rate', 'kpi-ttft'];
  var KPI_DELTA_IDS = ['kpi-requests-delta', 'kpi-total-delta', 'kpi-uncached-delta', 'kpi-cached-delta', 'kpi-rsp-delta', 'kpi-cache-rate-delta'];

  function setKpiState(st, msg, opts) {
    var keepCredit = !!(opts && opts.keepCredit);
    KPI_IDS.forEach(function (id) {
      if (keepCredit && id === 'kpi-credit') return;
      var el = $(id);
      if (st === 'loading') { el.textContent = '…'; el.classList.add('kpi-loading'); }
      else if (st === 'error') { el.textContent = '--'; el.classList.remove('kpi-loading'); }
      else el.classList.remove('kpi-loading');
    });
    if (st !== 'ready') {
      KPI_DELTA_IDS.forEach(function (id) { $(id).textContent = ''; $(id).className = 'kpi-delta'; });
      if (!keepCredit) {
        var alt = $('kpi-credit-alt');
        if (alt) { alt.textContent = ''; alt.className = 'kpi-alt'; }
        var remain = $('kpi-credit-remain');
        if (remain) { remain.textContent = ''; remain.className = 'kpi-remain'; }
        renderCreditWarn([]);
      }
    }
  }

  function setCreditKpiLoading() {
    var el = $('kpi-credit');
    if (el) { el.textContent = '…'; el.title = ''; el.classList.add('kpi-loading'); }
    var alt = $('kpi-credit-alt');
    if (alt) { alt.textContent = ''; alt.className = 'kpi-alt'; }
    var remain = $('kpi-credit-remain');
    if (remain) { remain.textContent = ''; remain.className = 'kpi-remain'; }
    renderCreditWarn([]);
  }

  // ---------- 数据编排 ----------
  /** 瞬时失败：网络抖动/限流(429)/普通网关 5xx 重试一次。
   *  客户端超时/网关 504/function_invoke_timeout 不重试：后端可能仍在执行，
   *  立即重发会把慢请求翻倍并放大并发堆积；401/403/404 等确定性错误也不重试 */
  function isTransientFailure(r) {
    if (!r || r.status !== 'rejected') return false;
    var e = r.reason || {};
    if (e.code === 'timeout' || e.status === 504 ||
        e.errorCode === 'function_invoke_timeout' ||
        /function[_ ]invoke[_ ]timeout/i.test(e.message || '') ||
        /^vmp\b/i.test(e.message || '')) return false;
    if (e.code === 'network' || e.code === 'rate_limit') return true;
    return typeof e.status === 'number' && (e.status === 429 || e.status >= 500);
  }

  function delay(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  /** 首批接口：决定 KPI 与 Header 失败提示的三个接口。网关冷启动时先只拨这 3 个实例 */
  var FIRST_WAVE = { summary: 1, byModel: 1, byProvider: 1 };

  /** Credit 补充批次：逐日/逐时 Credit 与本月 by-model（月进度条）——慢接口，晚到不阻塞首屏 */
  var LATE_WAVE = { dailyCredit: 1, hourlyCredit: 1, byModelMonth: 1 };

  /**
   * 统一取数：summary(window) 供 KPI+环比；by-*(window)；performance；daily 供趋势；今日加 hourly 分时；非本月额外取 byModel(month) 供月进度条。
   * opts.onFirst(首批结果)：summary/byModel/byProvider 落定即回调，KPI/今日 Credit 不等趋势/分时；
   * onCore(核心批次结果)：首批 + 核心批次落定时回调，首屏不等 Credit 补充数据；返回值仍是含全部结果的 Promise。
   */
  function fetchAll(cfg, isCancelled, onCore, opts) {
    var p = periodParams(state.period);
    var trendDays = p.days || cfg.trendDays || 14;
    // 手动刷新（opts.fresh）带 fresh=1 穿透服务端 TTL 缓存；普通打开/切周期不带，仍走缓存
    var reqOpts = (opts && opts.fresh) ? { fresh: true } : undefined;
    // 工厂而非 Promise：瞬时失败需要重发，Promise 只能消费一次
    var jobs = {
      summary: function () { return API.summary(cfg, p.window, reqOpts); },
      byModel: function () { return API.byModel(cfg, p.window, reqOpts); },
      byProvider: function () { return API.byProvider(cfg, p.window, reqOpts); },
      perf: function () { return API.performance(cfg, p.hours, 'model'); },
      daily: function () { return API.daily(cfg, trendDays, reqOpts); },
      // 与 daily 同日期范围的逐日 Credit（含跨月日期）；旧后端无此端点时静默回退
      dailyCredit: function () { return API.dailyCredit(cfg, trendDays, reqOpts); }
    };
    if (state.period === 'today') {
      jobs.hourly = function () { return API.hourly(cfg, reqOpts); };
      jobs.hourlyCredit = function () { return API.hourlyCredit(cfg, reqOpts); };
    }
    // 非本月分页的月进度条沿用缓存（仅在落后于今日/本周时由 isMonthBehindCurrent 自动带 fresh=1 补拉，避免每次点刷新额外并发查月全量）
    if (state.period !== 'month') jobs.byModelMonth = function () { return API.byModel(cfg, 'month'); };
    var names = Object.keys(jobs);
    var first = names.filter(function (n) { return FIRST_WAVE[n]; });
    var core = names.filter(function (n) { return !FIRST_WAVE[n] && !LATE_WAVE[n]; });
    var late = names.filter(function (n) { return LATE_WAVE[n]; });

    function run(subset) {
      return allSettled(subset.map(function (n) { return jobs[n](); })).then(function (r) {
        var out = {};
        subset.forEach(function (n, i) { out[n] = r[i]; });
        return out;
      });
    }

    /** 本批内对瞬时失败重试一次；gatewayKnown=true 表示更早的批次已证明网关可达 */
    function runWithRetry(subset, gatewayKnown) {
      return run(subset).then(function (out) {
        if (isCancelled && isCancelled()) return out;
        // 离线（全部 network/timeout、网关没响应）时不做二次等待；只要网关有响应
        // （至少一个成功，或失败带了 HTTP 状态码）就值得对瞬时失败重试一次
        var responded = gatewayKnown || subset.some(function (n) {
          var r = out[n];
          return r.status === 'fulfilled' || typeof (r.reason && r.reason.status) === 'number';
        });
        var retryNames = responded ? subset.filter(function (n) { return isTransientFailure(out[n]); }) : [];
        if (!retryNames.length) return out;
        var retryDelay = retryNames.reduce(function (mx, n) {
          var ms = out[n] && out[n].reason && out[n].reason.retryAfterMs;
          return (typeof ms === 'number' && isFinite(ms)) ? Math.max(mx, ms) : mx;
        }, 1000);
        retryDelay = Math.min(5000, Math.max(500, retryDelay));
        console.info('[BRU] 瞬时失败，' + retryDelay + 'ms 后重试：', retryNames);
        return delay(retryDelay).then(function () {
          if (isCancelled && isCancelled()) return out;
          return run(retryNames).then(function (again) {
            retryNames.forEach(function (n) { out[n] = again[n]; });
            return out;
          });
        });
      });
    }

    // 错峰取数：首批（KPI/模型/供应商）先发并立即通过 onFirst 刷新 KPI 与今日 Credit；
    // 核心批次（趋势/分时/性能）随后落定即回调 onCore 渲染图表；Credit 补充批次最后发。
    // 网关冷启动时同时拨号的实例数从 9-10 降到 3，显著降低 APIG function_dial_timeout 概率。
    return runWithRetry(first, false).then(function (out) {
      if (isCancelled && isCancelled()) return out;
      if (opts && typeof opts.onFirst === 'function') opts.onFirst(out);
      if (isCancelled && isCancelled()) return out;
      var gatewayKnown = Object.keys(out).some(function (n) {
        var r = out[n];
        return r.status === 'fulfilled' || typeof (r.reason && r.reason.status) === 'number';
      });
      return runWithRetry(core, gatewayKnown).then(function (coreOut) {
        Object.keys(coreOut).forEach(function (n) { out[n] = coreOut[n]; });
        if (typeof onCore === 'function') onCore(out);  // 核心落定：首屏不等 Credit 补充数据
        if (isCancelled && isCancelled()) return out;
        if (!late.length) return out;
        return runWithRetry(late, true).then(function (lateOut) {
          Object.keys(lateOut).forEach(function (n) { out[n] = lateOut[n]; });
          return out;
        });
      });
    });
  }

  /** performance 数据中取第一个模型的 ttft_avg_ms 作为整体均值（接口已按窗口聚合） */
  function extractTtft(perfData) {
    if (!perfData || !perfData.data || !perfData.data.length) return null;
    // 样本数加权平均
    var sumW = 0, sum = 0;
    perfData.data.forEach(function (d) {
      var w = d.samples_min || 1;
      sum += (d.ttft_avg_ms || 0) * w;
      sumW += w;
    });
    return sumW ? sum / sumW : null;
  }

  function retryNow() {
    clearTimeout(state.cooldownTimer);
    state.cooldownTimer = null;
    state.cooldownLeft = 0;
    state.manualFirstInFlight = false;
    syncRefreshButton();
    hideHeaderNotice();
    loadAll({ force: true });
  }

  function loadAll(opts) {
    opts = opts || {};
    if (state.inFlight && state.period === state.inFlightPeriod && !opts.force) {
      return Promise.resolve();
    }
    var useFresh = !!opts.fresh;
    state.manualFirstInFlight = useFresh;
    syncRefreshButton();
    // 新一轮取数开始即收起上一轮的失败横幅：否则在途期间「立即重试」仍可点，
    // 每次点击都会用 force 再起一批并行请求
    hideHeaderNotice();
    var seq = ++state.loadSeq;
    var isCancelled = function () { return seq !== state.loadSeq; };
    var wasInFlightDifferentPeriod = state.inFlight && state.inFlightPeriod !== state.period;
    state.inFlight = true;
    state.inFlightPeriod = state.period;
    var period = state.period; // 本次请求绑定的周期：在途期间用户切周期则结果整批过期（见 then 开头）
    var startedAt = Date.now(), requestCfg = state.cfg;
    lastLoadAt = startedAt;
    historyFor(requestCfg);
    var isToday = period === 'today';
    // 布局先行：先切 grid 布局（趋势通铺/分时占位），再渲染内容，避免预载异常时布局错乱
    var chartsGrid = document.querySelector('.charts-grid');
    if (isToday) {
      chartsGrid.classList.remove('no-hourly');
      show($('card-hourly'));
    } else {
      chartsGrid.classList.add('no-hourly');
      hide($('card-hourly'));
    }
    // 网格重排后画布跟随主要靠 ResizeObserver；rAF 再兜底一次，覆盖不支持 RO 的老浏览器
    requestAnimationFrame(function () { CH.resizeAll(); });
    // 离线优先：按卡片独立检查当前周期缓存；手动刷新保留现成各板块并在更新时间标为「刷新中…」，避免闪出缓存时间戳
    var prevLastUpdated = ($('last-updated') && $('last-updated').textContent) || '--';
    var pre = { summary: false, trend: false, hourly: false, model: false, provider: false };
    if (useFresh && !wasInFlightDifferentPeriod && state.cache.model &&
        $('last-updated') && $('last-updated').textContent !== '--') {
      pre = {
        summary: !!(state.cache.kpi && state.cache.kpiPeriod === period),
        trend: !!(state.cache.trend && state.cache.trendPeriod === period),
        hourly: isToday && !!state.cache.hourly,
        model: !!state.cache.model,
        provider: !!state.cache.provider
      };
      $('last-updated').textContent = '刷新中…';
    } else {
      try { pre = renderCurrentPeriodFromCache(); } catch (e) { /* 缓存数据异常时降级骨架屏 */ }
    }
    if (pre.summary) {
      setKpiState('ready');
      if (!pre.model) setCreditKpiLoading();
    } else {
      setKpiState('loading', '', { keepCredit: pre.model });
    }
    setCardState($('card-trend'), pre.trend ? 'ready' : 'loading');
    setCardState($('card-model'), pre.model ? 'ready' : 'loading');
    setCardState($('card-provider'), pre.provider ? 'ready' : 'loading');
    setCardState($('card-table'), pre.model ? 'ready' : 'loading');
    if (isToday) {
      setCardState($('card-hourly'), pre.hourly ? 'ready' : 'loading');
    }

    var aborted = false;      // 首批/核心批次已判 401 退回引导：后续批次结果不再渲染
    var coreAnyFail = false;  // 首批指标是否有失败（决定补充批次是否还做月度滞后检测）
    var firstSummaryOk = false;
    var consumerSwitched = false;
    var regressedSummary = false;
    var regressedByModel = false;
    var coreKeptRegressedNotice = false;
    var coreTriggeredFreshByModel = false;
    var corePerfData = null;
    var effectiveSummaryData = null;
    var effectiveByModelPayload = null;
    var pendingFirstStale = null;   // 首批检测到的滞后: 推迟到核心批次渲染之后再重拉
    var staleRefreshFired = false;  // 本轮是否已发起过 refreshStalePeriodsOnce (只允许一次)

    /** 首批（summary/byModel/byProvider）落定即渲染 KPI / 今日 Credit / 明细表，不被后续每日/分时慢接口阻塞 */
    function applyFirst(first) {
      if (seq !== state.loadSeq) return;
      if (useFresh) {
        state.manualFirstInFlight = false;
        syncRefreshButton();
      }
      // 请求在途期间用户切换了周期或改了配置：旧结果整批丢弃（不渲染、不落缓存），由新一轮 loadAll 接管
      if (state.period !== period || state.cfg.gatewayBaseUrl !== requestCfg.gatewayBaseUrl ||
          state.cfg.apiKey !== requestCfg.apiKey) return;

      // 首批接口任一 401 → 整页退回引导
      var firstResults = [first.summary, first.byModel, first.byProvider].filter(Boolean);
      if (firstResults.some(function (r) {
        return r.status === 'rejected' && r.reason && r.reason.code === 'unauthorized';
      })) {
        aborted = true;
        backToOnboarding('API Key 无效或已过期，请重新输入');
        return;
      }

      var anyFail = false;
      var restrictedFail = false; // 是否因 403 受限（封禁）失败 → 回退缓存展示
      var usedCacheFallback = false;
      var fails = []; // 失败接口明细（控制台排查 + 提示 title 悬停可见）

      var now = new Date();
      var prevSummarySnap = readSameDaySnap(state.cfg.gatewayBaseUrl, period, 'summary', now);
      var prevByModelSnap = readSameDaySnap(state.cfg.gatewayBaseUrl, period, 'byModel', now);
      var curConsumer = (first.summary.status === 'fulfilled' && first.summary.value && first.summary.value.consumer) || state.consumer;
      consumerSwitched = !!(prevSummarySnap && prevSummarySnap.data && prevSummarySnap.data.consumer &&
        curConsumer && prevSummarySnap.data.consumer !== curConsumer);

      // --- KPI（全周期统一走 summary，自带环比 compare；ttft 待 core 批次到达后补填） ---
      if (first.summary.status === 'fulfilled') {
        firstSummaryOk = true;
        var v = first.summary.value;
        if (!consumerSwitched && isSummaryRegressed(v, prevSummarySnap, useFresh)) {
          regressedSummary = true;
          v = prevSummarySnap.data;
        } else {
          // consumer 回显落缓存（403 时徽标可能拿不到，这里是最可靠的来源）
          if (v.consumer) {
            state.consumer = v.consumer;
            CACHE.saveConsumer(state.cfg.gatewayBaseUrl, v.consumer);
          }
          CACHE.saveUsage(state.cfg.gatewayBaseUrl, state.period, 'summary', v);
        }
        var d = v.data;
        effectiveSummaryData = d;
        renderKpis({
          requestCount: d.request_count,
          totalTokens: (d.req_tokens || 0) + (d.rsp_tokens || 0),
          uncachedTokens: Math.max((d.req_tokens || 0) - (d.cached_tokens || 0), 0),
          cachedTokens: d.cached_tokens || 0,
          rspTokens: d.rsp_tokens,
          cacheHitRate: d.cache_hit_rate,
          cacheRateText: F.hitRate(d.cache_hit_rate),
          ttftMs: pre.summary ? undefined : null,
          compare: v.compare || null,
          compareLabel: COMPARE_LABELS[(v.compare || {}).window] || '环比'
        });
        setKpiState('ready');
        $('last-updated').textContent = '更新于 ' + F.timeOfDay(v.as_of);
      } else {
        anyFail = true;
        restrictedFail = restrictedFail || (first.summary.reason && first.summary.reason.code === 'restricted');
        fails.push({ label: '用量指标', reason: first.summary.reason });
        // 403/网络失败 → 回退缓存渲染 KPI（若有快照）
        if (renderSummaryFromCache()) {
          usedCacheFallback = true;
        } else {
          state.cache.kpi = null;
          state.cache.kpiPeriod = null;
          setKpiState('error', first.summary.reason && first.summary.reason.message, { keepCredit: true });
          if ($('last-updated')) $('last-updated').textContent = '--';
        }
      }

      // --- 模型分布 / 明细表（共用 by-model，首批返回即更新今日 Credit 卡） ---
      if (first.byModel.status === 'fulfilled') {
        var bmVal = first.byModel.value;
        if (!consumerSwitched && isByModelRegressed(bmVal, prevByModelSnap, useFresh)) {
          regressedByModel = true;
          bmVal = prevByModelSnap.data;
        } else {
          CACHE.saveUsage(state.cfg.gatewayBaseUrl, state.period, 'byModel', bmVal);
        }
        effectiveByModelPayload = bmVal;
        var list = bmVal.data || [];
        state.cache.model = list;
        state.tableRows = list;
        renderModelChart(list);
        renderTable(list);
        renderCreditKpi(list);
      } else {
        anyFail = true;
        restrictedFail = restrictedFail || (first.byModel.reason && first.byModel.reason.code === 'restricted');
        fails.push({ label: '模型分布/明细', reason: first.byModel.reason });
        var byModelSnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'byModel');
        if (byModelSnap) {
          usedCacheFallback = true;
          state.cache.model = byModelSnap.data.data || [];
          state.tableRows = state.cache.model;
          renderModelChart(state.cache.model);
          renderTable(state.cache.model);
          renderCreditKpi(state.cache.model);
        } else {
          setCardState($('card-model'), 'error', first.byModel.reason && first.byModel.reason.message, retryNow);
          setCardState($('card-table'), 'error', first.byModel.reason && first.byModel.reason.message, retryNow);
          // Credit 卡的数值来自 by-model：取数失败就明示，不能停在「…」
          setCreditUnavailable('用量明细（by-model）加载失败，无法估算 Credit：' +
            ((first.byModel.reason && first.byModel.reason.message) || '未知错误'));
        }
      }

      // --- 供应商分布 ---
      if (first.byProvider.status === 'fulfilled') {
        var plist = first.byProvider.value.data || [];
        CACHE.saveUsage(state.cfg.gatewayBaseUrl, state.period, 'byProvider', first.byProvider.value);
        state.cache.provider = plist;
        renderProviderChart(plist);
      } else {
        anyFail = true;
        restrictedFail = restrictedFail || (first.byProvider.reason && first.byProvider.reason.code === 'restricted');
        fails.push({ label: '供应商分布', reason: first.byProvider.reason });
        var byProviderSnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'byProvider');
        if (byProviderSnap) {
          usedCacheFallback = true;
          state.cache.provider = byProviderSnap.data.data || [];
          renderProviderChart(state.cache.provider);
        } else {
          setCardState($('card-provider'), 'error', first.byProvider.reason && first.byProvider.reason.message, retryNow);
        }
      }

      coreAnyFail = anyFail;

      // --- 失败 Header 提示（补充批次失败不参与：按原逻辑静默回退缓存，不升级为「部分数据加载失败」） ---
      if (anyFail) {
        state.consecutiveFails++;
        if (restrictedFail) {
          var allFromCache = usedCacheFallback || renderStatusFromCache();
          showHeaderNotice('API Key 被限制访问（403，可能因超量被临时封禁）' +
            (allFromCache ? '，当前展示最近一次成功获取的缓存数据' : ''), 'warn');
        } else {
          var msg = '部分数据加载失败';
          if (fails.length) {
            var labels = fails.map(function (f) { return f.label; }).join('、');
            var firstMsg = (fails[0].reason && fails[0].reason.message) || '请求失败';
            msg = '部分数据加载失败（' + labels + '：' + firstMsg + '）';
          }
          if (usedCacheFallback) msg += '，当前展示最近缓存数据';
          showHeaderNotice(msg, 'warn', { onRetry: retryNow });
          if (fails.length) {
            var detail = fails.map(function (f) {
              return f.label + '：' + ((f.reason && f.reason.message) || '未知错误');
            }).join('\n');
            $('header-notice').title = detail + '\n\n（已自动重试 1 次；详情见控制台 [BRU] 日志）';
            console.warn('[BRU] 部分接口加载失败（已自动重试 1 次）：', fails);
          }
        }
      } else {
        state.consecutiveFails = 0;
        hideHeaderNotice();
        // 徽标是独立请求: 若它先前判失败但本次数据全部加载成功, 重新探测一次纠正状态,
        // 避免「用量正常、徽标却红着并挂着误导性提示」
        var connBadge = $('header-conn');
        if (connBadge && connBadge.classList.contains('conn-fail')) refreshConnBadge();

        // 若本周/本月数据因后端 TTL 缓存暂时滞后于同日今日/本周统计，或今日接口命中旧实例缓存出现倒退，
        // 自动带 fresh=1 向后端重拉真实数据（手动刷新本身已带 fresh=1 时不再重复触发）
        var staleSummary = isSummaryBehindSubsets(effectiveSummaryData, period, state.cfg.gatewayBaseUrl, now) || (!useFresh && regressedSummary);
        var staleByModel = isByModelBehindSubsets(state.cache.model, period, state.cfg.gatewayBaseUrl, now) || (!useFresh && regressedByModel);
        if (period === 'today' && !useFresh && effectiveSummaryData && Array.isArray(state.cache.model)) {
          if (sumSummaryTokens(effectiveSummaryData) > sumTokens(state.cache.model)) staleByModel = true;
          if (sumTokens(state.cache.model) > sumSummaryTokens(effectiveSummaryData)) staleSummary = true;
        }
        if (staleSummary || staleByModel) {
          coreTriggeredFreshByModel = coreTriggeredFreshByModel || staleByModel;
          // 推迟到核心批次落定后再重拉: 首批阶段发起的 fresh 重拉会被随后到达的普通 daily 覆盖回去
          pendingFirstStale = { summary: staleSummary, byModel: staleByModel };
        } else if (useFresh && (regressedSummary || regressedByModel)) {
          coreKeptRegressedNotice = true;
          showHeaderNotice('部分接口命中后端缓存，已保留同日较新数据，稍后刷新即可同步', 'info');
        }
      }
    }

    /** 核心批次落定：补齐 TTFT 并渲染每日趋势 / 今日分时，不等 Credit 补充数据 */
    function applyCore(core) {
      if (seq !== state.loadSeq || aborted) return;
      if (state.period !== period || state.cfg.gatewayBaseUrl !== requestCfg.gatewayBaseUrl ||
          state.cfg.apiKey !== requestCfg.apiKey) return;

      var coreOnly = [core.daily, core.perf, core.hourly].filter(Boolean);
      if (coreOnly.some(function (r) {
        return r.status === 'rejected' && r.reason && r.reason.code === 'unauthorized';
      })) {
        aborted = true;
        backToOnboarding('API Key 无效或已过期，请重新输入');
        return;
      }

      if (core.perf && core.perf.status === 'fulfilled') {
        corePerfData = core.perf.value;
        var ttftVal = extractTtft(corePerfData);
        if (firstSummaryOk) {
          $('kpi-ttft').textContent = F.latency(ttftVal);
          if (state.cache.kpi && state.cache.kpiPeriod === period) state.cache.kpi.ttftMs = ttftVal;
        }
      } else if (firstSummaryOk) {
        $('kpi-ttft').textContent = '--';
        if (state.cache.kpi && state.cache.kpiPeriod === period) state.cache.kpi.ttftMs = null;
      }

      handleTrend(core.daily);
      if (isToday) handleHourly(core.hourly);

      // 首批检测到的滞后在核心批次渲染之后统一重拉一次 (本轮只允许一次, 避免与末尾检测重复回源)
      if (pendingFirstStale) {
        var ps = pendingFirstStale;
        pendingFirstStale = null;
        staleRefreshFired = true;
        refreshStalePeriodsOnce(state.cfg, period, {
          summary: ps.summary,
          byModel: ps.byModel,
          month: false,
          getPerfData: function () { return corePerfData; }
        }, seq);
      }
    }

    return fetchAll(state.cfg, isCancelled, applyCore, { fresh: useFresh, onFirst: applyFirst }).then(function (res) {
      if (seq !== state.loadSeq) return;
      state.inFlight = false;
      state.inFlightPeriod = null;
      if (useFresh) {
        state.manualFirstInFlight = false;
        syncRefreshButton();
      }
      if (aborted) return;

      // 请求在途期间用户切换了周期：旧周期结果整批丢弃（不渲染、不落缓存），
      // 按新周期补跑——防止旧数据渲染进新视图、写错缓存键（离线回退时串数据）
      if (state.period !== period || state.cfg.gatewayBaseUrl !== requestCfg.gatewayBaseUrl ||
          state.cfg.apiKey !== requestCfg.apiKey) { loadAll({ force: true }); return; }

      // 补充批次任一接口 401 → 整页退回引导
      var lateResults = [res.dailyCredit, res.hourlyCredit, res.byModelMonth].filter(Boolean);
      if (lateResults.some(function (r) {
        return r.status === 'rejected' && r.reason && r.reason.code === 'unauthorized';
      })) {
        backToOnboarding('API Key 无效或已过期，请重新输入');
        return;
      }

      var lateNow = new Date();
      var todayStr = F.todayStr(lateNow);

      // --- 每日 Credit（与趋势横轴同日期范围；旧后端 404 静默回退本月 by-model；防 STALE/旧缓存倒退） ---
      var effectiveDailyCreditPayload = null;
      if (res.dailyCredit && res.dailyCredit.status === 'fulfilled') {
        var dcVal = res.dailyCredit.value;
        var prevDcSnap = readSameDaySnap(state.cfg.gatewayBaseUrl, state.period, 'dailyCredit', lateNow);
        if (!consumerSwitched && isDailyCreditRegressed(dcVal, prevDcSnap, todayStr, useFresh)) {
          dcVal = prevDcSnap.data;
        } else {
          CACHE.saveUsage(state.cfg.gatewayBaseUrl, state.period, 'dailyCredit', dcVal);
        }
        effectiveDailyCreditPayload = dcVal;
        state.cache.creditTrend = dcVal.data || [];
        state.cache.creditTrendPeriod = state.period;
      } else {
        state.cache.creditTrend = null;
        state.cache.creditTrendPeriod = null;
        // 网络失败/旧后端 404：回退当前周期的 dailyCredit 快照；没有快照则用本月 by-model 兜底
        var creditSnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'dailyCredit');
        if (creditSnap) {
          state.cache.creditTrend = creditSnap.data.data || [];
          state.cache.creditTrendPeriod = state.period;
        }
      }

      // --- 今日分时的逐时 Credit：晚到后补画分时图（旧后端 404 时仅少一条线） ---
      if (isToday) {
        if (res.hourlyCredit && res.hourlyCredit.status === 'fulfilled') {
          var hcVal = res.hourlyCredit.value;
          var prevHcSnap = readSameDaySnap(state.cfg.gatewayBaseUrl, 'today', 'hourlyCredit', lateNow);
          if (!consumerSwitched && isHourlyCreditRegressed(hcVal, prevHcSnap, useFresh)) {
            hcVal = prevHcSnap.data;
          } else {
            CACHE.saveUsage(state.cfg.gatewayBaseUrl, 'today', 'hourlyCredit', hcVal);
          }
          state.cache.hourlyCredit = hcVal.data || [];
        } else {
          state.cache.hourlyCredit = null;
          var hourlyCreditSnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, 'today', 'hourlyCredit');
          if (hourlyCreditSnap) state.cache.hourlyCredit = hourlyCreditSnap.data.data || [];
        }
        if (state.cache.hourly) renderHourlyChart(state.cache.hourly);
      }

      // --- 本月 Credit 消耗速度（pacing，独立于分页；同样受同日回退保护） ---
      var effectiveMonthPayload = null;
      if (state.period === 'month') {
        if (effectiveByModelPayload) {
          effectiveMonthPayload = effectiveByModelPayload;
          state.cache.byModelMonth = effectiveByModelPayload.data || [];
        } else {
          state.cache.byModelMonth = res.byModel.status === 'fulfilled' ? (res.byModel.value.data || []) : null;
        }
      } else if (res.byModelMonth && res.byModelMonth.status === 'fulfilled') {
        var mVal = res.byModelMonth.value;
        var prevMonthSnap = readSameDaySnap(state.cfg.gatewayBaseUrl, 'month', 'byModel', lateNow);
        if (!consumerSwitched && isByModelRegressed(mVal, prevMonthSnap, useFresh)) {
          mVal = prevMonthSnap.data;
        } else {
          // 与月视图统一写 month:byModel，避免两份月缓存不同步
          CACHE.saveUsage(state.cfg.gatewayBaseUrl, 'month', 'byModel', mVal);
        }
        effectiveMonthPayload = mVal;
        state.cache.byModelMonth = mVal.data || [];
      } else {
        state.cache.byModelMonth = null;
      }

      // 记录每日 Credit 历史时使用经过回退保护的有效载荷，避免旧实例缓存拉低当日记录
      var historyResult = Object.assign({}, res);
      if (effectiveByModelPayload) {
        historyResult.byModel = { status: 'fulfilled', value: effectiveByModelPayload };
      }
      if (state.period !== 'month' && effectiveMonthPayload) {
        historyResult.byModelMonth = { status: 'fulfilled', value: effectiveMonthPayload };
      }
      if (effectiveDailyCreditPayload) {
        historyResult.dailyCredit = { status: 'fulfilled', value: effectiveDailyCreditPayload };
      }
      updateCreditHistory(requestCfg, period, historyResult, startedAt);

      // 本月数据缺失（拉取失败）→ 回退缓存月度快照（统一键，兼容历史遗留键）
      if (!state.cache.byModelMonth) {
        var monthSnap = readLatestMonthByModel(state.cfg.gatewayBaseUrl);
        if (monthSnap) state.cache.byModelMonth = monthSnap.data.data || [];
      }
      // 逐日 Credit / 本月 by-model 晚于核心批次到达：补渲染一次，让 Credit 折线与月进度条接上
      rerenderTrendWithCredit();
      renderQuotaBar(state.cache.byModelMonth);

      // 本月 by-model 滞后检测 & 今日 by-model/summary 跨接口滞后检测（核心批次无失败时才做，避免与失败提示打架）
      // 本轮已由首批检测发起过一次重拉时不再重复回源
      if (!coreAnyFail && !staleRefreshFired) {
        var staleMonth = isMonthBehindCurrent(state.cache.byModelMonth, state.cache.model, period, state.cfg.gatewayBaseUrl, lateNow);
        var staleTodayByModel = period === 'today' && !useFresh && !coreTriggeredFreshByModel &&
          isTodayByModelBehindOthers(state.cache.model, effectiveSummaryData, state.cache.byModelMonth,
            state.cache.creditTrend, state.cache.hourlyCredit, todayStr);
        var staleTodaySummary = period === 'today' && !useFresh && effectiveSummaryData &&
          Array.isArray(state.cache.byModelMonth) &&
          todaySliceFromMonth(state.cache.byModelMonth, todayStr).tokens > sumSummaryTokens(effectiveSummaryData);
        if (staleMonth || staleTodayByModel || staleTodaySummary) {
          refreshStalePeriodsOnce(state.cfg, period, {
            summary: !!staleTodaySummary,
            byModel: !!staleTodayByModel,
            month: !!staleMonth,
            keptRegressed: coreKeptRegressedNotice && !staleTodaySummary && !staleTodayByModel,
            perfData: res.perf && res.perf.status === 'fulfilled' ? res.perf.value : null
          }, seq);
        }
      }
    }).catch(function (err) {
      if (seq !== state.loadSeq) return;
      // 编排层异常兜底
      state.inFlight = false;
      state.inFlightPeriod = null;
      if (useFresh) {
        state.manualFirstInFlight = false;
        syncRefreshButton();
      }
      // 在途期间切换过周期：本次失败同样过期，直接补跑新周期
      if (state.period !== period) { loadAll({ force: true }); return; }
      if ($('last-updated') && $('last-updated').textContent === '刷新中…') {
        $('last-updated').textContent = (prevLastUpdated && prevLastUpdated !== '刷新中…') ? prevLastUpdated : '--';
      }
      state.consecutiveFails++;
      showHeaderNotice('刷新失败：' + ((err && err.message) || '未知错误'), 'warn', { onRetry: retryNow });
    });
  }

  /** summary 快照回退渲染；成功返回 true（有快照且渲染了 KPI） */
  function renderSummaryFromCache() {
    var snap = CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'summary');
    if (!snap) return false;
    var v = snap.data, d = v.data;
    renderKpis({
      requestCount: d.request_count,
      totalTokens: (d.req_tokens || 0) + (d.rsp_tokens || 0),
      uncachedTokens: Math.max((d.req_tokens || 0) - (d.cached_tokens || 0), 0),
      cachedTokens: d.cached_tokens || 0,
      rspTokens: d.rsp_tokens,
      cacheHitRate: d.cache_hit_rate,
      cacheRateText: F.hitRate(d.cache_hit_rate),
      ttftMs: null,
      compare: v.compare || null,
      compareLabel: COMPARE_LABELS[(v.compare || {}).window] || '环比'
    });
    setKpiState('ready');
    $('last-updated').textContent = '更新于 ' + F.timeOfDay(v.as_of) + '（缓存 ' + F.dateTime(new Date(snap.at)) + '）';
    return true;
  }

  /**
   * 离线优先：按板块检查并渲染当前周期的缓存快照。
   * 返回各板块命中情况 { summary, trend, hourly, model, provider }，避免月进度条跨周期缓存掩盖其它未缓存板块，
   * 并在当前周期缺失时清理上一周期遗留在 state.cache 中的旧视图数据。
   */
  function renderCurrentPeriodFromCache() {
    var hit = { summary: false, trend: false, hourly: false, model: false, provider: false };
    // KPI（summary 快照，含环比）
    if (renderSummaryFromCache()) {
      hit.summary = true;
    } else {
      state.cache.kpi = null;
      state.cache.kpiPeriod = null;
      if ($('last-updated')) $('last-updated').textContent = '--';
    }
    // 每日 Credit（与 daily 同范围）快照；无快照时 renderTrendChart 回退本月 by-model
    var creditSnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'dailyCredit');
    if (creditSnap) {
      state.cache.creditTrend = creditSnap.data.data || [];
      state.cache.creditTrendPeriod = state.period;
    } else {
      state.cache.creditTrend = null;
      state.cache.creditTrendPeriod = null;
    }
    // 趋势图（daily 快照）
    var trendSnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'daily');
    if (trendSnap) {
      state.cache.trend = trendSnap.data.data || [];
      renderTrendChart(state.cache.trend);
      hit.trend = true;
    } else {
      state.cache.trend = null;
      state.cache.trendPeriod = null;
    }
    // 分时图（hourly 仅今日周期）
    if (state.period === 'today') {
      var hourlyCreditSnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, 'today', 'hourlyCredit');
      state.cache.hourlyCredit = hourlyCreditSnap ? (hourlyCreditSnap.data.data || []) : null;
      var hourlySnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, 'today', 'hourly');
      if (hourlySnap) {
        state.cache.hourly = hourlySnap.data.data || [];
        renderHourlyChart(state.cache.hourly);
        hit.hourly = true;
      } else {
        state.cache.hourly = null;
      }
    }
    // 模型分布 + 明细表（byModel 快照）
    var byModelSnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'byModel');
    if (byModelSnap) {
      state.cache.model = byModelSnap.data.data || [];
      state.tableRows = state.cache.model;
      renderModelChart(state.cache.model);
      renderTable(state.cache.model);
      renderCreditKpi(state.cache.model);
      hit.model = true;
    } else {
      state.cache.model = null;
      state.tableRows = [];
    }
    // 供应商分布
    var byProviderSnap = CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'byProvider');
    if (byProviderSnap) {
      state.cache.provider = byProviderSnap.data.data || [];
      renderProviderChart(state.cache.provider);
      hit.provider = true;
    } else {
      state.cache.provider = null;
    }
    // 月进度条（统一读 month:byModel，兼容历史遗留键 month:byModelMonth；独立于当前分页缓存状态）
    var monthSnap = readLatestMonthByModel(state.cfg.gatewayBaseUrl);
    if (monthSnap) {
      state.cache.byModelMonth = monthSnap.data.data || [];
      renderQuotaBar(state.cache.byModelMonth);
      // 趋势图可能已先用 daily 快照渲染，本月逐日 Credit 到达后补一次折线
      if (hit.trend) renderTrendChart(state.cache.trend);
    }
    return hit;
  }

  /** 受限/失败时标注数据来源为缓存：所有卡片若为快照渲染，在 Header 时间处汇总标注 */
  function renderStatusFromCache() {
    var parts = [];
    if (CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'summary')) parts.push('KPI');
    if (CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'byModel')) parts.push('明细');
    if (CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'byProvider')) parts.push('分布');
    return parts.length > 0;
  }

  function handleTrend(dailyResult) {
    if (dailyResult.status === 'fulfilled') {
      var rows = dailyResult.value.data || [];
      CACHE.saveUsage(state.cfg.gatewayBaseUrl, state.period, 'daily', dailyResult.value);
      state.cache.trend = rows;
      renderTrendChart(rows);
      return 'live';
    } else {
      var snap = CACHE.readUsage(state.cfg.gatewayBaseUrl, state.period, 'daily');
      if (snap) {
        state.cache.trend = snap.data.data || [];
        renderTrendChart(state.cache.trend);
        return 'cache';
      } else {
        // 无当前周期快照：清空趋势缓存，避免后续 Credit 补渲染把上一周期数据画回来
        state.cache.trend = null;
        setCardState($('card-trend'), 'error', dailyResult.reason && dailyResult.reason.message, retryNow);
        return false;
      }
    }
  }

  function handleHourly(hourlyResult) {
    if (hourlyResult && hourlyResult.status === 'fulfilled') {
      var rows = hourlyResult.value.data || [];
      CACHE.saveUsage(state.cfg.gatewayBaseUrl, 'today', 'hourly', hourlyResult.value);
      state.cache.hourly = rows;
      renderHourlyChart(rows);
      return 'live';
    } else {
      var snap = CACHE.readUsage(state.cfg.gatewayBaseUrl, 'today', 'hourly');
      if (snap) {
        state.cache.hourly = snap.data.data || [];
        renderHourlyChart(state.cache.hourly);
        return 'cache';
      } else {
        setCardState($('card-hourly'), 'error', hourlyResult && hourlyResult.reason && hourlyResult.reason.message, retryNow);
        return false;
      }
    }
  }

  // ---------- 图表渲染 ----------
  function fmt() {
    return {
      abbrev: function (v) { return F.abbrev(v, state.cfg.numberStyle); },
      fullNumber: F.fullNumber, shortDate: F.shortDate, hourLabel: F.hourLabel,
      hitRate: F.hitRate, credit: F.credit
    };
  }

  var creditHistory = window.BRU.creditHistory || null;
  var historyAccount = null;

  function historyFor(cfg) {
    if (!creditHistory) return null;
    var basis = creditBasis();
    // 账本按口径分开存：两种口径的数字不能混进同一条历史
    if (!historyAccount || historyAccount.url !== cfg.gatewayBaseUrl || historyAccount.apiKey !== cfg.apiKey ||
        historyAccount.basis !== basis) {
      var account = { url: cfg.gatewayBaseUrl, apiKey: cfg.apiKey, basis: basis, ledger: {} };
      historyAccount = account;
      account.ready = creditHistory.storeKey(cfg).then(function (key) {
        account.key = basis === 'gateway' && key ? key + '.gateway' : key;
        account.ledger = creditHistory.read(account.key);
      });
    }
    return historyAccount;
  }

  function updateCreditHistory(cfg, period, result, startedAt) {
    if (!creditHistory) return;
    var at = Date.now(), today = creditHistory.dateAt(at);
    if (cfg.apiKey !== state.cfg.apiKey || cfg.gatewayBaseUrl !== state.cfg.gatewayBaseUrl ||
        today !== creditHistory.dateAt(startedAt)) return;
    var account = historyFor(cfg);
    if (!account) return;
    account.ready.then(function () {
      if (account !== historyAccount) return;
      // 等待期间切换了口径：historyRows/historySeries 按实时口径换算，不能写进旧口径账本
      if (account.basis !== creditBasis()) return;
      if (account.key) Object.assign(account.ledger, creditHistory.read(account.key));
      var month = period === 'month' ? result.byModel : result.byModelMonth;
      if (month && month.status === 'fulfilled') {
        creditHistory.record(account.ledger, historyRows(month.value.data), creditHistory.range(today.slice(0, 7) + '-01', today), at, false);
      }
      if (period === 'today' && result.byModel && result.byModel.status === 'fulfilled') {
        creditHistory.record(account.ledger, historyRows(result.byModel.value.data), [today], at, true);
      }
      if (result.dailyCredit && result.dailyCredit.status === 'fulfilled') {
        creditHistory.recordReported(account.ledger, historySeries(result.dailyCredit.value.data), at);
      }
      creditHistory.save(account.key, account.ledger);
    });
  }

  /**
   * 每日 Credit 历史账本的输入。成本价口径直接用后端行；网关系数口径换成按网关系数算好的行
   * （只带 credit / daily[].credit / total_tokens，history 模块据此记账，不做分项分摊）。
   * 归属规则与 gatewayRowStat 一致：有厂商拆分逐厂商精确，否则按窗口主力厂商推测。
   */
  function historyRows(rows) {
    if (creditBasis() !== 'gateway') return rows;
    return (rows || []).map(function (r) {
      var daily = (r.daily || []).map(function (d, i) {
        var cells, sum = 0, has = false;
        if (r.routes && r.routes.length) {
          cells = r.routes.map(function (rt) {
            var rd = rt.daily && (rt.daily[i] && rt.daily[i].date === d.date ? rt.daily[i] : null);
            return [rd ? rd.total_tokens || 0 : 0, rt.provider];
          });
        } else {
          cells = [[d.total_tokens || 0, dominantProvider()]];
        }
        cells.forEach(function (cell) {
          var c = routeCreditOn(r.model, cell[1], d.date);
          if (c !== null) { has = true; sum += cell[0] * c / 1e6; }
        });
        return { date: d.date, credit: has ? sum : null };
      });
      return { model: r.model, total_tokens: r.total_tokens || 0, credit: modelCreditUsage(r), daily: daily };
    });
  }

  /** daily-credit 序列在当前口径下的记账输入；网关系数口径下只保留能算出数值的日期（null 不入账） */
  function historySeries(rows) {
    if (creditBasis() !== 'gateway') return rows;
    var out = [];
    (rows || []).forEach(function (d) {
      var v = seriesCredit(d, d.date);
      if (v !== null) out.push({ date: d.date, credit: v });
    });
    return out;
  }

  function renderTrendChart(rows) {
    var card = $('card-trend');
    var note = $('chart-trend-note');
    if (!rows.length) { if (note) hide(note); setCardState(card, 'empty'); return; }
    setCardState(card, 'ready');
    state.cache.trendPeriod = state.period;
    // 优先用 daily-credit（与横轴同日期范围，含跨月日期）；旧后端/请求失败/该口径算不出时回退本月 by-model
    var creditReady = state.cache.creditTrend !== null && state.cache.creditTrendPeriod === state.period;
    var creditByDate = {};
    if (creditReady) {
      state.cache.creditTrend.forEach(function (d) {
        if (!d) return;
        var v = seriesCredit(d, d.date);
        if (v !== null) creditByDate[d.date] = v;
      });
    }
    if (Object.keys(creditByDate).length) {
      if (note) hide(note);
    } else {
      creditByDate = buildDailyCreditMap(state.cache.byModelMonth);
      if (note) {
        if (dailyCreditEstimated.any) {
          note.textContent = '⚠ 服务端未返回每日 Credit（可能计算超时或接口未下发），图中 Credit 为本地按展示系数估算，仅供参考';
          note.title = EST_TIP + '\n涉及模型：' + dailyCreditEstimated.models.join('、');
          show(note);
        } else {
          note.textContent = '';
          note.title = '';
          hide(note);
        }
      }
    }
    CH.setOption('trend', $('chart-trend'), CH.trendOption(rows, fmt(), creditByDate, { limit: toNum(state.cfg.dailyCreditLimit) }));
  }

  /** 逐日 Credit / 目录系数晚到后补画趋势图；只补当前周期，避免把上一周期缓存画回来 */
  function rerenderTrendWithCredit() {
    if (state.cache.trend && state.cache.trendPeriod === state.period) {
      renderTrendChart(state.cache.trend);
    }
  }

  function renderHourlyChart(rows) {
    var card = $('card-hourly');
    if (!rows.length) { setCardState(card, 'empty'); return; }
    setCardState(card, 'ready');
    var creditByTs = null;
    if (state.cache.hourlyCredit) {
      creditByTs = {};
      state.cache.hourlyCredit.forEach(function (d) {
        if (!d) return;
        var v = seriesCredit(d, dateOfTs(d.ts));
        if (v !== null) creditByTs[d.ts] = v;
      });
      // 网关系数口径下旧后端的 hourly-credit 没有 groups、算不出值：不画空折线
      if (!Object.keys(creditByTs).length) creditByTs = null;
    }
    CH.setOption('hourly', $('chart-hourly'), CH.hourlyOption(rows, fmt(), creditByTs));
  }

  function renderModelChart(list) {
    var card = $('card-model');
    if (!list.length) { setCardState(card, 'empty'); return; }
    setCardState(card, 'ready');
    state.cache.modelPeriod = state.period;
    // 图例/坐标轴也统一用展示名（'其他（N 个模型）' 这类聚合项不含 id，映射后原样保留）；
    // 传入图表宽度供 y 轴标签区自适应，避免长名称被截断或挤压柱状区
    var el = $('chart-model');
    CH.setOption('model', el, CH.modelBarOption(withDisplayNames(list), fmt(), el ? el.clientWidth : 0));
  }

  function renderProviderChart(list) {
    var card = $('card-provider');
    if (!list.length) { setCardState(card, 'empty'); return; }
    setCardState(card, 'ready');
    state.cache.providerPeriod = state.period;
    CH.setOption('provider', $('chart-provider'), CH.providerDonutOption(list, fmt()));
    // 网关系数口径下，厂商分布决定了「无厂商拆分」的用量按哪家路由取系数：
    // 厂商数据晚于 by-model 到达时，把依赖它的 Credit 视图按最新归属重算一遍
    if (creditBasis() === 'gateway' && state.cache.model) renderCreditViews();
  }

  /** 用当前口径与厂商归属重算全部 Credit 视图（口径切换 / 厂商数据晚到 / 目录晚到时调用） */
  function renderCreditViews() {
    if (state.cache.model) {
      renderCreditKpi(state.cache.model);
      renderTable(state.cache.model);
    } else {
      renderCreditKpi([]);
    }
    rerenderTrendWithCredit();
    if (state.period === 'today' && state.cache.hourly) renderHourlyChart(state.cache.hourly);
    if (state.cache.byModelMonth !== undefined) renderQuotaBar(state.cache.byModelMonth);
  }

  /** 主题切换后用缓存数据重建图表 */
  function renderCachedCharts() {
    if (state.cache.trend && state.cache.trendPeriod === state.period) renderTrendChart(state.cache.trend);
    if (state.cache.hourly && state.period === 'today') renderHourlyChart(state.cache.hourly);
    if (state.cache.model && state.cache.modelPeriod === state.period) renderModelChart(state.cache.model);
    if (state.cache.provider && state.cache.providerPeriod === state.period) renderProviderChart(state.cache.provider);
  }

  // ---------- 可用模型目录（/v1/models） ----------
  /** 当前 state.modelCatalog 是否来自本次会话成功同步（而非 403 回退缓存） */
  function isFreshCatalog() {
    return state.catalogSyncedAt && (Date.now() - state.catalogSyncedAt.getTime()) < 5 * 60 * 1000;
  }

  /**
   * 本地 Credit 系数覆盖（config.js → creditOverrides）：网关 /v1/models 目录里没有系数（或系数不对）的模型，
   * 用量本来不计入 Credit 合计（面板会提示「N 个模型缺 Credit 系数」）。这里按「模型 ID → 系数」补上/覆盖，
   * 键要写用量明细（by-model）里出现的模型 ID。值支持三种写法：
   *   1.5                            数字：当日系数
   *   'glm-5.2'                      字符串：沿用目录里另一个模型/路由的系数与版本历史
   *   { credit: 1.5, history: [{from, credit}] }   系数 + 版本历史（只给历史时，当日系数取最后一条已生效的）
   * 写错的条目（校验层会报）或参照模型不存在时保持原样，不生效。
   */
  function applyCreditOverrides(models) {
    var ov = state.creditOverrides || {};
    var ids = Object.keys(ov);
    if (!ids.length) return models;
    var out = models.slice();
    ids.forEach(function (id) {
      var val = ov[id], spec = null, i;
      if (typeof val === 'number') spec = { credit: val };
      else if (typeof val === 'string') {
        for (i = 0; i < out.length; i++) {
          if (out[i].id === val) { spec = { credit: out[i].credit, history: out[i].creditHistory, alias: val }; break; }
        }
      } else if (val && typeof val === 'object') {
        spec = { credit: val.credit, history: val.history };
      }
      if (!spec) return;
      var idx = -1;
      for (i = 0; i < out.length; i++) if (out[i].id === id) idx = i;
      var m = idx < 0 ? { id: id, credit: null, creditHistory: [] } : Object.assign({}, out[idx]);
      if (spec.history && spec.history.length) {
        m.creditHistory = spec.history.map(function (e) {
          return { from: String(e.from), credit: Number(e.credit) };
        }).sort(function (a, b) { return a.from < b.from ? -1 : (a.from > b.from ? 1 : 0); });
      }
      if (typeof spec.credit === 'number') m.credit = spec.credit;
      else if (m.creditHistory.length) {
        var today = F.todayStr();
        m.credit = null;
        m.creditHistory.forEach(function (e) { if (e.from <= today) m.credit = e.credit; });
      } else return;
      m.localOverride = spec.alias ? '沿用 ' + spec.alias : true;
      if (idx < 0) out.push(m); else out[idx] = m;
    });
    return out;
  }

  /** 落库模型目录并构建 Credit 映射（models: [{id, name, credit, creditHistory}]）；返回合并本地覆盖后的目录 */
  function setModelCatalog(models) {
    models = applyCreditOverrides(models || []);
    state.modelCatalog = models;
    state.autoAlias = {};   // 目录变了，裸 ID / 路由解析缓存全部失效
    state.routeAlias = {};
    var cur = {}, hist = {}, byId = {};
    models.forEach(function (m) {
      if (m && m.id) { cur[m.id] = m.credit; hist[m.id] = m.creditHistory || []; byId[m.id] = m; }
    });
    state.creditMap = cur;
    state.creditHistMap = hist;
    state.catalogById = byId;
    return models;
  }

  // ---------- 模型 id → 展示名（主体区与侧栏统一显示名称） ----------
  /** 模型标识归一化：去厂商前缀（`vendor/`）与分隔符后转小写，
   *  用于容忍 gateway 两侧命名不完全一致（大小写、`-`/`_`/`.`/空格、前缀方向不同） */
  function normModelKey(s) {
    if (!s) return '';
    s = String(s).toLowerCase();
    var slash = s.lastIndexOf('/');
    if (slash >= 0) s = s.slice(slash + 1);
    return s.replace(/[\s\-_.]+/g, '');
  }

  /**
   * 在目录里查 by-model / 图表用的模型 label：先按实际 provider 匹配同名归一化模型，
   * 旧后端无 provider 时再按「精确 → 厂商前缀 → 归一化」从宽匹配。
   * 这样可避免同一模型存在多个厂商目录项时，仅凭目录顺序选错厂商。
   * 都查不到（目录外模型）返回 null。
   */
  var MODEL_PROVIDER_ALIASES = {
    '火山': ['volcengine', 'ark'],
    '智谱': ['zhipu', 'bigmodel'],
    '百炼': ['dashscope', 'aliyun', 'alibabacloud'],
    '稀宇': ['minimax'],
    '腾讯': ['tencent'],
    '百度': ['baidu', 'qianfan'],
    '月之暗面': ['moonshot']
  };

  function catalogMatchesProvider(m, provider) {
    if (!m || !m.id || !provider) return false;
    var aliases = [String(provider).toLowerCase()].concat(MODEL_PROVIDER_ALIASES[provider] || []);
    var id = String(m.id).toLowerCase();
    var slash = id.indexOf('/');
    var prefix = slash >= 0 ? id.slice(0, slash) : '';
    var owner = String(m.ownedBy || m.owned_by || '').toLowerCase();
    return aliases.some(function (alias) {
      return prefix === alias || owner === alias;
    });
  }

  /** 候选去重后唯一才返回：命中多条同名目录项（多厂商/多前缀歧义）时返回 null，不按目录顺序猜 */
  function uniqueCatalogHit(cands) {
    var seen = {}, out = [];
    for (var i = 0; i < cands.length; i++) {
      var c = cands[i];
      if (!c || !c.id) continue;
      var id = String(c.id);
      if (seen[id]) continue;
      seen[id] = 1;
      out.push(c);
    }
    return out.length === 1 ? out[0] : null;
  }

  function findCatalogModel(label, provider) {
    var list = state.modelCatalog || [];
    if (!label) return null;
    var lower = String(label).toLowerCase();
    var i, m, idLower, cands;
    var key = normModelKey(label);
    // 有实际供应商时优先按 provider 归属（label 自带前缀与实际厂商冲突时以实际厂商为准）：
    // 先「精确 ID + provider」，再「同名 + provider」；同厂商多个前缀歧义时不猜
    if (provider && key) {
      cands = [];
      for (i = 0; i < list.length; i++) {
        m = list[i];
        if (m && m.id && String(m.id).toLowerCase() === lower && catalogMatchesProvider(m, provider)) cands.push(m);
      }
      if (cands.length) return uniqueCatalogHit(cands);
      cands = [];
      for (i = 0; i < list.length; i++) {
        m = list[i];
        if (m && m.id && normModelKey(m.id) === key && catalogMatchesProvider(m, provider)) cands.push(m);
      }
      if (cands.length) return uniqueCatalogHit(cands);
    }
    // 无 provider（旧后端 / 厂商无法判断）时只在候选唯一时才认，歧义不猜
    for (i = 0; i < list.length; i++) {
      m = list[i];
      if (m && m.id && String(m.id).toLowerCase() === lower) return m;
    }
    // label = 厂商/目录id：label 自带厂商前缀，目录条目唯一才认
    cands = [];
    for (i = 0; i < list.length; i++) {
      m = list[i];
      if (!m || !m.id) continue;
      idLower = String(m.id).toLowerCase();
      if (lower.length > idLower.length && lower.slice(-idLower.length) === idLower &&
          lower.charAt(lower.length - idLower.length - 1) === '/') {
        cands.push(m);
      }
    }
    if (cands.length) return uniqueCatalogHit(cands);
    // 目录id = 厂商/label 与归一化同名：同名多厂商条目时不猜（否则会按目录顺序错挂到别家）
    cands = [];
    for (i = 0; i < list.length; i++) {
      m = list[i];
      if (!m || !m.id) continue;
      idLower = String(m.id).toLowerCase();
      if (idLower.length > lower.length && idLower.slice(-lower.length) === lower &&
          idLower.charAt(idLower.length - lower.length - 1) === '/') {
        cands.push(m);
      }
      if (key && normModelKey(m.id) === key) cands.push(m);
    }
    return uniqueCatalogHit(cands);
  }

  /** 模型 label → 展示名：命中目录且该模型有 name 时用 name；
   *  目录外或未下发 name 时原样返回 label（退化为 id，与改造前一致） */
  function modelDisplayName(label, provider) {
    if (!label) return label;
    var m = findCatalogModel(label, provider);
    if (!m) return label;
    var name = catalogLabel(m);
    return name || label;
  }

  // 排查用：浏览器控制台执行 __BRU_DEBUG_MODELS() 可查看「目录 id / 用量里的 label / 匹配结果」，
  // 用于定位「左侧有名称、右侧仍显示 id」这类命名不一致问题（不影响正常渲染）
  window.__BRU_DEBUG_MODELS = function () {
    var list = state.cache.model || [];
    var catalogIds = (state.modelCatalog || []).map(function (m) { return m.id; });
    return {
      catalogSize: catalogIds.length,
      catalogIds: catalogIds,
      rows: list.map(function (r) {
        var hit = findCatalogModel(r.model, r.provider);
        return {
          usageLabel: r.model,
          provider: r.provider || null,
          matchedCatalogId: hit ? hit.id : null,
          displayName: hit ? catalogLabel(hit) : null
        };
      })
    };
  };

  /** 批量取展示名：同一模型可能被不同厂商前缀拆成多行（volcengine/x 与 x），
   *  映射后会出现同名无法区分——这类冲突保留名称、补厂商前缀消歧（X（volcengine）），
   *  既满足「统一显示名称」又不至于出现两行一模一样 */
  function displayNamesFor(list) {
    // 每个 label 只查一次目录：展示名、未匹配告警、重名消歧共用同一份命中结果
    var hits = list.map(function (r) { return findCatalogModel(r.model, r.provider); });
    var names = list.map(function (r, i) {
      if (!r.model) return r.model;
      return hits[i] ? (catalogLabel(hits[i]) || r.model) : r.model;
    });
    // 目录非空却匹配不上的 label：大概率是两侧命名差异，打到控制台便于排查（不影响展示）
    if (state.modelCatalog && state.modelCatalog.length) {
      var unmatched = list.filter(function (r, i) { return !hits[i]; });
      if (unmatched.length) {
        console.warn('[BRU] 以下模型未能与 /v1/models 目录唯一对应（目录外，或同名多厂商条目歧义），暂显示原始 id：',
          unmatched.map(function (r) { return r.model; }),
          '目录 id 示例：', state.modelCatalog.slice(0, 5).map(function (m) { return m.id; }));
      }
    }
    var counts = {};
    names.forEach(function (n) { counts[n] = (counts[n] || 0) + 1; });
    var hitCount = {};
    hits.forEach(function (h) { if (h && h.id) hitCount[h.id] = (hitCount[h.id] || 0) + 1; });
    return names.map(function (n, i) {
      if (counts[n] <= 1) return n;
      // 消歧优先用最终命中的目录 ID 前缀（实际供应商）；
      // 多行命中同一目录项时该前缀无法区分，退回行自身 label 前缀，避免出现两行一模一样
      var hit = hits[i];
      var label = String((hit && hit.id && hitCount[hit.id] <= 1) ? hit.id : (list[i].model || ''));
      var slash = label.indexOf('/');
      return slash > 0 ? n + '（' + label.slice(0, slash) + '）' : n;
    });
  }

  /** 图表用：把 list 里每条记录的 model 换成展示名（其余字段原样保留） */
  function withDisplayNames(list) {
    var names = displayNamesFor(list);
    return list.map(function (r, i) {
      var copy = Object.assign({}, r);
      copy.model = names[i];
      return copy;
    });
  }

  // ---------- 目录排序（模型 / Credit 系数 / 生效日期，各自三态：不排序 → 正序 → 倒序） ----------
  // 三个维度互斥：同一时刻只有一个维度参与排序，其余回到「不排序」；
  // 同维度内正/倒序也互斥，一个按钮循环三态。取值：none / model-asc / model-desc / credit-asc / credit-desc / date-asc / date-desc
  var CATALOG_SORT_STORE = 'blueregion-usage.catalog-sort.v1';
  var CATALOG_SORT_STATES = ['none', 'model-asc', 'model-desc', 'credit-asc', 'credit-desc', 'date-asc', 'date-desc'];
  // 旧版本（四按钮独立正/倒序）的存储值迁移，避免升级后丢失用户选择
  var CATALOG_SORT_LEGACY = { 'name-asc': 'model-asc', 'name-desc': 'model-desc' };
  var CATALOG_SORT_NAMES = { model: '模型', credit: 'Credit 系数', date: '生效日期' };
  /** 各列首次点击（从其他列或不排序切入）的默认方向：生效日期默认倒序（最新在前），其余列默认正序 */
  var CATALOG_SORT_FIRST_DIR = { model: 1, credit: 1, date: -1 };

  /** 读取上次选择的排序状态；localStorage 不可用或值非法时回落「Credit 系数正序」（便宜在前） */
  function readCatalogSort() {
    try {
      var v = window.localStorage.getItem(CATALOG_SORT_STORE);
      if (CATALOG_SORT_LEGACY[v]) v = CATALOG_SORT_LEGACY[v];
      if (v && CATALOG_SORT_STATES.indexOf(v) >= 0) return v;
    } catch (e) { /* localStorage 不可用：用默认值 */ }
    return 'credit-asc';
  }

  /** 记住排序状态（失败静默：仅本次会话有效） */
  function saveCatalogSort(v) {
    try { window.localStorage.setItem(CATALOG_SORT_STORE, v); } catch (e) { /* ignore */ }
  }

  /** 解析排序状态为 { key, dir }（key: model/credit/date，dir: 1 正序 / -1 倒序；不排序时 key=null） */
  function parseCatalogSort(v) {
    if (v !== 'none' && CATALOG_SORT_STATES.indexOf(v) >= 0) {
      return { key: v.slice(0, v.indexOf('-')), dir: v.slice(-3) === 'asc' ? 1 : -1 };
    }
    return { key: null, dir: 0 };
  }

  /** 三态循环：切到另一维度 → 该维度默认方向（日期倒序，其余正序）；
   *  同维度 默认方向 → 反方向 → 不排序 → 默认方向 */
  function nextCatalogSort(key) {
    var cur = parseCatalogSort(state.catalogSort);
    var firstDir = CATALOG_SORT_FIRST_DIR[key] || 1;
    if (cur.key !== key) return key + (firstDir === 1 ? '-asc' : '-desc');
    if (cur.dir === firstDir) return key + (firstDir === 1 ? '-desc' : '-asc');
    return 'none';
  }

  /** 模型展示名：优先 /v1/models 的 name，缺失（旧后端未下发）时回退 id */
  function catalogLabel(m) {
    if (!m) return '';
    var n = (typeof m.name === 'string') ? m.name.trim() : '';
    return n || m.id || '';
  }

  /** 某模型「当前生效系数」对应的生效日期（credit_history 中最后一条 from <= 今天）；
   *  无历史/首条尚未生效时返回空串（生效日期列显示 `--`） */
  function currentCreditFrom(modelId) {
    var hist = state.creditHistMap[modelId];
    if (!hist || !hist.length) return '';
    var today = F.todayStr();
    var from = '';
    for (var i = 0; i < hist.length; i++) {
      if (hist[i].from <= today) from = hist[i].from; else break;  // 历史按 from 升序
    }
    return from;
  }

  /** 模型名比较：按展示名比较（与列表所见一致），大小写不敏感；
   *  同名不同大小写时按原串定序，保证结果稳定 */
  function compareCatalogName(a, b) {
    var na = catalogLabel(a), nb = catalogLabel(b);
    var ka = na.toLowerCase(), kb = nb.toLowerCase();
    return ka > kb ? 1 : ka < kb ? -1 : (na > nb ? 1 : -1);
  }

  /** 模型当前生效 Credit 系数（无则 null） */
  function catalogCredit(m) {
    return (m && typeof m.credit === 'number') ? m.credit : null;
  }

  /** 模型当前生效系数对应的生效日期（缺失为空串） */
  function catalogDate(m) {
    return m ? currentCreditFrom(m.id) : '';
  }

  /** 正则命中的 YYYY-MM-DD 是否为真实日历日：Date.UTC 会把 2026-02-30 进位成 3 月 2 日，需回读校验 */
  function isRealDateParts(m) {
    var y = +m[1], mo = +m[2], d = +m[3];
    var dt = new Date(Date.UTC(y, mo - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
  }

  /** 生效日期距今的天数分级（自然日）：1 = 7日内（<=7天，深绿加粗+淡绿底）/
   *  2 = 7-30天（<=30天，深绿+淡绿底）/ 3 = 30-90天（<=90天，深绿无底）/
   *  4 = 大于90天（灰色无底）；缺失、格式/日历非法或未来日期返回 0（不参与分级） */
  function catalogDateAgeTier(from) {
    if (!from) return 0;
    var fm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(from));
    var tm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(F.todayStr());
    if (!fm || !tm || !isRealDateParts(fm) || !isRealDateParts(tm)) return 0;
    var age = Math.floor((Date.UTC(+tm[1], +tm[2] - 1, +tm[3]) -
      Date.UTC(+fm[1], +fm[2] - 1, +fm[3])) / 86400000);
    if (!isFinite(age) || age < 0) return 0;
    if (age <= 7) return 1;
    if (age <= 30) return 2;
    if (age <= 90) return 3;
    return 4;
  }

  /** 按排序状态比较两个模型：同值/无值时以模型名正序兜底，
   *  系数或生效日期缺失的模型恒排末尾（不随正/倒序翻转） */
  function compareCatalog(a, b, sortState) {
    var s = parseCatalogSort(sortState);
    if (!s.key) return 0;
    if (s.key === 'model') return compareCatalogName(a, b) * s.dir;
    if (s.key === 'date') {
      var da = catalogDate(a), db = catalogDate(b);
      if (!da) return db ? 1 : compareCatalogName(a, b);
      if (!db) return -1;
      return (da === db) ? compareCatalogName(a, b) : (da > db ? 1 : -1) * s.dir;
    }
    var va = catalogCredit(a), vb = catalogCredit(b);
    if (va === null) return vb === null ? compareCatalogName(a, b) : 1;
    if (vb === null) return -1;
    return (va === vb) ? compareCatalogName(a, b) : (va - vb) * s.dir;
  }

  /** 同步三列表头（三态按钮）的箭头/高亮/title，以及网格悬停说明 */
  function syncCatalogSortUI() {
    var cur = parseCatalogSort(state.catalogSort);
    Array.prototype.forEach.call(document.querySelectorAll('#catalog-list .catalog-list-head .cat-col'), function (b) {
      var key = b.getAttribute('data-cat-sort');
      var dir = (cur.key === key) ? cur.dir : 0;
      var arrow = b.querySelector('.cat-sort-dir');
      if (arrow) arrow.textContent = dir === 1 ? '↑' : dir === -1 ? '↓' : '↕';
      b.classList.toggle('active', dir !== 0);
      b.setAttribute('aria-pressed', dir !== 0 ? 'true' : 'false');
      b.setAttribute('aria-label', CATALOG_SORT_NAMES[key] + '，当前' +
        (dir === 1 ? '正序' : dir === -1 ? '倒序' : '未排序') + '，点击切换排序');
      var firstDir = CATALOG_SORT_FIRST_DIR[key] || 1;
      var firstText = firstDir === 1 ? '正序' : '倒序';
      var secondText = firstDir === 1 ? '倒序' : '正序';
      b.title = (dir === 0 ? '当前：不排序，点击切为' + firstText
        : dir === firstDir ? '当前：' + firstText + '，点击切为' + secondText
        : '当前：' + secondText + '，点击切为不排序') + '（按' + CATALOG_SORT_NAMES[key] + '排序）';
    });
    // 不再给列表容器挂 title：鼠标悬停模型名时它会和详情浮层同时弹出（原生 tooltip 与自定义层叠在一起）
  }

  // ---------- 可用模型栏：展开 / 收起到侧边 ----------
  var CATALOG_RAIL_STORE = 'blueregion-usage.catalog-rail.v1';
  // 与 CSS 断点一致：<1200px 侧栏改为通铺在内容上方，默认收起
  var CATALOG_RAIL_NARROW = '(max-width: 1199px)';
  var railResizeTimer = null;
  var headerResizeObserver = null;

  /** 页头是 sticky 的：把页头高度写进 CSS 变量 --panel-header-h，
   *  侧栏 sticky 时停靠在页头下方（否则滚动后会被页头盖住） */
  function watchHeaderHeight() {
    var header = document.querySelector('.panel-header');
    if (!header) return;
    var apply = function () {
      document.documentElement.style.setProperty('--panel-header-h', header.offsetHeight + 'px');
    };
    apply();
    if (headerResizeObserver) headerResizeObserver.disconnect();
    if (window.ResizeObserver) {
      headerResizeObserver = new ResizeObserver(apply);
      headerResizeObserver.observe(header);
    } else {
      window.addEventListener('resize', apply);
    }
  }

  /** 读取侧栏展开状态；没存过时桌面默认展开、窄屏默认收起（窄屏侧栏会挤占主内容） */
  function readRailCollapsed() {
    try {
      var v = window.localStorage.getItem(CATALOG_RAIL_STORE);
      if (v === 'collapsed') return true;
      if (v === 'open') return false;
    } catch (e) { /* localStorage 不可用：用默认值 */ }
    return window.matchMedia ? window.matchMedia(CATALOG_RAIL_NARROW).matches : false;
  }

  /** 应用侧栏展开/收起；persist=true 时记住选择（按钮文案、aria 与图表重排一并处理） */
  function applyRailState(collapsed, persist) {
    var rail = $('card-catalog');
    if (!rail) return;
    rail.classList.toggle('collapsed', collapsed);
    // 内容居中补偿按侧栏实际占宽计算，收起时同步给 CSS 变量
    var shell = document.querySelector('.panel-shell');
    if (shell) shell.classList.toggle('rail-collapsed', collapsed);
    var btn = $('catalog-toggle');
    if (btn) {
      btn.textContent = collapsed ? '»' : '«';
      btn.title = collapsed ? '展开可用模型栏' : '收起到侧边';
      btn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    }
    if (persist) {
      try {
        window.localStorage.setItem(CATALOG_RAIL_STORE, collapsed ? 'collapsed' : 'open');
      } catch (e) { /* ignore */ }
    }
    // 主内容宽度变了：ResizeObserver 通常已触发重排，这里在宽度动画结束后再兜底一次；
    // 展开后名称可用宽度恢复，需重算字号（收起时 onCatalogResize 内部会跳过）
    clearTimeout(railResizeTimer);
    railResizeTimer = setTimeout(function () {
      if (window.BRU && window.BRU.charts) window.BRU.charts.resizeAll();
      onCatalogResize();
    }, 220);
  }

  function initCatalogRail() {
    applyRailState(readRailCollapsed(), false);
    var btn = $('catalog-toggle');
    if (btn) {
      btn.addEventListener('click', function () {
        applyRailState(!$('card-catalog').classList.contains('collapsed'), true);
      });
    }
    // 侧栏展收/窗口缩放会改变名称可用宽度，重跑一次字号自适应
    window.addEventListener('resize', onCatalogResize);
  }

  // ---------- 模型详情（浮层内容构建） ----------

  /** 详情里的一行「标签 + 值」：值为空显示 —，mono 用于 id 这类等宽内容 */
  function mdlRow(label, value, opts) {
    var row = document.createElement('div');
    row.className = 'mdl-row';
    var dt = document.createElement('dt');
    dt.textContent = label;
    var dd = document.createElement('dd');
    var empty = (value === null || value === undefined || value === '');
    dd.textContent = empty ? '—' : String(value);
    var cls = [];
    if (empty) cls.push('mdl-muted');
    if (opts && opts.mono) cls.push('mono');
    if (cls.length) dd.className = cls.join(' ');
    row.appendChild(dt);
    row.appendChild(dd);
    return row;
  }

  function mdlSubTitle(text, action) {
    var el = document.createElement('div');
    el.className = 'mdl-sub';
    var label = document.createElement('span');
    label.textContent = text;
    el.appendChild(label);
    if (action) el.appendChild(action);
    return el;
  }

  /** 复制文本到剪贴板：Clipboard API 仅在安全上下文可用，不可用或被拒时退回 execCommand */
  function copyText(text) {
    function legacy() {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;top:-1000px;left:0;opacity:0;overflow:hidden';
      document.body.appendChild(ta);
      ta.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      document.body.removeChild(ta);
      return ok;
    }
    if (navigator.clipboard && window.isSecureContext) {
      return navigator.clipboard.writeText(text).then(function () { return true; }, legacy);
    }
    return Promise.resolve(legacy());
  }

  /** 复制按钮：点一下把 getText() 的内容写入剪贴板，结果直接反馈在按钮文字上；
   *  复制失败时交给 onFail 兜底（选中原文，方便手动复制） */
  function mdlCopyButton(getText, onFail) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-sm mdl-copy';
    btn.textContent = '复制';
    var timer = null;
    btn.addEventListener('click', function () {
      copyText(getText()).then(function (ok) {
        btn.textContent = ok ? '已复制' : '复制失败';
        clearTimeout(timer);
        timer = setTimeout(function () { btn.textContent = '复制'; }, 1500);
        if (!ok && onFail) onFail();
      });
    });
    return btn;
  }

  /** 选中某元素的全部文本 */
  function selectNodeText(node) {
    var sel = window.getSelection();
    if (!sel || !document.createRange) return;
    var range = document.createRange();
    range.selectNodeContents(node);
    sel.removeAllRanges();
    sel.addRange(range);
  }

  var toastTimer = null;
  function showToast(msg) {
    var el = $('toast');
    if (!el || !msg) return;
    el.textContent = msg;
    show(el);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { hide(el); }, 2000);
  }

  /** 复用既有 copyText 并在复制完成时弹出轻提示 */
  function copyWithToast(text, successMsg) {
    if (!text) return;
    copyText(String(text)).then(function (ok) {
      if (ok) showToast(successMsg || '已复制到剪贴板');
      else showToast('复制失败，请手动选中复制');
    });
  }

  // ---------- 其他字段的 JSON 输出 ----------
  var EXTRAS_JSON_MAX_LINES = 60;   // 缩进后的 JSON 超过该行数时回退成单行 JSON，避免悬浮层被撑爆

  /** 旧缓存里对象/数组已被折成 JSON 字符串：能解析回结构就解析，解析不了按字符串保留 */
  function reviveExtrasValue(v) {
    if (typeof v !== 'string') return v;
    try {
      var p = JSON.parse(v);
      return (p && typeof p === 'object') ? p : v;
    } catch (e) { return v; }
  }

  /** 其他字段整段按 JSON 输出：缩进 2 空格的结构化文本；过长时回退成单行 JSON */
  function buildExtrasJson(extras) {
    var obj = {};
    Object.keys(extras).forEach(function (k) { obj[k] = reviveExtrasValue(extras[k]); });
    var pretty = JSON.stringify(obj, null, 2);
    var pre = document.createElement('pre');
    pre.className = 'mdl-extras-json';
    pre.textContent = pretty.split('\n').length > EXTRAS_JSON_MAX_LINES ? JSON.stringify(obj) : pretty;
    return pre;
  }

  // ---------- 模型详情浮层（悬停模型名即出；触屏/键盘用点击或聚焦同样可见） ----------
  // 悬停模型名即出详情浮层（点击/聚焦同样可见）；面板本身接收鼠标事件，
  // 鼠标从名称移进面板也不会立刻收起（标准 hover card 行为）；
  // 浮层里有未清除的选区时保持显示并停止重绘，选中的文字才能留着复制
  var catTipEl = null;
  var catTipShowTimer = null;
  var catTipHideTimer = null;
  var catTipAnchor = null;         // 当前浮层锚定的模型名元素
  var catTipSelecting = false;     // 正在浮层内按下拖选（期间移出浮层也不能收起）
  var CAT_TIP_DELAY = 140;         // 悬停出层延时：避免鼠标扫过列表时闪烁
  var CAT_TIP_HIDE_DELAY = 120;    // 移出后延时收起：留出移进面板的时间

  /** 浮层正被「拖选中 / 选区未清」撑住：此时重绘会清掉选区、收起会丢文字，一律不动。
   *  浮层已收起（Esc / 列表滚动）时不成立——用户既然收起了，就该能再悬停出来 */
  function catTipPinned() {
    if (!catTipEl || catTipEl.classList.contains('hidden')) return false;
    if (catTipSelecting) return true;
    var sel = window.getSelection ? window.getSelection() : null;
    if (!sel || sel.isCollapsed || !sel.containsNode) return false;
    try { return sel.containsNode(catTipEl, true); } catch (e) { return false; }
  }

  /** 延时收起；拖选中或选区还在浮层内时直接不收起 */
  function scheduleHideCatTip() {
    clearTimeout(catTipShowTimer);
    if (catTipPinned()) return;
    clearTimeout(catTipHideTimer);
    catTipHideTimer = setTimeout(hideCatTip, CAT_TIP_HIDE_DELAY);
  }

  /** 选区已清且鼠标不在浮层与锚定行上：收起。
   *  否则「靠选区撑住显示」的浮层会一直留着（拖选期间 mouseleave 已被 pinned 吃掉，不会再触发） */
  function hideCatTipIfUnpinned() {
    if (!catTipEl || catTipEl.classList.contains('hidden')) return;
    if (catTipPinned()) return;
    var overTip = catTipEl.matches(':hover');
    var overAnchor = !!(catTipAnchor && catTipAnchor.matches(':hover'));
    if (!overTip && !overAnchor) hideCatTip();
  }

  function ensureCatTip() {
    if (catTipEl) return catTipEl;
    catTipEl = document.createElement('div');
    catTipEl.className = 'cat-tip hidden';
    catTipEl.setAttribute('role', 'dialog');
    catTipEl.setAttribute('aria-label', '模型详情');
    // 鼠标进入面板保持显示；离开面板延时收起
    catTipEl.addEventListener('mouseenter', function () {
      clearTimeout(catTipHideTimer);
      clearTimeout(catTipShowTimer);
    });
    catTipEl.addEventListener('mouseleave', scheduleHideCatTip);
    // 拖选文字：按下即进入「选区中」，拖到浮层外 / 触发浮层自动滚动都不收起；
    // 松开后只要选区还在浮层内就继续显示，方便移开鼠标去按 Ctrl+C
    catTipEl.addEventListener('mousedown', function () {
      catTipSelecting = true;
      clearTimeout(catTipHideTimer);
    });
    // 松手后重新评估一次：拖到浮层外松手且没选到文字时不会再有 mouseleave，
    // 不补这一下浮层会一直留着
    document.addEventListener('mouseup', function () {
      catTipSelecting = false;
      hideCatTipIfUnpinned();
    });
    // 兜底：在窗口外松开时收不到 mouseup，靠移动时的按键状态复位，避免标志卡死导致永不收起
    document.addEventListener('mousemove', function (e) {
      if (catTipSelecting && !(e.buttons & 1)) catTipSelecting = false;
    });
    document.body.appendChild(catTipEl);
    return catTipEl;
  }

  /** 浮层定位：水平优先落在侧栏右缘之外（不压住列表里的系数列），放不下则翻到左侧；
   *  垂直与锚定行对齐，越界时上移，始终留在视口内 */
  function positionCatTip(anchorEl) {
    var tip = catTipEl;
    var a = anchorEl.getBoundingClientRect();
    var t = tip.getBoundingClientRect();
    var gap = 10, edge = 8;
    var rail = $('card-catalog');
    var railRight = rail ? rail.getBoundingClientRect().right : a.right;
    var left = Math.max(a.right + gap, railRight + gap);
    if (left + t.width > window.innerWidth - edge) {
      left = a.left - t.width - gap;   // 右侧不够：翻到名称左侧
    }
    if (left < edge) left = edge;
    var top = a.top;
    if (top + t.height > window.innerHeight - edge) {
      top = Math.max(edge, window.innerHeight - t.height - edge);
    }
    tip.style.left = Math.round(left) + 'px';
    tip.style.top = Math.round(top) + 'px';
  }

  /** 显示某模型的详情浮层（内容为 /v1/models 全量字段 + 系数历史） */
  function showCatTip(model, anchorEl) {
    clearTimeout(catTipHideTimer);
    clearTimeout(catTipShowTimer);
    var tip = ensureCatTip();
    catTipAnchor = anchorEl;
    tip.innerHTML = '';
    tip.appendChild(buildModelDetailPanel(model));
    tip.scrollTop = 0;
    tip.classList.remove('hidden');
    positionCatTip(anchorEl);   // 需先可见才能量到尺寸
    // 浮层高度受视口限制，重新定位一次（内容可能触发滚动条导致宽度变化）
    positionCatTip(anchorEl);
  }

  function hideCatTip() {
    clearTimeout(catTipShowTimer);
    clearTimeout(catTipHideTimer);
    catTipAnchor = null;
    if (catTipEl) catTipEl.classList.add('hidden');
  }

  /** 给模型名绑定悬停/聚焦交互（点击不做切换：悬停已出层，点击再切换会闪） */
  /** 整行一个悬浮事件：进入行内任意位置（名称或系数区）即出详情，移出延时收起；
   *  keyboardEl（模型名）额外承接聚焦/失焦，供键盘用户查看，不额外引入其他 hover 行为 */
  function bindCatTip(rowEl, model, keyboardEl) {
    rowEl.addEventListener('mouseenter', function () {
      clearTimeout(catTipShowTimer);
      clearTimeout(catTipHideTimer);
      catTipShowTimer = setTimeout(function () {
        if (catTipPinned()) return;   // 选区还在：重绘会清掉选区，先不动
        showCatTip(model, rowEl);
      }, CAT_TIP_DELAY);
    });
    rowEl.addEventListener('mouseleave', scheduleHideCatTip);
    if (keyboardEl) {
      keyboardEl.addEventListener('focus', function () {
        if (!catTipPinned()) showCatTip(model, rowEl);
      });
      keyboardEl.addEventListener('blur', function () {
        if (!catTipPinned()) hideCatTip();
      });
    }
  }

  function initCatTip() {
    // 列表内部滚动、页面滚动、缩放都会让浮层错位，直接收起；浮层自身（含内部可滚动子元素）
    // 的滚动不算错位，拖选中的自动滚动也不算
    window.addEventListener('scroll', function (e) {
      var inTip = !!catTipEl && (e.target === catTipEl || catTipEl.contains(e.target));
      if (inTip || catTipSelecting) return;
      hideCatTip();
    }, true);
    window.addEventListener('resize', hideCatTip);
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' || e.keyCode === 27) hideCatTip();
    });
    // 选区被清掉（点了别处 / 重新点了一下）且鼠标已不在浮层与锚定行上：补一次收起
    document.addEventListener('selectionchange', hideCatTipIfUnpinned);
  }

  /** 列头下方的本地搜索框：输入即过滤（本地，不发请求），Esc 或点 ✕ 清空 */
  function initCatSearch() {
    var input = $('cat-search');
    var clearBtn = $('cat-search-clear');
    if (!input) return;
    function apply() {
      state.catalogQuery = input.value.trim();
      if (clearBtn) clearBtn.classList.toggle('hidden', !state.catalogQuery);
      hideCatTip();  // 过滤后行位置会变，先收起浮层
      renderModelCatalog(state.modelCatalog);
    }
    input.addEventListener('input', apply);
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' || e.keyCode === 27) {
        e.stopPropagation();  // 只清空搜索，不触发全局 Esc 逻辑
        input.value = '';
        apply();
        input.blur();
      }
    });
    if (clearBtn) {
      clearBtn.addEventListener('click', function () {
        input.value = '';
        apply();
        input.focus();
      });
    }
  }

  /** 系数版本历史表：生效起始日 / 系数 / 状态，当前生效区间高亮 */
  function buildCreditHistTable(hist) {
    var today = F.todayStr();
    var curIdx = -1;
    for (var i = 0; i < hist.length; i++) {
      if (hist[i].from <= today) curIdx = i; else break;  // 历史按 from 升序
    }
    var table = document.createElement('table');
    table.className = 'mdl-hist';
    var thead = document.createElement('thead');
    var hr = document.createElement('tr');
    ['生效起始日', 'Credit 系数', '状态'].forEach(function (t) {
      var th = document.createElement('th');
      th.textContent = t;
      hr.appendChild(th);
    });
    thead.appendChild(hr);
    table.appendChild(thead);

    var tbody = document.createElement('tbody');
    hist.forEach(function (h, i) {
      var tr = document.createElement('tr');
      if (i === curIdx) tr.className = 'is-current';
      var tdFrom = document.createElement('td');
      tdFrom.textContent = h.from;
      var tdCredit = document.createElement('td');
      tdCredit.textContent = Number(h.credit).toFixed(2);
      var tdState = document.createElement('td');
      if (i === curIdx) {
        tdState.textContent = '当前生效';
      } else if (curIdx >= 0 && i < curIdx) {
        tdState.textContent = '已失效';
        tdState.className = 'mdl-muted';
      } else if (curIdx < 0) {
        tdState.textContent = '未生效';
        tdState.className = 'mdl-muted';
      } else {
        tdState.textContent = '未生效';
        tdState.className = 'mdl-muted';
      }
      tr.appendChild(tdFrom);
      tr.appendChild(tdCredit);
      tr.appendChild(tdState);
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    return table;
  }

  /** effort -> 'low / high / max（默认 high）'；无服务端默认档位则只列档位 */
  function effortText(effort) {
    var text = effort.supportedLevels.join(' / ');
    return effort.defaultLevel ? text + '（默认 ' + effort.defaultLevel + '）' : text;
  }

  /** 详情正文：/v1/models 返回的字段全量呈现（缺失显示 —）+ 系数历史 + 其他透传字段 */
  function buildModelDetail(m) {
    var frag = document.createDocumentFragment();
    var fields = document.createElement('dl');
    fields.className = 'mdl-fields';

    var idRow = mdlRow('模型 ID', m.id, { mono: true });
    if (m.id) {
      var copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn btn-sm mdl-copy mdl-id-copy';
      copyBtn.textContent = '复制';
      copyBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        copyWithToast(m.id, '已复制模型 ID：' + m.id);
      });
      var idDd = idRow.querySelector('dd');
      if (idDd) idDd.appendChild(copyBtn);
    }
    fields.appendChild(idRow);
    // 接口没下发 name 时列表回退显示 id，这里如实标 —，避免与上一行重复
    fields.appendChild(mdlRow('展示名', m.name || ''));
    fields.appendChild(mdlRow('归属方', m.ownedBy || ''));
    fields.appendChild(mdlRow('对象类型', m.object || ''));

    // 模型规格（DeepSeek /models 口径）：接口下发才显示，避免旧网关刷出一排「—」
    // created 不展示：网关返回的是全模型统一的占位时间戳，显示出来是误导性的假日期
    if (typeof m.contextWindow === 'number') {
      fields.appendChild(mdlRow('上下文窗口', F.fullNumber(m.contextWindow)));
    }
    if (typeof m.maxOutputTokens === 'number') {
      fields.appendChild(mdlRow('最大输出', F.fullNumber(m.maxOutputTokens)));
    }
    if (m.inputModalities) fields.appendChild(mdlRow('输入模态', m.inputModalities.join(' / ')));
    if (m.outputModalities) fields.appendChild(mdlRow('输出模态', m.outputModalities.join(' / ')));
    if (m.effort) fields.appendChild(mdlRow('推理档位', effortText(m.effort)));
    if (m.supportedProtocols) fields.appendChild(mdlRow('支持协议', m.supportedProtocols.join(' / ')));

    var cur = catalogCredit(m);
    var from = currentCreditFrom(m.id);
    fields.appendChild(mdlRow('Credit 系数',
      cur === null ? '未提供（后端未下发该模型系数）'
        : cur.toFixed(2) + (from ? '（' + from + ' 起生效）' : '') +
          (m.localOverride ? ' · 本地覆盖' + (m.localOverride === true ? '' : '（' + m.localOverride + '）') : '')));
    frag.appendChild(fields);

    var hist = state.creditHistMap[m.id] || [];
    if (hist.length) {
      frag.appendChild(mdlSubTitle('Credit 系数历史'));
      frag.appendChild(buildCreditHistTable(hist));
    }

    var extras = m.extras || null;
    var keys = extras ? Object.keys(extras) : [];
    if (keys.length) {
      var json = buildExtrasJson(extras);
      frag.appendChild(mdlSubTitle('接口返回的其他字段', mdlCopyButton(
        function () { return json.textContent; },
        function () { selectNodeText(json); }
      )));
      frag.appendChild(json);
    }
    return frag;
  }

  /** 悬停详情面板的整体渲染：标题 + 全量字段（与原先弹窗内容一致） */
  function buildModelDetailPanel(m) {
    var frag = document.createDocumentFragment();
    var title = document.createElement('div');
    title.className = 'cat-tip-title';
    title.textContent = catalogLabel(m) || '模型详情';
    frag.appendChild(title);
    frag.appendChild(buildModelDetail(m));
    return frag;
  }

  // ---------- 目录本地模糊搜索（不发请求，纯前端过滤） ----------
  /** 子序列匹配：needle 的字符按顺序出现即可（如 "dsv41" 命中 "deepseek-v4.1-flash"） */
  function isSubsequence(hay, needle) {
    var j = 0;
    for (var i = 0; i < hay.length && j < needle.length; i++) {
      if (hay.charAt(i) === needle.charAt(j)) j++;
    }
    return j === needle.length;
  }

  /** 单条模型是否命中查询：连续子串优先，其次模糊子序列；
   *  查询按空格分词，词间为 AND；大小写与 - _ . 空格分隔符不敏感（"deepseek flash" 也能命中 model-id） */
  function catSearchMatch(m, query) {
    var hay = ((catalogLabel(m) || '') + ' ' + (m.id || '') + ' ' + (m.ownedBy || '')).toLowerCase();
    var compact = hay.replace(/[\s\-_.]+/g, '');
    var parts = String(query).toLowerCase().split(/\s+/).filter(Boolean);
    return parts.every(function (p) {
      var pc = p.replace(/[\s\-_.]+/g, '');
      if (hay.indexOf(p) >= 0) return true;
      if (pc && compact.indexOf(pc) >= 0) return true;
      if (isSubsequence(hay, p)) return true;
      return !!(pc && isSubsequence(compact, pc));
    });
  }

  /** 左侧可用模型栏：三列纵向列表（模型展示名 / 当前生效 Credit 系数 / 生效日期），
   *  排序由 state.catalogSort 决定（模型 / Credit 系数 / 生效日期，各自 不排序 / 正序 / 倒序 三态，互斥）；
   *  列头下方有本地模糊搜索（state.catalogQuery），只过滤已拿到的目录，不发请求；
   *  系数色阶呈现贵贱（青绿=便宜 → 橙红=贵）；整行悬浮看详情；使用缓存目录时标题标记最近同步时间 */
  /** 带 * 的是本地覆盖系数：有覆盖时才显示图例 */
  function syncCatalogLegend(models) {
    var legend = $('catalog-legend');
    if (!legend) return;
    var hasOv = (models || []).some(function (m) { return !!(m && m.localOverride); });
    legend.textContent = '* 本地覆盖系数（config.js → creditOverrides），未列出的模型以网关目录为准';
    legend.classList.toggle('hidden', !hasOv);
  }

  function renderModelCatalog(models) {
    var note = $('catalog-sync-note');
    if (note) {
      if (state.catalogSyncedAt && !isFreshCatalog()) {
        note.textContent = '（缓存 · 同步于 ' + F.dateTime(state.catalogSyncedAt) + '）';
        note.title = '当前为最近一次成功同步的模型目录缓存（/v1/models 暂不可用）';
        show(note);
      } else {
        note.textContent = '';
        note.title = '';
        hide(note);
      }
    }
    var q = state.catalogQuery || '';
    var all = models.slice();
    syncCatalogLegend(all);
    // 搜索只过滤展示，不影响缓存与统计口径
    var items = q ? all.filter(function (m) { return catSearchMatch(m, q); }) : all;
    $('catalog-count').textContent = all.length
      ? (q ? '（' + items.length + ' / ' + all.length + ' 个）' : '（' + all.length + ' 个）')
      : '';
    var box = $('catalog-grid');
    box.innerHTML = '';
    syncCatalogSortUI();
    if (!all.length) {
      var empty = document.createElement('div');
      empty.className = 'catalog-empty';
      empty.textContent = '暂无可用模型';
      box.appendChild(empty);
      return;
    }
    if (!items.length) {
      var noMatch = document.createElement('div');
      noMatch.className = 'catalog-empty';
      noMatch.textContent = '没有匹配「' + q + '」的模型';
      box.appendChild(noMatch);
      return;
    }
    // 三列纵向列表：每行 = 模型展示名（左）+ 当前生效 Credit 系数（中）+ 生效日期（右）
    if (state.catalogSort !== 'none') {
      items.sort(function (a, b) { return compareCatalog(a, b, state.catalogSort); });
    }
    var val = catalogCredit;
    var nums = items.map(val).filter(function (v) { return v !== null; });
    var lo = Math.min.apply(null, nums), hi = Math.max.apply(null, nums);
    var colorOf = function (v) {
      if (v === null) return '';
      var t = hi > lo ? (v - lo) / (hi - lo) : 0;
      // 浅色端取 26%：全色阶在白底 / 斑马行 / hover 行上都能到 AA 4.5:1（36% 时最暗处仅 3.57:1）
      var light = CH.isDark() ? 64 : 26;
      return 'hsl(' + (155 - t * 125).toFixed(0) + ', 68%, ' + light + '%)';  // 155 青绿 -> 30 橙红
    };
    items.forEach(function (m) {
      var item = document.createElement('div');
      item.className = 'cat-item';
      var idEl = document.createElement('span');
      idEl.className = 'cat-id';
      idEl.textContent = catalogLabel(m);
      // 行内不挂任何原生 title：整行只有「悬浮出详情」这一个交互
      idEl.tabIndex = 0;
      var v = val(m);
      var cEl = document.createElement('span');
      cEl.className = 'cat-credit';
      cEl.style.color = colorOf(v);
      cEl.textContent = v === null ? '--' : v.toFixed(2) + (m.localOverride ? ' *' : '');
      // 生效日期单独成列（credit_history 当前区间起点），按距今时长分级：
      // 7日内加粗+淡绿底、7-30天淡绿底、30-90天深绿、>90天灰色；缺失显示 -- 且排序恒排末尾
      var from = currentCreditFrom(m.id);
      var ageTier = catalogDateAgeTier(from);
      var dateEl = document.createElement('span');
      dateEl.className = 'cat-date' + (from ? '' : ' is-missing') +
        (ageTier ? ' cat-date-age-' + ageTier : '');
      dateEl.textContent = from || '--';
      item.appendChild(idEl);
      item.appendChild(cEl);
      item.appendChild(dateEl);
      // 悬浮事件绑在整行上：名称或系数区域任意位置进入都出同一份详情
      bindCatTip(item, m, idEl);
      box.appendChild(item);
    });
    fitCatalogCols();  // 先定列宽，再按剩余宽度适配名称字号
    fitCatalogNames();
  }

  // ---------- Credit / 生效日期 列宽自适应：贴合实际内容，不留大片空白 ----------
  /** 两列列宽分别取「列头文字（含排序箭头）」与「所有行内容」中的最宽者 + 2px 余量，
   *  写入 --cat-credit-col / --cat-date-col 供列头与数据行共用；内容变化（有/无生效日、数值位数）后自动跟随。
   *  注意：不能用 scrollWidth 量——它会被当前列宽下限卡住，测出来永远不小于现值；
   *  这里先临时置为 max-content 让列按内容撑开，量到真实宽度后再回写像素值 */
  function fitCatalogCols() {
    var list = $('catalog-list');
    var box = $('catalog-grid');
    if (!list || !box) return;
    if (!box.clientWidth) return;  // 收起态列表隐藏，量不到宽度，跳过（展开后会重算）
    // .cat-date 的胶囊左右各 5px 内边距（与 style.css 的 padding 一致）：
    // 左内边距被 margin-left:-5px 抵消，rect.width 里要扣掉这 5px，否则列宽会多出一段右侧留白；
    // 右内边距仍需留在列宽内，故只扣一侧
    var CAT_DATE_PILL_PADDING = 5;
    list.style.setProperty('--cat-credit-col', 'max-content');
    list.style.setProperty('--cat-date-col', 'max-content');
    var creditMax = 0, dateMax = 0;
    var creditHead = list.querySelector('.catalog-list-head .cat-col[data-cat-sort="credit"]');
    if (creditHead) creditMax = Math.max(creditMax, creditHead.getBoundingClientRect().width);  // 列头不能被裁
    var dateHead = list.querySelector('.catalog-list-head .cat-col[data-cat-sort="date"]');
    if (dateHead) dateMax = Math.max(dateMax, dateHead.getBoundingClientRect().width);
    Array.prototype.forEach.call(box.querySelectorAll('.cat-credit'), function (el) {
      creditMax = Math.max(creditMax, el.getBoundingClientRect().width);   // max-content 下即内容宽度
    });
    Array.prototype.forEach.call(box.querySelectorAll('.cat-date'), function (el) {
      dateMax = Math.max(dateMax, el.getBoundingClientRect().width - CAT_DATE_PILL_PADDING);
    });
    if (creditMax > 0) list.style.setProperty('--cat-credit-col', Math.ceil(creditMax) + 2 + 'px');
    if (dateMax > 0) list.style.setProperty('--cat-date-col', Math.ceil(dateMax) + 2 + 'px');
  }

  // ---------- 名称自适应字号：尽量单行，实在放不下才折行 ----------
  // 默认 11px（见 .cat-id），折行的名称逐级缩小到这些值；都试过仍放不下就保留折行（完整显示，绝不截断）
  var CATALOG_NAME_STEPS = [10.5, 10, 9.5, 9];
  var catalogFitTimer = null;

  /** 名称是否已折行：内容高度明显超过单行行高（line-height 由 .cat-id 给出） */
  function catIdWrapped(el) {
    var lh = parseFloat(window.getComputedStyle(el).lineHeight);
    return lh > 0 && el.getBoundingClientRect().height > lh * 1.2;
  }

  /** 让可用模型名尽量单行：先回到 CSS 默认字号重新测量，再按需逐级缩小。
   *  宽度变化（窗口缩放、侧栏展收）后需重跑，故同时挂在 resize 上（防抖） */
  function fitCatalogNames() {
    var box = $('catalog-grid');
    if (!box) return;
    Array.prototype.forEach.call(box.querySelectorAll('.cat-id'), function (el) {
      el.style.fontSize = '';  // 复位到 CSS 默认值，避免沿用上一轮的缩小结果
      for (var i = 0; i < CATALOG_NAME_STEPS.length && catIdWrapped(el); i++) {
        el.style.fontSize = CATALOG_NAME_STEPS[i] + 'px';
      }
    });
  }

  function onCatalogResize() {
    clearTimeout(catalogFitTimer);
    catalogFitTimer = setTimeout(function () {
      var rail = $('card-catalog');
      // 收起态列表是 display:none，测出来高度为 0 会误判，直接跳过（展开后会再算）
      if (!rail || rail.classList.contains('collapsed')) return;
      fitCatalogCols();
      fitCatalogNames();
    }, 150);
  }

  // ---------- 明细表 ----------
  var SORT_KEYS = {
    // 按「显示出来的名称」排序，避免视觉顺序与点击列头的结果不一致
    model: function (r) { return r._displayName || r.model; },    request_count: function (r) { return r.request_count; },
    input_uncached: function (r) { return r._uncached; },
    cached_tokens: function (r) { return r.cached_tokens; },
    rsp_tokens: function (r) { return r.rsp_tokens; },
    total_tokens: function (r) { return r.total_tokens; },
    cache_hit_rate: function (r) { return r._cacheRate; },
    credit: function (r) { return r._credit; },
    credit_share: function (r) { return r._creditShare; },
    share: function (r) { return r.share }
  };

  /** 目录（id→名称映射）就绪后，补绘依赖它的视图：模型分布图 + 明细表。
   *  /v1/models 常常比 by-model 晚返回，两处会先用 id 渲染；目录到货后不重绘就会出现
   *  「左侧列表已是名称、右侧仍是 id」的不一致（此前只补绘了 Credit 相关视图） */
  function refreshNameDependentViews() {
    var list = state.cache.model;
    if (!list || !list.length) return;
    renderModelChart(list);
    renderTable(list);   // renderTable 内部会按当前目录重算 _displayName
  }

  function renderTable(list) {
    var card = $('card-table');
    if (!list.length) {
      // 清空旧行：否则残留的筛选词会渲染出「没有匹配…」的误导行，导出 CSV 也会带上上一周期的数据
      state.tableRows = [];
      setCardState(card, 'empty');
      renderTbody([]);
      updateTableCount(0, 0);
      return;
    }
    setCardState(card, 'ready');
    // by-model 已返回 cached_tokens：拆 输入(未命中) = req - cached，命中率逐模型可算；
    // Credit 只给合计（见 modelCreditUsage），不提供也不展示输入/缓存/输出三类分项
    var rows = list.map(function (r) {
      var c = Object.assign({}, r);
      var cached = r.cached_tokens || 0;
      c._uncached = Math.max((r.req_tokens || 0) - cached, 0);
      c._cacheRate = r.req_tokens > 0 ? cached / r.req_tokens : null;
      c._credit = modelCreditUsage(r);
      c._creditEst = creditEstimated(r);
      c._creditServer = typeof r.credit === 'number' ? r.credit : null;
      return c;
    });
    // Credit 占比：分母取整表合计（与后端 share 口径一致，不随筛选词变化）
    var creditSum = 0, hasCreditSum = false;
    rows.forEach(function (r) {
      if (typeof r._credit === 'number') { hasCreditSum = true; creditSum += r._credit; }
    });
    rows.forEach(function (r) {
      r._creditShare = (hasCreditSum && creditSum > 0 && typeof r._credit === 'number')
        ? r._credit / creditSum : null;
    });
    // 表头随口径变化：Credit 分组标明当前口径
    var groupTh = $('th-credit-group');
    if (groupTh) groupTh.textContent = 'Credit（' + CREDIT_BASES[creditBasis()].name + '）';
    // 展示名在整表范围内算一次（同名冲突补厂商前缀），表格 / 排序 / CSV 共用同一份，
    // 保证「看到的顺序」=「点列头排序的依据」
    var names = displayNamesFor(rows);
    rows.forEach(function (r, i) { r._displayName = names[i]; });
    state.tableRows = rows;
    sortAndRender();
  }

  function updateTableCount(shown, total) {
    var badge = $('table-count');
    var exportBtn = $('btn-export');
    if (exportBtn) {
      exportBtn.title = state.tableQuery ? ('导出筛选结果（' + shown + ' 项）') : '导出全部模型';
    }
    if (!badge) return;
    if (!total) { hide(badge); return; }
    badge.textContent = state.tableQuery ? ('筛选 ' + shown + ' / ' + total) : (total + ' 个模型');
    show(badge);
  }

  function tableRowMatch(r, query) {
    if (!query) return true;
    var hay = ((r._displayName || '') + ' ' + (r.model || '')).toLowerCase();
    var compact = hay.replace(/[\s\-_.]+/g, '');
    var parts = String(query).toLowerCase().split(/\s+/).filter(Boolean);
    return parts.every(function (p) {
      var pc = p.replace(/[\s\-_.]+/g, '');
      return hay.indexOf(p) >= 0 || (pc && compact.indexOf(pc) >= 0);
    });
  }

  function initTableSearch() {
    var input = $('table-search');
    var clearBtn = $('table-search-clear');
    if (!input) return;
    function apply() {
      state.tableQuery = input.value.trim();
      if (clearBtn) clearBtn.classList.toggle('hidden', !state.tableQuery);
      sortAndRender();
    }
    input.addEventListener('input', apply);
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' || e.keyCode === 27) {
        e.stopPropagation();
        input.value = '';
        apply();
        input.blur();
      }
    });
    if (clearBtn) {
      clearBtn.addEventListener('click', function () {
        input.value = '';
        apply();
        input.focus();
      });
    }
  }

  /** 返回当前筛选并排序后的明细表行（明细表渲染与 CSV 导出共用） */
  function visibleSortedTableRows() {
    var key = state.tableSort.key, dir = state.tableSort.dir;
    var getter = SORT_KEYS[key] || SORT_KEYS.total_tokens;
    var filtered = state.tableQuery
      ? state.tableRows.filter(function (r) { return tableRowMatch(r, state.tableQuery); })
      : state.tableRows;
    return filtered.slice().sort(function (a, b) {
      var va = getter(a), vb = getter(b);
      var aNil = va === null || va === undefined;
      var bNil = vb === null || vb === undefined;
      if (aNil && bNil) return 0;
      if (aNil) return 1;
      if (bNil) return -1;
      if (typeof va === 'string') return va.localeCompare(vb) * dir;
      return (va - vb) * dir;
    });
  }

  function sortAndRender() {
    var key = state.tableSort.key, dir = state.tableSort.dir;
    var rows = visibleSortedTableRows();
    updateTableCount(rows.length, state.tableRows.length);
    renderTbody(rows);
    // 更新列头排序指示
    var ths = document.querySelectorAll('#model-table th[data-key]');
    Array.prototype.forEach.call(ths, function (th) {
      th.classList.remove('sort-asc', 'sort-desc');
      var active = th.getAttribute('data-key') === key;
      if (active) {
        th.classList.add(dir === 1 ? 'sort-asc' : 'sort-desc');
      }
      th.setAttribute('aria-sort', active ? (dir === 1 ? 'ascending' : 'descending') : 'none');
    });
  }

  function renderTbody(rows) {
    var tbody = $('model-tbody');
    var tfoot = $('model-tfoot');
    tbody.innerHTML = '';
    if (tfoot) tfoot.innerHTML = '';

    if (!rows.length) {
      if (state.tableRows.length && state.tableQuery) {
        var emptyTr = document.createElement('tr');
        var emptyTd = document.createElement('td');
        emptyTd.colSpan = visibleColumnCount();
        emptyTd.className = 'table-empty';
        emptyTd.textContent = '没有匹配「' + state.tableQuery + '」的模型';
        emptyTr.appendChild(emptyTd);
        tbody.appendChild(emptyTr);
      }
      return;
    }

    var sumReq = 0, sumUncached = 0, sumCached = 0, sumRsp = 0, sumTotal = 0, sumReqTokens = 0, sumShare = 0;
    var sumCreditTotal = 0, hasCreditTotal = false, sumCreditShare = 0, hasCreditShare = false;

    rows.forEach(function (r) {
      sumReq += (r.request_count || 0);
      sumUncached += (r._uncached || 0);
      sumCached += (r.cached_tokens || 0);
      sumRsp += (r.rsp_tokens || 0);
      sumTotal += (r.total_tokens || 0);
      sumReqTokens += (r.req_tokens || 0);
      if (typeof r.share === 'number' && isFinite(r.share)) sumShare += r.share;
      if (typeof r._credit === 'number') { hasCreditTotal = true; sumCreditTotal += r._credit; }
      if (typeof r._creditShare === 'number') { hasCreditShare = true; sumCreditShare += r._creditShare; }

      var tr = document.createElement('tr');
      // _displayName 由 renderTable 按当前目录算好；缺失时现场兜底，避免回落到 id
      var displayName = r._displayName || modelDisplayName(r.model, r.provider);
      var nameTd = td('', 'col-model');
      if (displayName !== r.model) nameTd.title = r.model;
      // 首列固定留一个缩进位：只要后端给了厂商拆分就放展开箭头（默认折叠，避免一次铺开上百行），
      // 单厂商也展开 —— 用户要能看出这家模型走的是哪一家；完全没有厂商拆分的放等宽占位，
      // 保证有下钻和没下钻的模型名左对齐
      var vendorRows = vendorRowsOf(r);
      var expandable = vendorRows.length > 0;
      var expanded = !!state.expandedModels[r.model];
      var marker = document.createElement(expandable ? 'button' : 'span');
      if (expandable) {
        // 箭头由 CSS ::before 按 aria-expanded 绘制（不塞字符，尺寸不随字体走）
        marker.type = 'button';
        marker.className = 'vendor-toggle';
        marker.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        marker.setAttribute('aria-label', (expanded ? '收起' : '展开') + displayName + ' 的厂商拆分（' + vendorRows.length + ' 家）');
        marker.title = expanded ? '收起厂商拆分' : ('展开厂商拆分（' + vendorRows.length + ' 家）');
        marker.addEventListener('click', function () {
          if (state.expandedModels[r.model]) delete state.expandedModels[r.model];
          else state.expandedModels[r.model] = true;
          sortAndRender();
        });
      } else {
        marker.className = 'vendor-indent';
        marker.setAttribute('aria-hidden', 'true');
        // 没有厂商拆分可展开：悬停说明原因，避免用户以为是漏了
        nameTd.title = (nameTd.title ? nameTd.title + ' · ' : '') + '后端未返回该模型的厂商拆分';
      }
      nameTd.appendChild(marker);
      var nameSpan = document.createElement('span');
      nameSpan.className = 'vendor-parent-name';
      nameSpan.textContent = displayName;
      nameTd.appendChild(nameSpan);
      tr.appendChild(nameTd);
      tr.appendChild(td(F.fullNumber(r.request_count), 'num'));
      tr.appendChild(td(F.fullNumber(r._uncached), 'num col-tokens'));
      tr.appendChild(td(F.fullNumber(r.cached_tokens || 0), 'num col-tokens'));
      tr.appendChild(td(F.fullNumber(r.rsp_tokens), 'num col-tokens'));
      tr.appendChild(td(F.fullNumber(r.total_tokens), 'num col-tokens col-total'));
      var cTd = td(F.credit(r._credit), 'num col-credit col-total');
      if (creditBasis() === 'gateway') {
        // 网关系数口径：说明用量归属到哪条路由、按什么系数计量；并列成本价口径的合计供对照
        var tipLines = gatewayCreditTips(r);
        if (r._credit === null) {
          tipLines = ['网关模型目录（/v1/models）里没有该模型可用路由的 Credit 系数，未计入合计'];
        }
        if (r._creditServer !== null) tipLines.push('对照 · 成本价口径 ' + F.credit(r._creditServer));
        cTd.title = tipLines.join('\n');
      } else if (r._creditEst) {
        cTd.title = EST_TIP;
        var estTag = document.createElement('span');
        estTag.className = 'credit-est';
        estTag.textContent = '估';
        cTd.appendChild(estTag);
      } else if (r._credit === null) {
        cTd.title = '后端未提供计量数据（目录外模型 / 价目或折扣缺失）';
      }
      // 列序：Tokens 用量（4 个 token 列 + 缓存命中率 + 占比）→ Credit（合计 + 占比）
      tr.appendChild(td(r._cacheRate === null ? '--' : F.hitRate(r._cacheRate), 'num col-tokens'));
      tr.appendChild(shareCell(r.share, 'num col-tokens'));

      tr.appendChild(cTd);
      // Credit 占比：占整表 Credit 合计的比例
      tr.appendChild(shareCell(r._creditShare, 'num col-credit'));

      tbody.appendChild(tr);

      // 展开时紧跟父行渲染厂商子行（合计行不重复计入子行）
      if (vendorRows.length > 0 && state.expandedModels[r.model]) {
        vendorRows.forEach(function (rt) { tbody.appendChild(vendorTr(r, rt)); });
      }
    });

    if (tfoot) {
      var footTr = document.createElement('tr');
      footTr.appendChild(td(state.tableQuery ? ('合计（筛选 ' + rows.length + ' 项）') : ('合计（' + rows.length + ' 项）'), 'col-model'));
      footTr.appendChild(td(F.fullNumber(sumReq), 'num'));
      footTr.appendChild(td(F.fullNumber(sumUncached), 'num col-tokens'));
      footTr.appendChild(td(F.fullNumber(sumCached), 'num col-tokens'));
      footTr.appendChild(td(F.fullNumber(sumRsp), 'num col-tokens'));
      footTr.appendChild(td(F.fullNumber(sumTotal), 'num col-tokens col-total'));
      footTr.appendChild(td(F.hitRate(sumReqTokens > 0 ? sumCached / sumReqTokens : null), 'num col-tokens'));
      footTr.appendChild(td(F.hitRate(sumShare), 'num col-tokens'));
      footTr.appendChild(td(hasCreditTotal ? F.credit(sumCreditTotal) : '--', 'num col-credit col-total'));
      footTr.appendChild(td(hasCreditShare ? F.hitRate(sumCreditShare) : '--', 'num col-credit'));
      tfoot.appendChild(footTr);
    }
  }

  function td(text, cls) {
    var el = document.createElement('td');
    el.textContent = text;
    if (cls) el.className = cls;
    return el;
  }

  /** 占比单元格：迷你进度条 + 百分比；ratio 不是数值时只显示 --（不带进度条） */
  function shareCell(ratio, cls) {
    var el = document.createElement('td');
    el.className = cls || 'num';
    if (typeof ratio !== 'number' || !isFinite(ratio)) {
      el.textContent = '--';
      return el;
    }
    var wrap = document.createElement('span');
    wrap.className = 'share-cell';
    var bar = document.createElement('span');
    bar.className = 'share-bar';
    var fill = document.createElement('span');
    fill.className = 'share-bar-fill';
    fill.style.width = Math.max(0, Math.min(100, ratio * 100)).toFixed(1) + '%';
    bar.appendChild(fill);
    var val = document.createElement('span');
    val.className = 'share-val';
    val.textContent = F.hitRate(ratio);
    wrap.appendChild(bar);
    wrap.appendChild(val);
    el.appendChild(wrap);
    return el;
  }

  /** 明细表厂商子行的数据源：只保留有流量的 route（零流量厂商展开无意义） */
  function vendorRowsOf(r) {
    return (r.routes || []).filter(function (rt) {
      return (rt.total_tokens || 0) > 0 || (rt.request_count || 0) > 0;
    });
  }

  /**
   * 厂商级请求数：只有采到正数才算数。
   * 后端未返回该字段（旧 ops）或返回 0（该厂商有 token 用量但没采到请求数）时返回 null，
   * 由调用方显示 -- —— 写成 0 会被误读成「这家厂商一次都没调用过」。
   */
  function vendorRequestCount(rt) {
    var n = rt && rt.request_count;
    return (typeof n === 'number' && isFinite(n) && n > 0) ? n : null;
  }

  /**
   * 明细表厂商子行：某模型下单个厂商的用量 / Credit / 占比。
   * Credit 按当前口径取 routeCreditStat（成本价用后端 routes[].credit，网关系数按该路由逐日系数）；
   * 占比相对父行 total_tokens（子行占比之和 = 父行占比），不改动合计行。
   */
  function vendorTr(r, rt) {
    var tr = document.createElement('tr');
    tr.className = 'vendor-row';
    var cached = rt.cached_tokens || 0, req = rt.req_tokens || 0;
    var nameTd = td(rt.provider || '未知厂商', 'col-model vendor-name');
    nameTd.title = rt.provider ? (rt.provider + ' · ' + r.model) : ('缺厂商 label · ' + r.model);
    tr.appendChild(nameTd);
    var reqCount = vendorRequestCount(rt);
    var reqTd = td(reqCount === null ? '--' : F.fullNumber(reqCount), 'num');
    if (reqCount === null) reqTd.title = '该厂商请求数暂无采集';
    tr.appendChild(reqTd);
    tr.appendChild(td(F.fullNumber(Math.max(req - cached, 0)), 'num col-tokens'));
    tr.appendChild(td(F.fullNumber(cached), 'num col-tokens'));
    tr.appendChild(td(F.fullNumber(rt.rsp_tokens || 0), 'num col-tokens'));
    tr.appendChild(td(F.fullNumber(rt.total_tokens || 0), 'num col-tokens col-total'));
    // 列序与父行一致：Tokens 用量（含缓存命中率、占比）→ Credit（合计、占比）
    tr.appendChild(td(req > 0 ? F.hitRate(cached / req) : '--', 'num col-tokens'));
    var parentTotal = r.total_tokens || 0;
    var share = parentTotal > 0 ? (rt.total_tokens || 0) / parentTotal : null;
    var shareTd = document.createElement('td');
    shareTd.className = 'num col-tokens';
    shareTd.textContent = share === null ? '--' : F.hitRate(share);
    shareTd.title = share === null ? '' : ('占该模型 Tokens ' + F.hitRate(share));
    tr.appendChild(shareTd);

    var credit = routeCreditStat(r, rt);
    var cTd = td(F.credit(credit), 'num col-credit col-total');
    if (credit === null) cTd.title = '该厂商无生效价目/折扣，或网关目录里没有对应路由的系数';
    tr.appendChild(cTd);
    // Credit 占比：占该模型 Credit 合计的比例（父行或该厂商无 Credit 时 --）
    var parentCredit = r._credit;
    var creditShare = (typeof parentCredit === 'number' && parentCredit > 0 && typeof credit === 'number')
      ? credit / parentCredit : null;
    var creditShareTd = td(creditShare === null ? '--' : F.hitRate(creditShare), 'num col-credit');
    creditShareTd.title = creditShare === null ? '' : ('占该模型 Credit ' + F.hitRate(creditShare));
    tr.appendChild(creditShareTd);
    return tr;
  }

  /** 明细表当前可见的列数，空态提示行跨列用 */
  function visibleColumnCount() {
    var n = 0;
    Array.prototype.forEach.call(document.querySelectorAll('#model-table thead th'), function (th) {
      if (th.classList.contains('hidden')) return;
      // 分组表头（colspan）由第二行子列覆盖，不重复计数；跨两行的独立列按 1 计
      if (Number(th.getAttribute('colspan') || 1) > 1) return;
      n += 1;
    });
    return n || 10;
  }

  /**
   * 网关系数口径下明细表「Credit 合计」单元格的说明：用量归属到的路由与当日系数。
   * 有厂商拆分（routes）时逐厂商列出；否则说明按窗口主力厂商推测。
   */
  function gatewayCreditTips(r) {
    var today = F.todayStr();
    function line(provider, tokens) {
      var entry = routeEntry(r.model, provider);
      if (!entry) return '· 厂商 ' + provider + '：目录里没有对应路由的 Credit 系数（' + F.fullNumber(tokens) + ' Tokens 未计入）';
      var c = historyCreditOn(entry.creditHistory, today, entry.credit);
      var via = routeIsExact(r.model, provider, entry) ? '' : '（目录里没有该厂商的路由，按唯一可用路由）';
      return '· ' + (provider ? '厂商 ' + provider + ' → ' : '') + entry.id + ' × ' +
        (c === null ? '--' : Number(c).toFixed(2)) + '（' + F.fullNumber(tokens) + ' Tokens）' + via;
    }
    if (r.routes && r.routes.length) {
      return ['网关系数口径：Tokens × 当日生效的网关系数（/v1/models）'].concat(
        r.routes.map(function (rt) { return line(rt.provider, rt.total_tokens || 0); }));
    }
    var provider = dominantProvider();
    return ['网关系数口径：Tokens × 当日生效的网关系数（/v1/models）',
      '用量接口未返回厂商拆分，按窗口主力厂商推测归属：', line(provider, r.total_tokens || 0)];
  }

  // ---------- CSV 导出 ----------
  function exportCsv() {
    if (!state.tableRows.length) {
      showHeaderNotice('暂无可导出的数据：请等待加载完成或切换周期后再试', 'warn');
      return;
    }
    // 与页面一致：首列名称；模型 ID 紧跟在名称之后，便于对照又便于回溯真实 id
    // 列序同页面：Tokens 用量（4 个 token 列 + 缓存命中率 + 占比）→ Credit（合计 + 占比）；Credit 只给合计
    var header = ['模型名称', '模型 ID', '请求数', '输入 Tokens（缓存未命中）', '输入 Tokens（缓存命中）', '输出 Tokens', 'Tokens 合计',
      '缓存命中率', '占比', 'Credit 合计（' + CREDIT_BASES[creditBasis()].name + '）', 'Credit 占比'];
    // 导出与页面所见一致：筛选词生效时只导出筛选结果
    var rows = visibleSortedTableRows();
    var lines = [header.join(',')];
    rows.forEach(function (r) {
      lines.push([
        csvEscape(r._displayName || r.model),
        csvEscape(r.model),
        r.request_count,
        r._uncached,
        r.cached_tokens || 0,
        r.rsp_tokens,
        r.total_tokens,
        r._cacheRate === null ? '--' : F.hitRate(r._cacheRate),
        F.hitRate(r.share),
        r._credit === null ? '--' : r._credit.toFixed(4),
        r._creditShare === null || r._creditShare === undefined ? '--' : F.hitRate(r._creditShare)
      ].join(','));
      // 已展开的模型在父行之后导出厂商子行（与页面所见一致；未展开则不导出）
      var vendorRows = vendorRowsOf(r);
      if (vendorRows.length > 0 && state.expandedModels[r.model]) {
        vendorRows.forEach(function (rt) {
          var cached = rt.cached_tokens || 0, req = rt.req_tokens || 0;
          var credit = routeCreditStat(r, rt);
          var parentTotal = r.total_tokens || 0;
          var share = parentTotal > 0 ? (rt.total_tokens || 0) / parentTotal : null;
          var parentCredit = r._credit;
          var creditShare = (typeof parentCredit === 'number' && parentCredit > 0 && typeof credit === 'number')
            ? credit / parentCredit : null;
          var reqCount = vendorRequestCount(rt);
          lines.push([
            csvEscape('  └ ' + (rt.provider || '未知厂商')),
            csvEscape(r.model),
            reqCount === null ? '--' : reqCount,
            Math.max(req - cached, 0),
            cached,
            rt.rsp_tokens || 0,
            rt.total_tokens || 0,
            req > 0 ? F.hitRate(cached / req) : '--',
            share === null ? '--' : F.hitRate(share),
            credit === null ? '--' : credit.toFixed(4),
            creditShare === null ? '--' : F.hitRate(creditShare)
          ].join(','));
        });
      }
    });
    // UTF-8 BOM 保证 Excel 打开中文不乱码
    var blob = new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'usage-models-' + state.period + '-' + F.todayStr() + '.csv';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
  }

  function csvEscape(s) {
    s = String(s == null ? '' : s);
    if (/[",\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  }

  // ---------- 手动刷新（15 秒冷却，与后端 FRESH_COOLDOWN_SEC 对齐；可打断旧批次请求） ----------
  function syncRefreshButton() {
    var btn = $('btn-refresh');
    if (!btn) return;
    if (state.manualFirstInFlight) {
      btn.disabled = true;
      btn.textContent = state.cooldownLeft > 0 ? ('刷新中(' + state.cooldownLeft + 's)') : '刷新中…';
      return;
    }
    if (state.cooldownLeft > 0) {
      btn.disabled = true;
      btn.textContent = '刷新(' + state.cooldownLeft + 's)';
      return;
    }
    btn.disabled = false;
    btn.textContent = '刷新';
  }

  function startCooldown(sec) {
    clearTimeout(state.cooldownTimer);
    state.cooldownTimer = null;
    state.cooldownLeft = sec;
    syncRefreshButton();
    if (state.cooldownLeft > 0) {
      state.cooldownTimer = setTimeout(tickCooldown, 1000);
    }
  }

  function manualRefresh() {
    if (state.cooldownLeft > 0 || state.manualFirstInFlight) return;
    state.manualFirstInFlight = true;
    loadAll({ force: true, fresh: true });
    startCooldown(15);
  }

  function tickCooldown() {
    state.cooldownTimer = null;
    if (state.cooldownLeft > 0) state.cooldownLeft--;
    syncRefreshButton();
    if (state.cooldownLeft > 0) {
      state.cooldownTimer = setTimeout(tickCooldown, 1000);
    }
  }

  // ---------- Header 提示 ----------
  function showHeaderNotice(msg, kind, opts) {
    var el = $('header-notice');
    if (!el) return;
    el.innerHTML = '';
    var span = document.createElement('span');
    span.className = 'notice-msg';
    span.textContent = msg;
    el.appendChild(span);
    if (opts && typeof opts.onRetry === 'function') {
      var retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'btn btn-sm notice-retry-btn';
      retryBtn.textContent = '立即重试';
      retryBtn.addEventListener('click', opts.onRetry);
      el.appendChild(retryBtn);
    }
    el.className = 'header-notice notice-' + (kind || 'info');
    el.removeAttribute('title'); // 上一次失败的排查明细不残留
    show(el);
  }
  function hideHeaderNotice() { hide($('header-notice')); }

  // ---------- 连通徽标 ----------
  /**
   * 调稳定的 /v1/models 探测连通性：
   * 成功 → 绿勾 + 消费者 ID，落库目录并写缓存；403（超量封禁等）→ 橙色受限徽标，
   * 目录回退 localStorage 缓存（无缓存则空目录），仍然进面板查用量；
   * 其他失败 → 红叉 + 未连接
   */
  var connCheckSeq = 0;

  function refreshConnBadge() {
    var badge = $('header-conn'), label = $('header-consumer');
    if (!badge || !state.cfg) return;
    var reqCfg = state.cfg;
    var seq = ++connCheckSeq;
    badge.className = 'conn-badge conn-pending';
    label.textContent = '连接中…';
    badge.title = '正在调用 /v1/models 检测网关连通性…';
    API.testConnection(reqCfg).then(function (r) {
      if (seq !== connCheckSeq || !state.cfg ||
          state.cfg.gatewayBaseUrl !== reqCfg.gatewayBaseUrl ||
          state.cfg.apiKey !== reqCfg.apiKey) return;
      if (r.ok && !r.restricted) {
        state.consumer = r.consumer;
        CACHE.saveConsumer(state.cfg.gatewayBaseUrl, r.consumer);
        var catalog = setModelCatalog(r.models);  // 已合并本地系数覆盖
        state.catalogSyncedAt = new Date();
        CACHE.saveCatalog(state.cfg.gatewayBaseUrl, r.models);
        badge.className = 'conn-badge conn-ok';
        label.textContent = r.consumer || '已连接';
        badge.title = '已连接网关，鉴权通过\n消费者：' + (r.consumer || '-') +
          '（点击可复制消费者 ID）\n可用模型 ' + r.models.length + ' 个：' + r.modelIds.join('、');
        renderModelCatalog(catalog);
        // 目录载入后 Credit 系数才可用，补渲染用量卡/趋势 Credit 折线/月进度条（消除与 by-model 的竞态）
        refreshNameDependentViews();
        if (state.cache.model) renderCreditKpi(state.cache.model);
        rerenderTrendWithCredit();
        if (state.cache.byModelMonth !== undefined) renderQuotaBar(state.cache.byModelMonth);
      } else if (r.ok && r.restricted) {
        // Key 有效但被限制（如超量临时封禁）：consumer/目录回退缓存，用量接口照常尝试
        var cached = CACHE.readCatalog(state.cfg.gatewayBaseUrl);
        state.consumer = CACHE.readConsumer(state.cfg.gatewayBaseUrl) || '';
        if (cached) {
          var cachedCatalog = setModelCatalog(cached.models);
          state.catalogSyncedAt = new Date(cached.syncedAt);
          renderModelCatalog(cachedCatalog);
        } else {
          var emptyCatalog = setModelCatalog([]);
          state.catalogSyncedAt = null;
          renderModelCatalog(emptyCatalog);
        }
        badge.className = 'conn-badge conn-restricted';
        label.textContent = state.consumer || '受限访问';
        badge.title = '网关鉴权通过，但 /v1/models 返回 403（Key 可能因超量被临时封禁）\n' +
          '消费者：' + (state.consumer || '未知（无缓存）') +
          '\n模型目录' + (cached ? '来自缓存（同步于 ' + F.dateTime(state.catalogSyncedAt) + '）' : '暂无缓存可用') +
          '\n用量数据若拉取失败将展示最近缓存';
        refreshNameDependentViews();  // 缓存目录同样要让表格/图表按名称重绘
        if (state.cache.model) renderCreditKpi(state.cache.model);
        rerenderTrendWithCredit();
        if (state.cache.byModelMonth !== undefined) renderQuotaBar(state.cache.byModelMonth);
      } else {
        badge.className = 'conn-badge conn-fail';
        label.textContent = '未连接';
        badge.title = '网关连通性检测失败：' + ((r.error && r.error.message) || '未知错误');
      }
    });
  }

  // ---------- 引导视图 ----------
  /** 配置的保存位置：作为 DSH 插件运行时宿主会镜像到 DSH 配置目录；独立打开时只有 localStorage。 */
  function saveTargetLabel() {
    return typeof window.__BRU_PERSIST__ === 'function' ? '本设备（DSH 配置目录）' : '浏览器 localStorage';
  }

  function initOnboarding() {
    var keyInput = $('onboard-key');
    $('onboard-toggle-key').addEventListener('click', function () {
      var isPwd = keyInput.type === 'password';
      keyInput.type = isPwd ? 'text' : 'password';
      this.textContent = isPwd ? '隐藏' : '显示';
    });

    $('onboard-test').addEventListener('click', function () {
      var btn = this;
      var err = $('onboard-error');
      hide(err);
      var rawCfg = Object.assign({}, C.DEFAULTS, {
        gatewayBaseUrl: $('onboard-url').value.trim(),
        apiKey: keyInput.value.trim(),
        creditBasis: C.load().creditBasis || C.DEFAULTS.creditBasis,  // 沿用 config.js 的口径选择
        dailyCreditLimit: numField($('onboard-daily-limit')),
        weeklyCreditLimit: numField($('onboard-weekly-limit')),
        monthlyCreditLimit: numField($('onboard-monthly-limit'))
      });
      var v = C.validate(rawCfg);
      if (!v.ok) { err.textContent = v.errors[0]; show(err); return; }
      var cfg = normalizeCfg(rawCfg);

      btn.disabled = true;
      btn.textContent = '测试中…';
      API.testConnection(cfg).then(function (r) {
        btn.disabled = false;
        btn.textContent = '测试连接';
        if (r.ok && !r.restricted) {
          state.cfg = cfg;
          state.consumer = r.consumer;
          setModelCatalog(r.models);
          // 询问是否记住配置（保存位置随运行环境不同，见 saveTargetLabel）
          if (confirm('连接成功！网关鉴权通过\n消费者：' + (r.consumer || '-') +
            '\n可用模型 ' + r.models.length + ' 个：' + r.modelIds.join('、') +
            '\n\n是否将配置保存到' + saveTargetLabel() + '？\n（下次打开免输入；选择"取消"则仅本次会话生效）')) {
            C.saveLocal(cfg);
          }
          enterPanel();
        } else if (r.ok && r.restricted) {
          // 403：Key 有效但被限制（如超量临时封禁），放行进面板；consumer/目录回退缓存
          state.cfg = cfg;
          var cached = CACHE.readCatalog(cfg.gatewayBaseUrl);
          state.consumer = CACHE.readConsumer(cfg.gatewayBaseUrl) || '';
          if (cached) {
            setModelCatalog(cached.models);
            state.catalogSyncedAt = new Date(cached.syncedAt);
          } else {
            setModelCatalog([]);
            state.catalogSyncedAt = null;
          }
          enterPanel();
        } else {
          var e = r.error || {};
          if (e.code === 'unauthorized') {
            err.textContent = 'API Key 无效（401），请检查后重试';
          } else if (e.code === 'network' || e.code === 'timeout') {
            err.textContent = e.message + '。' + (typeof window.__BRU_PERSIST__ === 'function'
              ? '请确认网关已放行当前页面的 CORS（Access-Control-Allow-Origin）'
              : '若通过 file:// 打开，请确认网关已放行 CORS（Access-Control-Allow-Origin: *）');
          } else {
            err.textContent = e.message || '连接失败';
          }
          show(err);
        }
      });
    });
  }

  function enterPanel() {
    switchView('panel');
    applyTheme(false);
    watchHeaderHeight(); // 面板刚可见时页头高度才可测，进入面板后再量一次
    preloadFromCache();
    refreshConnBadge();
    loadAll();
    setupAutoRefresh();
  }

  // ---------- 自动刷新（间隔来自设置，0 = 关闭；档位只分高/低并按账号错峰；后台标签页不刷新，回到前台补一次） ----------

  /** 自动刷新间隔（分钟，0 表示关闭）：存量配置里的旧档位按不小于原值的最近一档归一 */
  function autoRefreshMinutes() {
    var m = Number((state.cfg && state.cfg.autoRefresh) || 0);
    if (!isFinite(m) || m <= 0) return 0;
    var steps = C.AUTO_REFRESH_STEPS;
    for (var i = 0; i < steps.length; i++) {
      if (steps[i] > 0 && m <= steps[i]) return steps[i];
    }
    return steps[steps.length - 1];
  }

  /**
   * 随机抖动上限（秒）：只往后拖不提前 —— 任何客户端都不会比所选档位更密，负载上限不变；
   * 目的只是避免错峰偏移相同的客户端落在同一秒。
   */
  var AUTO_REFRESH_JITTER_MAX_SEC = 60;

  /** 回前台补刷的随机延迟上限（秒）：多人同时切回前台（开会/午休结束）时把请求摊开 */
  var AUTO_REFRESH_CATCHUP_SPREAD_SEC = 90;

  /** 档位文案：只说高 / 低，不写固定时间（实际间隔按账号错开，见 autoRefreshOffsetMin） */
  function autoRefreshLabel(mins) {
    if (!mins) return '关闭';
    var steps = (C.AUTO_REFRESH_STEPS || []).filter(function (s) { return s > 0; });
    return mins === steps[0] ? '高' : '低';
  }

  /** 页头自动刷新下拉：0 = 关闭，其余档位依次是 高 / 低（档位值取 config.js 的 AUTO_REFRESH_STEPS） */
  function autoRefreshOptions() {
    var labels = ['高', '低'];
    var steps = (C.AUTO_REFRESH_STEPS || []).filter(function (s) { return s > 0; });
    return [{ value: 0, label: '关闭' }].concat(steps.map(function (s, i) {
      return { value: s, label: labels[i] || String(s) };
    }));
  }

  /**
   * 错峰偏移（分钟）：按网关消费者 ID 末两位数字把各客户端的刷新时刻错开。
   * 倒数第二位是符号位（奇数加、偶数减），倒数第一位是偏移量；末两位不是数字时为 0。
   */
  function autoRefreshOffsetMin() {
    var m = /(\d{2})$/.exec(String(state.consumer || ''));
    if (!m) return 0;
    return (Number(m[1].charAt(0)) % 2 === 1 ? 1 : -1) * Number(m[1].charAt(1));
  }

  /** 间隔文案（悬停说明用）：整小时按小时，否则补出分钟 */
  function autoRefreshIntervalText(mins) {
    if (mins % 60 === 0) return (mins / 60) + ' 小时';
    if (mins > 60) return Math.floor(mins / 60) + ' 小时 ' + (mins % 60) + ' 分钟';
    return mins + ' 分钟';
  }

  /** 实际间隔（毫秒）：档位基准 ± 错峰偏移，再叠 0~JITTER 秒随机（只往后拖，不提前） */
  function autoRefreshDelayMs(mins) {
    var base = Math.max(1, mins + autoRefreshOffsetMin()) * 60000;
    return base + Math.round(Math.random() * AUTO_REFRESH_JITTER_MAX_SEC * 1000);
  }

  /**
   * 设置抽屉里的自动刷新说明：规则是固定文案，当前档位与实际间隔在 populateDrawerFields 里拼上去。
   */
  var AUTO_REFRESH_RULE_TIP = '自动刷新在页头切换，只有「关闭 / 高 / 低」两档，不写固定时间。' +
    '实际间隔 = 档位基准（高 120 分钟、低 8 小时）± 你的账号偏移，再叠 0~60 秒随机，' +
    '用来把大家的刷新时刻错开、避免同时请求触发限流。' +
    '偏移取网关消费者 ID 末两位数字：倒数第二位是符号位（奇数加、偶数减），倒数第一位是偏移的分钟数；' +
    '末两位不是数字则不偏移。页面在后台时不刷新，切回前台且已超过间隔会补一次。';

  var autoOptionsBuilt = false;
  var catchupTimer = null;   // 回前台补刷的延迟定时器（null = 无挂起补刷）

  function renderAutoRefresh() {
    var sel = $('header-auto-refresh');
    if (!sel) return;
    if (!autoOptionsBuilt) {
      autoRefreshOptions().forEach(function (o) {
        var opt = document.createElement('option');
        opt.value = String(o.value);
        opt.textContent = o.label;
        sel.appendChild(opt);
      });
      autoOptionsBuilt = true;
    }
    var mins = autoRefreshMinutes();
    sel.value = String(mins);
    sel.title = mins
      ? '自动刷新：' + autoRefreshLabel(mins) + '（约 ' +
        autoRefreshIntervalText(Math.max(1, mins + autoRefreshOffsetMin())) +
        '，按你的账号错开；页面在后台时暂停）'
      : '自动刷新已关闭：只在你点「刷新」或按快捷键 R 时取数';
  }

  /** 改自动刷新间隔：落配置 + 重建定时器 */
  function setAutoRefresh(mins) {
    if (!state.cfg) return;
    var v = Number(mins) || 0;
    state.cfg.autoRefresh = v;
    var stored = C.readLocal() || {};
    C.saveLocal(Object.assign({}, stored, { autoRefresh: v }));
    setupAutoRefresh();
  }

  /**
   * 按当前配置重建定时器；取数在途或页面不可见时跳过本轮。
   * 用 setTimeout 链而非 setInterval：每轮重新取 0~60 秒随机抖动，避免错峰偏移相同的客户端落在同一秒。
   */
  function setupAutoRefresh() {
    renderAutoRefresh();
    if (autoTimer) { clearTimeout(autoTimer); autoTimer = null; }
    if (catchupTimer) { clearTimeout(catchupTimer); catchupTimer = null; }
    var mins = autoRefreshMinutes();
    if (!mins) return;
    autoTimer = setTimeout(function () {
      autoTimer = null;
      if (!document.hidden && !state.inFlight) loadAll();
      setupAutoRefresh();   // 无论本轮是否真的取数，都重排下一轮（抖动重新取）
    }, autoRefreshDelayMs(mins));
  }

  /**
   * 后台标签页定时器跳过取数；回到前台若已超过间隔则补一次。
   * 补刷不立即发：先随机延迟 0~SPREAD 秒再发，避免多人同时切回前台造成的并发尖峰；
   * 延迟期间若页面又切回后台或已有取数在途则取消。
   */
  function bindAutoRefreshVisibility() {
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) {
        if (catchupTimer) { clearTimeout(catchupTimer); catchupTimer = null; }
        return;
      }
      if (state.inFlight) return;
      var mins = autoRefreshMinutes();
      if (!mins || Date.now() - lastLoadAt < mins * 60000) return;
      if (catchupTimer) clearTimeout(catchupTimer);
      catchupTimer = setTimeout(function () {
        catchupTimer = null;
        if (document.hidden || state.inFlight) return;
        loadAll();
      }, Math.round(Math.random() * AUTO_REFRESH_CATCHUP_SPREAD_SEC * 1000));
    });
  }

  /** 离线优先：进面板同步预载缓存 consumer/目录（testConnection 未返回时也能渲染 Credit 与目录表） */
  function preloadFromCache() {
    if (!state.cfg) return;
    if (!state.consumer) state.consumer = CACHE.readConsumer(state.cfg.gatewayBaseUrl) || '';
    if (!state.modelCatalog.length) {
      var cat = CACHE.readCatalog(state.cfg.gatewayBaseUrl);
      if (cat) {
        var catMerged = setModelCatalog(cat.models);
        state.catalogSyncedAt = new Date(cat.syncedAt);
        renderModelCatalog(catMerged);
      }
    }
  }

  function prefillOnboarding(cfg, msg) {
    cfg = cfg || {};
    $('onboard-url').value = cfg.gatewayBaseUrl || '';
    ['daily', 'weekly', 'monthly'].forEach(function (name) {
      var field = $('onboard-' + name + '-limit');
      if (!field) return;
      var cap = cfg[name + 'CreditLimit'];
      field.value = cap == null ? '' : cap;
    });
    $('onboard-key').value = cfg.apiKey || '';
    var err = $('onboard-error');
    if (err) {
      if (msg) { err.textContent = msg; show(err); }
      else { err.textContent = ''; hide(err); }
    }
  }

  // ---------- 设置抽屉 ----------
  var drawerSaveTimer = null;

  function populateDrawerFields(cfg) {
    cfg = cfg || C.load();
    $('set-url').value = cfg.gatewayBaseUrl || '';
    $('set-key').value = cfg.apiKey || '';
    $('set-trenddays').value = cfg.trendDays || 14;
    $('set-theme').value = cfg.theme || 'auto';
    $('set-numstyle').value = cfg.numberStyle || 'wan';
    if ($('set-credit-basis')) $('set-credit-basis').value = cfg.creditBasis === 'gateway' ? 'gateway' : 'server';
    $('set-daily-limit').value = cfg.dailyCreditLimit == null ? '' : cfg.dailyCreditLimit;
    $('set-weekly-limit').value = cfg.weeklyCreditLimit == null ? '' : cfg.weeklyCreditLimit;
    $('set-monthly-limit').value = cfg.monthlyCreditLimit == null ? '' : cfg.monthlyCreditLimit;
    $('set-masked').textContent = cfg.apiKey ? '当前 Key：' + F.maskKey(cfg.apiKey) : '';
    var autoTip = $('set-auto-refresh-tip');
    if (autoTip) {
      var mins = autoRefreshMinutes();
      autoTip.textContent = AUTO_REFRESH_RULE_TIP + (mins
        ? '当前：' + autoRefreshLabel(mins) + '，实际约 ' +
          autoRefreshIntervalText(Math.max(1, mins + autoRefreshOffsetMin())) + '。'
        : '当前：已关闭，只在点「手动刷新」或按快捷键 R 时取数。');
    }
  }

  function openDrawer() {
    clearTimeout(drawerSaveTimer);
    drawerSaveTimer = null;
    populateDrawerFields(state.cfg || C.load());
    hide($('set-message'));
    show($('drawer-mask'));
    show($('drawer'));
    $('drawer-close').focus();
  }

  function closeDrawer() {
    clearTimeout(drawerSaveTimer);
    drawerSaveTimer = null;
    hide($('drawer-mask'));
    hide($('drawer'));
    var settings = $('btn-settings');
    if (settings) settings.focus();
  }

  /** 数字输入读取：空串返回 ''（语义=不限），否则返回 Number（负数交由校验层拦截） */
  function numField(input) {
    var v = String(input.value || '').trim();
    if (v === '') return '';
    return Number(v);
  }

  /** 切换网关/API Key 时清空内存中的旧账号缓存，避免串用上一账号数据 */
  function resetAccountCaches() {
    state.consumer = '';
    state.modelCatalog = [];
    state.creditMap = {};
    state.creditHistMap = {};
    state.catalogById = {};
    state.autoAlias = {};
    state.routeAlias = {};
    state.catalogSyncedAt = null;
    state.tableRows = [];
    state.cache = {
      kpi: null, kpiPeriod: null,
      trend: null, trendPeriod: null,
      creditTrend: null, creditTrendPeriod: null,
      hourly: null, hourlyCredit: null,
      model: null, provider: null,
      byModelMonth: undefined
    };
  }

  /** 配置变更（主题/数字风格/口径/限额）后立即按当前缓存重绘受影响的已渲染板块 */
  function applyCfgToViews() {
    applyTheme(true);
    if (state.cache.kpi && state.cache.kpiPeriod === state.period) renderKpis(state.cache.kpi);
    if (state.cache.model) renderCreditViews();
    else if (state.cache.byModelMonth !== undefined) renderQuotaBar(state.cache.byModelMonth);
  }

  function drawerCollect() {
    return {
      gatewayBaseUrl: $('set-url').value.trim(),
      apiKey: $('set-key').value.trim(),
      trendDays: Number($('set-trenddays').value),
      theme: $('set-theme').value,
      numberStyle: $('set-numstyle').value,
      autoRefresh: autoRefreshMinutes(),  // 沿用页头选择；存量旧档位在此归一
      creditBasis: $('set-credit-basis') ? $('set-credit-basis').value : ((state.cfg && state.cfg.creditBasis) || C.DEFAULTS.creditBasis),
      dailyCreditLimit: numField($('set-daily-limit')),
      weeklyCreditLimit: numField($('set-weekly-limit')),
      monthlyCreditLimit: numField($('set-monthly-limit'))
    };
  }

  function drawerMessage(msg, ok) {
    var el = $('set-message');
    el.textContent = msg;
    el.className = 'drawer-message ' + (ok ? 'msg-ok' : 'msg-error');
    show(el);
  }

  function initDrawer() {
    $('btn-settings').addEventListener('click', openDrawer);
    $('drawer-close').addEventListener('click', closeDrawer);
    $('drawer-mask').addEventListener('click', closeDrawer);
    document.addEventListener('keydown', function (e) {
      var drawer = $('drawer');
      if (!drawer || drawer.classList.contains('hidden')) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        closeDrawer();
        return;
      }
      if (e.key !== 'Tab') return;
      var candidates = drawer.querySelectorAll('input, select, button, [tabindex]:not([tabindex="-1"])');
      var focusable = [];
      Array.prototype.forEach.call(candidates, function (el) {
        if (!el.disabled && el.getClientRects().length > 0) focusable.push(el);
      });
      if (!focusable.length) return;
      var first = focusable[0], last = focusable[focusable.length - 1];
      var active = document.activeElement;
      if (e.shiftKey) {
        if (active === first || !drawer.contains(active)) {
          e.preventDefault();
          last.focus();
        }
      } else if (active === last || !drawer.contains(active)) {
        e.preventDefault();
        first.focus();
      }
    });

    var keyInput = $('set-key');
    $('set-toggle-key').addEventListener('click', function () {
      var isPwd = keyInput.type === 'password';
      keyInput.type = isPwd ? 'text' : 'password';
      this.textContent = isPwd ? '隐藏' : '显示';
    });

    $('set-test').addEventListener('click', function () {
      var cfg = drawerCollect();
      var v = C.validate(cfg);
      if (!v.ok) { drawerMessage(v.errors[0]); return; }
      var btn = this;
      btn.disabled = true;
      btn.textContent = '测试中…';
      API.testConnection(cfg).then(function (r) {
        btn.disabled = false;
        btn.textContent = '测试连接';
        if (r.ok && !r.restricted) {
          drawerMessage('连接成功 · 消费者 ' + (r.consumer || '-') +
            ' · 可用模型 ' + r.models.length + ' 个：' + r.modelIds.join('、'), true);
        } else if (r.ok && r.restricted) {
          drawerMessage('鉴权通过，但 /v1/models 返回 403（Key 可能因超量被临时封禁）；用量查询不受影响', true);
        } else {
          drawerMessage((r.error && r.error.message) || '连接失败');
        }
      });
    });

    $('set-save').addEventListener('click', function () {
      var rawCfg = drawerCollect();
      var v = C.validate(rawCfg);
      if (!v.ok) { drawerMessage(v.errors[0]); return; }
      clearTimeout(drawerSaveTimer);
      drawerSaveTimer = null;
      var prevCfg = state.cfg;
      var cfg = normalizeCfg(rawCfg);
      var authChanged = !prevCfg || prevCfg.gatewayBaseUrl !== cfg.gatewayBaseUrl || prevCfg.apiKey !== cfg.apiKey;
      var persist = typeof window.__BRU_PERSIST__ === 'function';
      if (persist) window.__BRU_PERSIST_PENDING__ = null;
      var saved = C.saveLocal(cfg);
      state.cfg = cfg;
      populateDrawerFields(cfg);
      setupAutoRefresh();
      if (authChanged) {
        resetAccountCaches();
        applyTheme(false);
        preloadFromCache();
      } else {
        applyCfgToViews();
      }
      refreshConnBadge();
      var pending = persist ? window.__BRU_PERSIST_PENDING__ : null;
      var finish = function (ok) {
        var message;
        if (!persist) {
          message = '已保存到浏览器 localStorage';
        } else if (ok) {
          message = '已保存到本设备（DSH 配置目录）';
        } else {
          message = '已保存到当前浏览器，但 DSH 配置目录同步失败（重启后可能丢失；请刷新页面或重启 DSH 后重试）';
        }
        drawerMessage(message, ok);
        if (ok) {
          drawerSaveTimer = setTimeout(function () {
            drawerSaveTimer = null;
            closeDrawer();
            if (state.cfg) loadAll({ force: true });
          }, 600);
        }
      };
      if (persist) {
        if (pending && typeof pending.then === 'function') {
          pending.then(function (ok) { finish(ok === true); }, function () { finish(false); });
        } else {
          finish(false);
        }
      } else {
        finish(saved);
      }
    });

    $('set-clear').addEventListener('click', function () {
      if (typeof confirm === 'function' && !confirm('确定要清除已保存的配置吗？清除后需要重新填写网关地址与 API Key。')) return;
      clearTimeout(drawerSaveTimer);
      drawerSaveTimer = null;
      var persist = typeof window.__BRU_PERSIST__ === 'function';
      if (persist) window.__BRU_PERSIST_PENDING__ = null;
      C.clearLocal();
      var pending = persist ? window.__BRU_PERSIST_PENDING__ : null;
      var finish = function (ok) {
        if (!ok) {
          drawerMessage('已清除当前浏览器配置，但 DSH 配置目录清除失败', false);
          return;
        }
        if (persist) {
          // 插件启动时把宿主配置快照放进了 APP_CONFIG；清除后要回到原始基线，
          // 否则 C.load() 会把刚删掉的 API Key 从内存里读回来。
          window.APP_CONFIG = window.__BRU_DSH_BASE_CONFIG__ || {};
        }
        var prevCfg = state.cfg;
        var reloaded = C.load();
        state.creditOverrides = (reloaded.creditOverrides && typeof reloaded.creditOverrides === 'object') ? reloaded.creditOverrides : {};
        var rv = C.validate(reloaded);
        if (rv.ok) {
          var nextCfg = normalizeCfg(reloaded);
          var authChanged = !prevCfg || prevCfg.gatewayBaseUrl !== nextCfg.gatewayBaseUrl || prevCfg.apiKey !== nextCfg.apiKey;
          state.cfg = nextCfg;
          populateDrawerFields(nextCfg);
          setupAutoRefresh();
          if (authChanged) {
            resetAccountCaches();
            applyTheme(false);
            preloadFromCache();
          } else {
            applyCfgToViews();
          }
          drawerMessage(persist ? '已清除保存的配置，已恢复默认配置' : '已清除浏览器中保存的配置，已恢复 config.js / 默认配置', true);
          refreshConnBadge();
          loadAll({ force: true });
        } else {
          resetAccountCaches();
          state.cfg = null;
          closeDrawer();
          prefillOnboarding(reloaded, persist ? '已清除保存的配置，请重新配置网关地址与 API Key' : '已清除浏览器中保存的配置，请重新配置网关地址与 API Key');
          switchView('onboarding');
        }
      };
      if (persist) {
        if (pending && typeof pending.then === 'function') {
          pending.then(function (ok) { finish(ok === true); }, function () { finish(false); });
        } else {
          finish(false);
        }
      } else {
        finish(true);
      }
    });
  }
  function selectPeriod(p) {
    if (!p || p === state.period) return;
    state.period = p;
    Array.prototype.forEach.call(document.querySelectorAll('#period-seg button'), function (b) {
      var active = b.getAttribute('data-period') === p;
      b.classList.toggle('active', active);
      b.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    loadAll();
  }

  function isEditableTarget(el) {
    if (!el) return false;
    if (el.isContentEditable) return true;
    var tag = el.tagName ? el.tagName.toUpperCase() : '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (el.closest && el.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]')) {
      return true;
    }
    return false;
  }

  // ---------- 启动 ----------
  function init() {
    // http:// 协议打开的黄色警告横幅（file:// 与 https:// 不提示）。
    // DSH 集成：桌面版 GUI 固定使用回环 http 地址，此时明文风险只在本机，不再提示；
    // 通过局域网地址打开时仍保留原提示。独立页面保持原有行为（含本地 http）。
    var loopbackHost = /^(127(?:\.\d{1,3}){3}|localhost|\[::1\]|::1)$/.test(location.hostname || '');
    if (location.protocol === 'http:' &&
      (typeof window.__BRU_PERSIST__ !== 'function' || !loopbackHost)) show($('insecure-banner'));

    // Credit 计量口径升级公告：点击关闭并记忆（一次性提示）。
    // DSH 集成：只对当前 origin 已保存过配置的用户展示；跨重启的配置由 Host 保存，
    // 不触发这条升级公告。独立页面保持原有行为（无 __BRU_PERSIST__）。
    var returning = C.hasLocal();
    var up = $('upgrade-notice');
    var upDismissed = false;
    try { upDismissed = !!window.localStorage.getItem('notice-credit-v2-dismissed'); } catch (e) { /* 无存储权限时跳过 */ }
    var showUpgrade = typeof window.__BRU_PERSIST__ !== 'function' || returning;
    if (up && showUpgrade && !upDismissed) {
      var dismissUpgrade = function () {
        try { window.localStorage.setItem('notice-credit-v2-dismissed', '1'); } catch (e) { /* ignore */ }
        hide(up);
      };
      up.title = '点击关闭且不再提示';
      up.setAttribute('role', 'button');
      up.setAttribute('tabindex', '0');
      up.addEventListener('click', dismissUpgrade);
      up.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          dismissUpgrade();
        }
      });
      show(up);
    }

    // 消费者徽标点击复制消费者 ID
    var connBadge = $('header-conn');
    if (connBadge) {
      connBadge.addEventListener('click', function () {
        if (state.consumer) copyWithToast(state.consumer, '已复制消费者 ID：' + state.consumer);
      });
    }

    // 说明横幅：仅支持当前会话内存状态收起，刷新后恢复（不写入 localStorage）
    var tipEl = $('header-tip');
    var tipDismiss = $('btn-tip-dismiss');
    if (tipEl && state.tipDismissed) hide(tipEl);
    if (tipEl && tipDismiss) {
      tipDismiss.addEventListener('click', function () {
        state.tipDismissed = true;
        hide(tipEl);
      });
    }

    // 周期切换
    Array.prototype.forEach.call(document.querySelectorAll('#period-seg button'), function (btn) {
      btn.setAttribute('aria-pressed', btn.classList.contains('active') ? 'true' : 'false');
      btn.addEventListener('click', function () {
        selectPeriod(this.getAttribute('data-period'));
      });
    });

    // 主题切换
    ['light', 'dark', 'auto'].forEach(function (t) {
      $('theme-' + t).addEventListener('click', function () { setTheme(t); });
    });

    $('btn-refresh').addEventListener('click', manualRefresh);
    $('btn-export').addEventListener('click', exportCsv);

    // 表格排序（鼠标点击或键盘 Enter / Space）
    Array.prototype.forEach.call(document.querySelectorAll('#model-table th[data-key]'), function (th) {
      th.tabIndex = 0;
      th.setAttribute('aria-sort', 'none');
      function activateSort() {
        var key = this.getAttribute('data-key');
        if (state.tableSort.key === key) state.tableSort.dir *= -1;
        else state.tableSort = { key: key, dir: key === 'model' ? 1 : -1 };
        sortAndRender();
      }
      th.addEventListener('click', activateSort);
      th.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          activateSort.call(this);
        }
      });
    });

    // 可用模型目录排序：直接点列头（模型 / Credit 系数 / 生效日期），每个列头三态循环（默认方向 → 反方向 → 不排序），
    // 生效日期首次点击默认倒序（最新在前），其余列默认正序；三列互斥，记住上次选择，切换即本地重排（无需重新请求）
    state.catalogSort = readCatalogSort();
    syncCatalogSortUI();
    Array.prototype.forEach.call(document.querySelectorAll('#catalog-list .catalog-list-head .cat-col'), function (btn) {
      btn.addEventListener('click', function () {
        var key = this.getAttribute('data-cat-sort');
        if (!CATALOG_SORT_NAMES[key]) return;
        var next = nextCatalogSort(key);
        if (next === state.catalogSort) return;
        state.catalogSort = next;
        saveCatalogSort(next);
        if (state.modelCatalog.length) renderModelCatalog(state.modelCatalog);
        else syncCatalogSortUI();
      });
    });

    // 常用快捷键：Esc 关闭抽屉/限额表单/浮层；非输入聚焦状态下 1/2/3 切周期、R 刷新、/ 聚焦模型搜索
    document.addEventListener('keydown', function (e) {
      var drawer = $('drawer');
      var qForm = $('quota-form');
      if (e.key === 'Escape' || e.keyCode === 27) {
        if (drawer && !drawer.classList.contains('hidden')) { closeDrawer(); return; }
        if (qForm && !qForm.classList.contains('hidden')) {
          hide(qForm);
          var qMsg = $('q-msg');
          if (qMsg) hide(qMsg);
          var qBtn = $('btn-quota-config');
          if (qBtn) qBtn.textContent = '配置限额';
          return;
        }
        hideCatTip();
        return;
      }
      var panelView = $('view-panel');
      if (!panelView || panelView.classList.contains('hidden')) return;
      if (drawer && !drawer.classList.contains('hidden')) return;
      if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
      if (isEditableTarget(e.target) || isEditableTarget(document.activeElement)) return;

      if (e.key === '1') selectPeriod('today');
      else if (e.key === '2') selectPeriod('week');
      else if (e.key === '3') selectPeriod('month');
      else if (e.key === 'r' || e.key === 'R') manualRefresh();
      else if (e.key === '/') {
        if (e.preventDefault) e.preventDefault();
        var rail = $('card-catalog');
        if (rail && rail.classList.contains('collapsed')) applyRailState(false, true);
        var catSearch = $('cat-search');
        if (catSearch) {
          catSearch.focus();
          if (catSearch.select) catSearch.select();
        }
      }
    });

    var autoSel = $('header-auto-refresh');
    if (autoSel) {
      autoSel.addEventListener('change', function () { setAutoRefresh(this.value); });
    }

    bindAutoRefreshVisibility();

    initOnboarding();
    initDrawer();
    initQuotaCard();
    initCatalogRail();
    initCatTip();
    initCatSearch();
    initTableSearch();
    watchHeaderHeight();

    // 配置加载与校验：localStorage > config.js
    var cfg = C.load();
    // 本地系数覆盖只来自 config.js，进面板 / 走引导两条路都带着
    state.creditOverrides = (cfg.creditOverrides && typeof cfg.creditOverrides === 'object') ? cfg.creditOverrides : {};
    var v = C.validate(cfg);
    if (v.ok) {
      state.cfg = normalizeCfg(cfg);
      enterPanel();
    } else {
      applyTheme(false);
      prefillOnboarding(cfg, (cfg.gatewayBaseUrl || cfg.apiKey) ? ('配置校验未通过：' + v.errors[0]) : '');
      switchView('onboarding');
    }
  }

  // DSH 集成：宿主页面在 ECharts 晚到或 DSH 主题切换后刷新已渲染内容。
  window.BRU.panel = {
    retheme: function () {
      // 用户明确选择浅色/深色时，DSH 主题变化不应覆盖其选择。
      if (state.cfg && state.cfg.theme !== 'auto') return;
      applyTheme(true);
    },
    rerenderCharts: function () { renderCachedCharts(); },
    dispose: function () {
      if (state.cooldownTimer) { clearTimeout(state.cooldownTimer); state.cooldownTimer = null; }
      clearTimeout(railResizeTimer);
      if (headerResizeObserver) { headerResizeObserver.disconnect(); headerResizeObserver = null; }
    }
  };

  // ECharts 未加载成功时进入面板会报错，这里兜底提示
  if (!window.echarts) {
    window.addEventListener('load', function () {
      if (!window.echarts) {
        var err = $('onboard-error');
        if (err) { err.textContent = 'ECharts 加载失败（CDN 不可达），图表将无法显示'; }
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
