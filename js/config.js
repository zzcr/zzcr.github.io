/**
 * 配置读取 / 校验 / localStorage 覆盖
 * 优先级：localStorage > config.js（window.APP_CONFIG）
 */
(function () {
  'use strict';

  var STORAGE_KEY = 'blueregion-usage.config.v1';

  /** 自动刷新可选档位（分钟），0 表示关闭；两档：120（高）/ 480（低），不设更密的档位以免触发网关限流 */
  var AUTO_REFRESH_STEPS = [0, 120, 480];

  var DEFAULTS = {
    trendDays: 14,
    theme: 'auto',
    numberStyle: 'wan',
    autoRefresh: 0,          // 自动刷新间隔（分钟）：0 = 关闭（仅手动刷新，默认），可选 120（高）/ 480（低）
    creditBasis: 'server',   // Credit 统计口径：'gateway' 网关系数（Tokens × /v1/models 实时系数）| 'server' 成本价（后端按 token 类型 × 目录价 × 厂商折扣）
    dailyCreditLimit: null,
    weeklyCreditLimit: null,
    monthlyCreditLimit: null
  };

  /** 读取 localStorage 中的覆盖配置（无则返回 null） */
  function readLocal() {
    try {
      var raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      var obj = JSON.parse(raw);
      return (obj && typeof obj === 'object') ? obj : null;
    } catch (e) {
      return null; // localStorage 不可用或内容损坏时静默降级
    }
  }

  var LIMIT_CONFIG_KEYS = {
    dailyCreditLimit: 1,
    weeklyCreditLimit: 1,
    monthlyCreditLimit: 1
  };
  var LIMIT_CONFIG_LABELS = {
    dailyCreditLimit: '每日 Credit 限额',
    weeklyCreditLimit: '每周 Credit 限额',
    monthlyCreditLimit: '每月 Credit 限额'
  };

  /** 合并配置：localStorage 覆盖 config.js，再补默认值 */
  function load() {
    var fileCfg = (typeof window.APP_CONFIG === 'object' && window.APP_CONFIG) || {};
    var localCfg = readLocal() || {};
    var merged = {};
    // creditOverrides 只从 config.js 读（引导页 / 设置抽屉不写它，localStorage 里没有这个键）
    var keys = ['gatewayBaseUrl', 'apiKey', 'trendDays', 'theme', 'numberStyle', 'autoRefresh', 'creditBasis',
      'dailyCreditLimit', 'weeklyCreditLimit', 'monthlyCreditLimit', 'creditOverrides'];
    keys.forEach(function (k) {
      if (LIMIT_CONFIG_KEYS[k] && Object.prototype.hasOwnProperty.call(localCfg, k)) {
        merged[k] = (localCfg[k] === '' || localCfg[k] === undefined || localCfg[k] === null) ? null : localCfg[k];
      } else if (localCfg[k] !== undefined && localCfg[k] !== null && localCfg[k] !== '') {
        merged[k] = localCfg[k];
      } else if (fileCfg[k] !== undefined && fileCfg[k] !== null && fileCfg[k] !== '') {
        merged[k] = fileCfg[k];
      } else if (DEFAULTS[k] !== undefined) {
        merged[k] = DEFAULTS[k];
      }
    });
    return merged;
  }

  /**
   * 校验配置，返回 { ok, errors: string[], cfg }
   * gatewayBaseUrl 必须是合法 http(s) URL；apiKey 必填
   */
  function validate(cfg) {
    var errors = [];
    cfg = cfg || {};

    var base = (cfg.gatewayBaseUrl || '').trim();
    var isSnapshot = base === '__snapshot__';
    if (!base) {
      errors.push('网关地址（gatewayBaseUrl）必填');
    } else if (!isSnapshot) {
      try {
        var u = new URL(base);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') {
          errors.push('网关地址必须是 http(s) URL');
        }
      } catch (e) {
        errors.push('网关地址不是合法 URL');
      }
    }

    if (!isSnapshot && !(cfg.apiKey || '').trim()) {
      errors.push('API Key（apiKey）必填');
    }

    var days = Number(cfg.trendDays);
    if (cfg.trendDays !== undefined && cfg.trendDays !== '') {
      if (!isFinite(days) || days < 1 || days > 15) errors.push('趋势天数（trendDays）必须在 1-15 之间');
    }

    if (cfg.theme && ['auto', 'light', 'dark'].indexOf(cfg.theme) < 0) {
      errors.push('主题（theme）只能是 auto / light / dark');
    }
    if (cfg.numberStyle && ['wan', 'intl'].indexOf(cfg.numberStyle) < 0) {
      errors.push('数字风格（numberStyle）只能是 wan / intl');
    }
    if (cfg.creditBasis && ['gateway', 'server'].indexOf(cfg.creditBasis) < 0) {
      errors.push('Credit 统计口径（creditBasis）只能是 gateway（网关系数）/ server（成本价）');
    }
    if (cfg.autoRefresh !== undefined && cfg.autoRefresh !== null && cfg.autoRefresh !== '') {
      var ar = Number(cfg.autoRefresh);
      // 只放开低频档位，避免自动刷新过密触发网关限流
      if (!isFinite(ar) || AUTO_REFRESH_STEPS.indexOf(ar) < 0) {
        errors.push('自动刷新间隔（autoRefresh，分钟）只能是 0（关闭）/ 120（高）/ 480（低）');
      }
    }

    // 限额类字段：空表示不限，否则必须是非负数字
    ['dailyCreditLimit', 'weeklyCreditLimit', 'monthlyCreditLimit'].forEach(function (k) {
      var raw = cfg[k];
      if (raw === undefined || raw === null || raw === '') return;
      var n = Number(raw);
      if (!isFinite(n) || n < 0) errors.push((LIMIT_CONFIG_LABELS[k] || k) + '必须是非负数字');
    });

    // creditOverrides（可选）：{ 模型ID: 非负数字 | '另一个模型ID' | { credit, history: [{from, credit}] } }
    var ov = cfg.creditOverrides;
    if (ov !== undefined && ov !== null && ov !== '') {
      if (typeof ov !== 'object' || Array.isArray(ov)) {
        errors.push('creditOverrides 必须是对象，如 { "glm-5.4": 1.5 }');
      } else {
        Object.keys(ov).forEach(function (id) {
          var v = ov[id];
          if (typeof v === 'number' && isFinite(v) && v >= 0) return;
          if (typeof v === 'string' && v) return;
          var creditOk = v && (v.credit === undefined || (typeof v.credit === 'number' && isFinite(v.credit) && v.credit >= 0));
          var histOk = v && (v.history === undefined || (Array.isArray(v.history) && v.history.every(function (e) {
            return e && typeof e.from === 'string' && typeof e.credit === 'number' && isFinite(e.credit) && e.credit >= 0;
          })));
          if (v && typeof v === 'object' && !Array.isArray(v) && creditOk && histOk) return;
          errors.push('creditOverrides.' + id + ' 必须是非负数字、另一个模型 ID（字符串）或 { credit, history } 对象');
        });
      }
    }

    return { ok: errors.length === 0, errors: errors, cfg: cfg };
  }

  /** 保存到 localStorage（记住配置）
   *  DSH 集成：同时镜像到 Host 侧配置文件（__BRU_PERSIST__），
   *  因为桌面版每次启动使用不同的随机端口，localStorage 的 origin 不稳定。 */
  function saveLocal(cfg) {
    var stored = false;
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
      stored = true;
    } catch (e) { /* localStorage 不可用时仍尝试 Host 持久化 */ }
    try {
      if (typeof window.__BRU_PERSIST__ === 'function') {
        window.__BRU_PERSIST__(cfg);
        stored = true;
      }
    } catch (e) { /* Host 持久化失败不影响当前会话 */ }
    return stored;
  }

  /** 清除 localStorage 覆盖配置（同时清除 Host 侧保存的配置） */
  function clearLocal() {
    try { window.localStorage.removeItem(STORAGE_KEY); } catch (e) { /* ignore */ }
    try {
      if (typeof window.__BRU_PERSIST__ === 'function') window.__BRU_PERSIST__(null);
    } catch (e) { /* ignore */ }
  }

  /** 是否存在 localStorage 覆盖配置 */
  function hasLocal() {
    return readLocal() !== null;
  }

  window.BRU = window.BRU || {};
  window.BRU.config = {
    load: load,
    validate: validate,
    saveLocal: saveLocal,
    clearLocal: clearLocal,
    hasLocal: hasLocal,
    readLocal: readLocal,
    AUTO_REFRESH_STEPS: AUTO_REFRESH_STEPS,
    DEFAULTS: DEFAULTS
  };
})();
