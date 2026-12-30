/**
 * fetch 封装：鉴权头、10s 超时（AbortController）、错误归一化
 * 归一化错误结构：{ status: Number|null, code: string, message: string }
 *   code: 'unauthorized' | 'restricted' | 'rate_limit' | 'http' | 'timeout' | 'network' | 'bad_response'
 * 网络类失败（fetch TypeError）会先自动重试 1 次再判定，避免瞬时抖动被误报成跨域/Key 问题。
 */
(function () {
  'use strict';

  var TIMEOUT_MS = 10000;
  var FRESH_TIMEOUT_MS = 15000;
  var PROBE_TIMEOUT_MS = 5000;
  var PROBE_CACHE_MS = 5000;
  var RETRY_DELAY_MS = 400;
  var SNAPSHOT_SENTINEL = '__snapshot__';
  var SNAPSHOT_CACHE_MS = 5000;
  var snapshotState = { at: 0, promise: null, data: null };

  function isSnapshotMode(cfg) {
    return !!(cfg && String(cfg.gatewayBaseUrl || '').trim() === SNAPSHOT_SENTINEL);
  }

  function formatSnapshotTime(iso) {
    if (!iso) return '尚未同步';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    var p = function (n) { return (n < 10 ? '0' : '') + n; };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
      ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function updateSnapshotBanner(snap, modeActive) {
    var banner = document.getElementById('snapshot-banner');
    if (!banner) return;
    if (!modeActive) {
      banner.classList.add('hidden');
      return;
    }
    var textEl = document.getElementById('snapshot-banner-text');
    if (textEl) {
      if (!snap || snap.status !== 'ready') {
        textEl.textContent = 'GitHub Actions 快照尚未初始化：请在仓库 Settings → Secrets 配置 BLUE_GATEWAY_BASE_URL 与 BLUE_API_KEY 并运行一次工作流（或点右侧「切换直连模式」临时查询）';
      } else {
        textEl.textContent = 'GitHub Actions 定时快照模式 · 最近同步：' + formatSnapshotTime(snap.fetchedAt) + '（页面不存储任何 API Key）';
      }
    }
    banner.classList.remove('hidden');
  }

  function applySnapshotLimits(snap) {
    if (!snap || !snap.limits || typeof window.APP_CONFIG !== 'object' || !window.APP_CONFIG) return;
    ['dailyCreditLimit', 'weeklyCreditLimit', 'monthlyCreditLimit'].forEach(function (k) {
      var v = snap.limits[k];
      if (typeof v === 'number' && isFinite(v) && v >= 0 && window.APP_CONFIG[k] === null) {
        window.APP_CONFIG[k] = v;
      }
    });
  }

  function loadSnapshot(forceFresh) {
    var now = Date.now();
    if (!forceFresh && snapshotState.promise && (now - snapshotState.at) < SNAPSHOT_CACHE_MS) {
      return snapshotState.promise;
    }
    snapshotState.at = now;
    var url = './data/snapshot.json' + (forceFresh ? ('?t=' + now) : ('?v=' + Math.floor(now / 60000)));
    snapshotState.promise = fetch(url, { cache: 'no-store' })
      .then(function (resp) {
        if (!resp.ok) {
          throw { status: resp.status, code: 'http', message: '读取静态快照 data/snapshot.json 失败（HTTP ' + resp.status + '）' };
        }
        return resp.json();
      })
      .then(function (snap) {
        snapshotState.data = snap;
        applySnapshotLimits(snap);
        updateSnapshotBanner(snap, true);
        return snap;
      }, function (err) {
        snapshotState.promise = null;
        if (err && typeof err.code === 'string') throw err;
        throw { status: null, code: 'network', message: '无法读取静态快照 data/snapshot.json' };
      });
    return snapshotState.promise;
  }

  function sliceDailyPayload(payload, days) {
    if (!payload || typeof payload !== 'object') return null;
    if (!Array.isArray(payload.data) || !days || !isFinite(Number(days))) return payload;
    var n = Math.max(1, Math.floor(Number(days)));
    return Object.assign({}, payload, { data: payload.data.slice(-n) });
  }

  function pickPerformancePayload(perfMap, hours) {
    if (!perfMap || typeof perfMap !== 'object') return null;
    var keys = Object.keys(perfMap).map(Number).filter(function (k) { return isFinite(k) && perfMap[String(k)]; });
    if (!keys.length) return null;
    keys.sort(function (a, b) { return a - b; });
    var target = Number(hours) || 24;
    for (var i = 0; i < keys.length; i++) {
      if (keys[i] >= target) return perfMap[String(keys[i])];
    }
    return perfMap[String(keys[keys.length - 1])];
  }

  function resolveFromSnapshot(snap, path, params) {
    if (!snap || snap.status !== 'ready') {
      return Promise.reject({
        status: null,
        code: 'http',
        message: '尚未同步蓝区用量快照：请在 GitHub 仓库 Secrets 中配置 BLUE_GATEWAY_BASE_URL 和 BLUE_API_KEY 后运行一次 Actions，或在右上角「设置」中填入网关与 Key 临时直连'
      });
    }
    var ep = snap.endpoints || {};
    var p = params || {};
    var data = null;

    if (path === '/v1/models') {
      data = ep.models || { object: 'list', consumer: 'snapshot', data: [] };
    } else if (path === '/v1/usage/summary') {
      data = ep.summary && ep.summary[p.window || 'today'];
    } else if (path === '/v1/usage/by-model') {
      data = ep.byModel && ep.byModel[p.window || 'today'];
    } else if (path === '/v1/usage/by-provider') {
      data = ep.byProvider && ep.byProvider[p.window || 'today'];
    } else if (path === '/v1/usage/daily') {
      data = sliceDailyPayload(ep.daily, p.days);
    } else if (path === '/v1/usage/daily-credit') {
      data = sliceDailyPayload(ep.dailyCredit, p.days);
    } else if (path === '/v1/usage/hourly') {
      data = ep.hourly;
    } else if (path === '/v1/usage/hourly-credit') {
      data = ep.hourlyCredit;
    } else if (path === '/v1/usage/performance') {
      data = pickPerformancePayload(ep.performance, p.hours);
    }

    if (!data) {
      return Promise.reject({ status: 404, code: 'http', message: '快照中未包含该端点数据（' + path + '）' });
    }
    return Promise.resolve(data);
  }

  // 网络类失败（已自动重试 1 次仍失败）的最终提示：只陈述事实并列出可能原因，
  // 不替用户断定「Key 无效」——浏览器无法区分 401 无跨域头、预检被拒与连接中断
  var REJECTED_MESSAGE = '网关可达，但这次请求被浏览器拒绝（已自动重试 1 次仍失败）。可能原因：' +
    '① 网络瞬时中断或连接被重置；' +
    '② API Key 无效——网关对鉴权失败的 401 不附加跨域头，浏览器会把它伪装成网络错误；' +
    '③ 网关或中间代理未放行当前来源 / Authorization 预检。' +
    '排查：按 F12 打开 Network 面板看失败的那条请求——若有 OPTIONS 预检失败 → 预检问题；' +
    '若无状态码 → 多为 401 或连接中断；也可直接在浏览器打开「网关地址/models」，能返回 JSON 说明 Key 与跨域都正常';

  // no-cors 可达性探测结果短缓存: 并发多接口同时失败时共用同一次探测, 5s 内不重探
  var probeCache = { key: '', at: 0, promise: null };

  /**
   * no-cors 模式探测网关可达性。no-cors 不校验 CORS 头, 只要网络层建联成功、
   * 服务端返回任何响应(含被 CORS 拦截的 401)都会 resolve(opaque);
   * 仅域名解析失败 / 连接被拒时 reject。
   * 注意: 它只能证明「网关可达」, 无法证明请求为何被浏览器拒绝 —— 探测不带
   * Authorization 头, 不触发预检, 所以预检被拒、401 无跨域头、连接中断它都判为可达。
   */
  function probeGateway(base) {
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, PROBE_TIMEOUT_MS);
    return fetch(base + '/v1/models', { method: 'GET', mode: 'no-cors', signal: ctrl.signal })
      .then(function () { clearTimeout(timer); return true; })
      .catch(function () { clearTimeout(timer); return false; });
  }

  function probeCached(base) {
    var now = Date.now();
    if (probeCache.key === base && (now - probeCache.at) < PROBE_CACHE_MS && probeCache.promise) {
      return probeCache.promise;
    }
    probeCache.key = base;
    probeCache.at = now;
    probeCache.promise = probeGateway(base).catch(function () { return false; });
    return probeCache.promise;
  }

  function normalizeError(err, status, timeoutMs) {
    if (err && err.name === 'AbortError') {
      var sec = Math.round((timeoutMs || TIMEOUT_MS) / 1000);
      return { status: null, code: 'timeout', message: '请求超时（' + sec + ' 秒未响应）' };
    }
    if (status === 401) {
      return { status: 401, code: 'unauthorized', message: 'API Key 无效或已过期（401）' };
    }
    if (status === 403) {
      // 403 = Key 有效但被限制（如超量临时封禁）：鉴权已通过，仅资源不可访问
      return { status: 403, code: 'restricted', message: 'API Key 有效但被限制访问（403），可能已被临时封禁' };
    }
    if (status === 404) {
      // 404 多为网关地址配置问题 (如多带 /v1 后缀), 给出可操作的排查方向
      return { status: 404, code: 'http', message: '网关返回错误（HTTP 404）：请检查网关地址配置（是否多带 /v1 后缀）' };
    }
    if (status === 429) {
      return { status: 429, code: 'rate_limit', message: '请求过于频繁（HTTP 429），正在重试或请稍后再试' };
    }
    if (typeof status === 'number') {
      return { status: status, code: 'http', message: '网关返回错误（HTTP ' + status + '）' };
    }
    return { status: null, code: 'network', message: '网络失败：地址不可达、CORS 未放行或网关地址有误' };
  }

  /**
   * 单次请求：成功 resolve 响应 JSON，失败 reject。
   * reject 的值分两类：已归一化的错误对象（带 code），或 fetch 自身的原始异常（无 code）。
   * 用 then(onFulfilled, onRejected) 而不是 catch，只捕获 fetch 自身的失败，
   * 避免把成功链路里的异常误判成网络错误。
   */
  function fetchOnce(url, cfg, timeoutMs) {
    var ms = (typeof timeoutMs === 'number' && timeoutMs > 0) ? timeoutMs : TIMEOUT_MS;
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, ms);
    return fetch(url, {
      method: 'GET',
      headers: { 'Authorization': 'Bearer ' + cfg.apiKey },
      signal: ctrl.signal
    }).then(function (resp) {
      return resp.text().then(function (text) {
        clearTimeout(timer);
        var body = null;
        try { body = text ? JSON.parse(text) : null; } catch (e) { /* 非 JSON */ }
        if (!resp.ok) {
          var nerr = normalizeError(null, resp.status, ms);
          // 兼容后端 {error:{message}} 与 APIG 网关顶层 {error_code, error_message} 错误格式
          if (body && body.error && body.error.message) {
            nerr.message = body.error.message;
          } else if (body && body.error_message) {
            nerr.errorCode = body.error_code || '';
            if (body.error_code === 'function_dial_timeout') {
              nerr.message = '函数连接超时（function_dial_timeout）';
            } else {
              nerr.message = body.error_code
                ? (body.error_message + '（' + body.error_code + '）')
                : body.error_message;
            }
          }
          if ((resp.status === 429 || resp.status === 503) && resp.headers && resp.headers.get) {
            var ra = resp.headers.get('Retry-After');
            if (ra && /^\d+(\.\d+)?$/.test(ra.trim())) {
              nerr.retryAfterMs = Math.min(5000, Math.max(500, Math.round(Number(ra.trim()) * 1000)));
            }
          }
          throw nerr;
        }
        if (body === null || typeof body !== 'object') {
          throw { status: resp.status, code: 'bad_response', message: '响应不是合法 JSON' };
        }
        return body;
      }, function (readErr) {
        clearTimeout(timer);
        // 响应头已到但响应体读取失败：先分清是超时中止还是连接被重置，两者都与「跨域被拦」无关
        if (ctrl.signal && ctrl.signal.aborted) {
          throw { status: null, code: 'timeout', message: '请求超时（' + Math.round(ms / 1000) + ' 秒未响应）' };
        }
        throw {
          status: resp.status, code: 'bad_response',
          message: '响应体读取中断（连接被重置），请重试'
        };
      });
    }, function (err) {
      clearTimeout(timer);
      throw err;
    });
  }

  function wait(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  /**
   * 发起 GET 请求
   * @param {Object} cfg  含 gatewayBaseUrl / apiKey
   * @param {string} path 如 /v1/usage/summary
   * @param {Object} [params] query 参数
   * @returns {Promise<Object>} 成功 resolve 响应 JSON，失败 reject 归一化错误
   */
  function get(cfg, path, params) {
    if (isSnapshotMode(cfg)) {
      return loadSnapshot(!!(params && params.fresh)).then(function (snap) {
        return resolveFromSnapshot(snap, path, params);
      });
    }
    updateSnapshotBanner(null, false);
    return new Promise(function (resolve, reject) {
      // 规范化网关地址: 去尾斜杠, 并容错去掉误填的 /v1 版本后缀
      // (面板请求的 path 自带 /v1 前缀, base 若再带 /v1 会拼出 /v1/v1/... 导致网关 404)
      var base = String(cfg.gatewayBaseUrl || '').replace(/\/+$/, '').replace(/\/v\d+(\.\d+)?$/, '');
      var url;
      try {
        url = new URL(base + path);
        if (params) {
          Object.keys(params).forEach(function (k) {
            if (params[k] !== undefined && params[k] !== null) {
              url.searchParams.set(k, params[k]);
            }
          });
        }
      } catch (e) {
        reject({ status: null, code: 'bad_response', message: '网关地址非法：' + e.message });
        return;
      }
      var target = url.toString();
      var timeoutMs = (params && params.fresh) ? FRESH_TIMEOUT_MS : TIMEOUT_MS;

      // 归一化错误对象的 code 是字符串；fetch 抛出的 DOMException(如 AbortError) 的 code 是数字，
      // 不能当成「已归一化」，否则超时会以原始异常形态漏出去
      function isNormalized(e) { return !!(e && typeof e.code === 'string'); }

      fetchOnce(target, cfg, timeoutMs).then(resolve, function (err) {
        if (isNormalized(err)) { reject(err); return; }    // HTTP 错误 / 响应体异常 / 超时
        var nerr = normalizeError(err, undefined, timeoutMs);
        if (nerr.code !== 'network') { reject(nerr); return; }

        // fetch TypeError 可能是瞬时抖动/连接重置，也可能是响应被浏览器拦截（真实状态码被掩盖）。
        // 先自动重试一次排除抖动；仍失败才做可达性探测，且只陈述事实、不替用户下「Key 无效」的结论
        wait(RETRY_DELAY_MS).then(function () { return fetchOnce(target, cfg, timeoutMs); }).then(resolve, function (err2) {
          if (isNormalized(err2)) { reject(err2); return; }
          var nerr2 = normalizeError(err2, undefined, timeoutMs);
          if (nerr2.code !== 'network') { reject(nerr2); return; }
          probeCached(base).then(function (reachable) {
            reject(reachable
              ? { status: null, code: 'network', message: REJECTED_MESSAGE }
              : {
                status: null, code: 'network',
                message: '网络失败：网关地址不可达（域名无法解析或连接被拒绝），请检查网关地址'
              });
          });
        });
      });
    });
  }

  // ---- 业务接口 ----
  function summary(cfg, window_, opts) {
    var q = { window: window_ || 'today' };
    if (opts && opts.fresh) q.fresh = 1;
    return get(cfg, '/v1/usage/summary', q);
  }
  function daily(cfg, days, opts) {
    var q = { days: days };
    if (opts && opts.fresh) q.fresh = 1;
    return get(cfg, '/v1/usage/daily', q);
  }
  // daily-credit: 与 daily 同日期范围的逐日 Credit (服务端按 model+provider 当日价目计量);
  // 旧后端无此端点 (404) 时面板静默回退本月 by-model, 不视为加载失败
  function dailyCredit(cfg, days, opts) {
    var q = { days: days };
    if (opts && opts.fresh) q.fresh = 1;
    return get(cfg, '/v1/usage/daily-credit', q);
  }
  function hourly(cfg, opts) {
    var q = (opts && opts.fresh) ? { fresh: 1 } : null;
    return get(cfg, '/v1/usage/hourly', q);
  }
  // hourly-credit: 与 hourly 同 ts 序列的逐时 Credit; 旧后端 404 时面板不显示 Credit 线
  function hourlyCredit(cfg, opts) {
    var q = (opts && opts.fresh) ? { fresh: 1 } : null;
    return get(cfg, '/v1/usage/hourly-credit', q);
  }
  function byModel(cfg, window_, opts) {
    var q = { window: window_ };
    if (opts && opts.fresh) q.fresh = 1;
    return get(cfg, '/v1/usage/by-model', q);
  }
  // by-model 行契约: provider=该模型窗口内的实际供应商, 仅当整行流量可归到唯一有 label 厂商
  // (且无缺 label 流量) 时下发; 多厂商混合 / 含缺 label 流量 / 旧后端时为 null, 面板不猜厂商,
  // credit=服务端按日生效折后价计量的窗口总量 (null=目录外/价目或折扣缺失);
  // 只有合计, 没有输入/缓存/输出三类分项;
  // daily[{date,...,credit}] 逐日明细: credit=该日 Credit 合计 (null=该日无生效价目/折扣;
  // 字段缺省=旧后端), 面板趋势图 Daily Credit 折线与旧面板按日系数自算共用
  function byProvider(cfg, window_, opts) {
    var q = { window: window_ };
    if (opts && opts.fresh) q.fresh = 1;
    return get(cfg, '/v1/usage/by-provider', q);
  }
  function performance(cfg, hours, groupBy) {
    return get(cfg, '/v1/usage/performance', { hours: hours, group_by: groupBy || 'model' });
  }
  /** 模型目录：网关在 key-auth 后注入身份，函数回显 consumer，可用作连通性探测 */
  function models(cfg) { return get(cfg, '/v1/models'); }

  /**
   * credit_history 条目的 from 归一化为 'YYYY-MM-DD'（与 /v1/usage/by-model 的 daily[].date 同形，可直接比大小）：
   * 接受日期字符串（'2026-08-01'）、带时区的日期时间字符串（'2026-08-01T00:00:00+08:00'）、秒/毫秒时间戳；
   * 后两种按 UTC+8 取日，与后端的日切口径一致。无法识别返回 null —— 该条被丢弃后面板会退回
   * "总量 × 当前系数"的平铺算法，所以宁可多认几种写法，也不要悄悄丢历史。
   */
  function utc8DateStr(ms) {
    var d = new Date(ms + 8 * 3600 * 1000);  // 平移到 UTC+8 后用 UTC 取日
    function p(x) { return (x < 10 ? '0' : '') + x; }
    return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate());
  }

  function normalizeFrom(v) {
    if (typeof v === 'string') {
      if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
      var t = Date.parse(v);
      return isNaN(t) ? null : utc8DateStr(t);
    }
    if (typeof v === 'number' && isFinite(v)) return utc8DateStr(v > 1e12 ? v : v * 1000);
    return null;
  }

  /** credit 系数归一化：数字或数字字符串 → number；缺失/非法 → null（展示 --，用量不计入合计） */
  function normalizeCredit(v) {
    if ((typeof v !== 'number' && typeof v !== 'string') || v === '') return null;
    var n = Number(v);
    return isFinite(n) ? n : null;
  }

  // /v1/models 每条记录中面板已单独映射的字段；其余字段作为「其他字段」原样透出到详情弹窗
  // max_tokens 是 max_output_tokens 的同值别名（为 DSH 兼容由 models 函数额外输出），不重复展示
  var MODEL_KNOWN_KEYS = {
    id: 1, name: 1, object: 1, created: 1, owned_by: 1,
    credit: 1, credit_history: 1, creditHistory: 1,
    context_window: 1, max_output_tokens: 1, max_tokens: 1,
    input_modalities: 1, output_modalities: 1, effort: 1, supported_protocols: 1
  };

  /** 取字符串数组（非数组或过滤后为空返回 null） */
  function strArray(v) {
    if (!Array.isArray(v)) return null;
    var out = v.filter(function (x) { return typeof x === 'string' && x; });
    return out.length ? out : null;
  }

  /** 取 effort：仅保留 supported_levels（字符串数组）与 default_level（字符串） */
  function pickEffort(v) {
    if (!v || typeof v !== 'object') return null;
    var levels = strArray(v.supported_levels);
    if (!levels) return null;
    return {
      supportedLevels: levels,
      defaultLevel: (typeof v.default_level === 'string' && v.default_level) ? v.default_level : ''
    };
  }

  /**
   * 透出接口返回的额外字段：自定义网关常加 context_length / description / pricing 等，
   * 属于「有就用」的信息，直接丢弃太可惜。
   * 标量原样保留；对象/数组保留原始结构，交给渲染层整段按 JSON 输出（序列化后超过 400 字符的不保留，
   * 避免详情浮层被塞爆）。旧缓存里对象/数组是 JSON 文本，渲染层会尝试解析回结构
   */
  function pickModelExtras(raw) {
    var extras = null;
    Object.keys(raw).forEach(function (k) {
      if (MODEL_KNOWN_KEYS[k]) return;
      var v = raw[k];
      if (v === null || v === undefined || v === '') return;
      var t = typeof v;
      if (t === 'string' || t === 'number' || t === 'boolean') {
        (extras = extras || {})[k] = v;
      } else if (t === 'object') {
        try {
          var json = JSON.stringify(v);
          if (json && json.length <= 400) (extras = extras || {})[k] = v;
        } catch (e) { /* 循环引用等无法序列化的值直接跳过 */ }
      }
    });
    return extras;
  }

  /**
   * 连接测试：调稳定的 /v1/models
   * 成功返回 { ok:true, consumer, models:[{id, name, object, created, ownedBy, credit, creditHistory, extras}...], modelIds:[id...] }
   * 403 时返回 { ok:true, restricted:true, models:[], modelIds:[] }——Key 有效仅被限制（如超量封禁），
   * 视为登录成功以放行用量查询；模型目录此时拿不到，由调用方回退本地缓存
   * 新后端 Credit 由 by-model 行级下发，models 的 credit/creditHistory 仅作旧后端回退计量用，
   * 仍容错解析（函数旧版无 credit_history 时为空数组，面板回退"总量×当前系数"的平铺算法）
   */
  function testConnection(cfg) {
    return models(cfg).then(
      function (data) {
        var list = (data && data.data) || [];
        var models = list.map(function (m) {
          var hist = [];
          if (Array.isArray(m.credit_history)) {
            m.credit_history.forEach(function (e) {
              var from = normalizeFrom(e && e.from), credit = normalizeCredit(e && e.credit);
              if (from && credit !== null) hist.push({ from: from, credit: credit });
            });
            hist.sort(function (a, b) { return a.from < b.from ? -1 : (a.from > b.from ? 1 : 0); });
          }
          return {
            id: m.id,
            // 展示名：/v1/models 的 name（OpenAI 规范扩展字段）；缺失时留空，由渲染层回退 id
            name: (typeof m.name === 'string') ? m.name.trim() : '',
            // 以下为详情弹窗展示用（OpenAI 兼容字段，缺了就显示「未提供」）
            // created 不映射：网关返回的是全模型统一的占位时间戳，展示即误导
            object: (typeof m.object === 'string') ? m.object : '',
            ownedBy: (typeof m.owned_by === 'string') ? m.owned_by : '',
            credit: normalizeCredit(m.credit),
            creditHistory: hist,
            // 模型高级设置（DeepSeek /models 口径）：接口未下发即为 null，详情弹窗按需省略该行
            contextWindow: (typeof m.context_window === 'number') ? m.context_window : null,
            maxOutputTokens: (typeof m.max_output_tokens === 'number') ? m.max_output_tokens : null,
            inputModalities: strArray(m.input_modalities),
            outputModalities: strArray(m.output_modalities),
            effort: pickEffort(m.effort),
            supportedProtocols: strArray(m.supported_protocols),
            extras: pickModelExtras(m)
          };
        });
        return {
          ok: true,
          consumer: (data && data.consumer) || '',
          models: models,
          modelIds: models.map(function (m) { return m.id; })
        };
      },
      function (err) {
        if (err && err.code === 'restricted') {
          return { ok: true, restricted: true, consumer: '', models: [], modelIds: [], error: err };
        }
        return { ok: false, error: err };
      }
    );
  }

  window.BRU = window.BRU || {};
  window.BRU.api = {
    get: get,
    summary: summary,
    daily: daily,
    dailyCredit: dailyCredit,
    hourly: hourly,
    hourlyCredit: hourlyCredit,
    byModel: byModel,
    byProvider: byProvider,
    performance: performance,
    models: models,
    testConnection: testConnection,
    TIMEOUT_MS: TIMEOUT_MS
  };
})();
