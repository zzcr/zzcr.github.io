/* 每日 Credit 历史。窗口分项按同模型、同 Token 类型分摊，保留独立的当天网关读数。 */
(function () {
  'use strict';

  var DAY = 86400000;
  function dateAt(time) { return new Date(time + 8 * 3600000).toISOString().slice(0, 10); }
  function range(start, end) {
    var days = [];
    for (var t = Date.parse(start + 'T00:00:00Z'); t <= Date.parse(end + 'T00:00:00Z'); t += DAY) {
      days.push(new Date(t).toISOString().slice(0, 10));
    }
    return days;
  }
  function amount(v) { return typeof v === 'number' && Number.isFinite(v) && v >= 0; }
  function inputs(d) {
    if (!d || ![d.req_tokens, d.cached_tokens, d.rsp_tokens].every(amount)) return null;
    return [Math.max(d.req_tokens - d.cached_tokens, 0), d.cached_tokens, d.rsp_tokens];
  }

  // 若后端已经返回逐日 Credit，直接读取。现版仅有窗口分项，在窗口内调价时分摊有误差。
  function modelDays(row, dates, single) {
    var out = {};
    if (single) {
      out[dates[0]] = { used: amount(row.credit) ? row.credit : row.total_tokens === 0 ? 0 : null };
      return out;
    }
    var daily = new Map((row.daily || []).map(function (d) { return [d.date, d]; }));
    var totals = [0, 0, 0], active = 0;
    var complete = dates.every(function (d) { return inputs(daily.get(d)) !== null; });
    if (complete) dates.forEach(function (d) {
      var counts = inputs(daily.get(d));
      if (counts.some(function (n) { return n > 0; })) active++;
      counts.forEach(function (n, i) { totals[i] += n; });
    });
    var bd = row.credit_breakdown;
    var charges = bd && [bd.input, bd.cached, bd.output];
    var canAllocate = complete && charges && charges.every(amount) && charges.every(function (v, i) {
      return totals[i] > 0 || v === 0;
    });
    dates.forEach(function (date) {
      var d = daily.get(date), counts = inputs(d);
      var v = null, allocated = false;
      if (d && amount(d.credit)) v = d.credit;
      else if (counts && counts.every(function (n) { return n === 0; })) v = 0;
      else if (d && !Object.prototype.hasOwnProperty.call(d, 'credit')) {
        if (complete && active === 1 && amount(row.credit)) v = row.credit;
        else if (canAllocate) {
          v = counts.reduce(function (sum, n, i) { return sum + (totals[i] ? n / totals[i] * charges[i] : 0); }, 0);
          allocated = true;
        }
      }
      out[date] = { used: v, allocated: allocated };
    });
    return out;
  }

  function record(ledger, rows, dates, at, single) {
    if (!Array.isArray(rows) || !dates.length || (single && dates.length !== 1)) return;
    var byModel = rows.map(function (r) { return modelDays(r, dates, single); });
    dates.forEach(function (date) {
      var used = 0, known = 0, missing = 0, allocated = false;
      byModel.forEach(function (model) {
        var entry = model[date];
        if (!amount(entry.used)) { missing++; return; }
        known++;
        used += entry.used;
        allocated = allocated || entry.allocated;
      });
      var bucket = ledger[date] || (ledger[date] = {});
      var key = single ? 'sample' : 'daily';
      var value = { used: known || !missing ? used : null, missing: missing, allocated: allocated,
        closed: date < dateAt(at), at: at };
      var old = bucket[key];
      if (old && (old.at > at || (old.closed && (old.missing < missing ||
          (old.missing === missing && !old.allocated && allocated))))) return;
      bucket[key] = value;
    });
  }

  // daily-credit 在服务端按日期和实际供应商计量，也覆盖当前趋势窗口里的上个月。
  function recordReported(ledger, rows, at) {
    if (!Array.isArray(rows)) return;
    var today = dateAt(at);
    rows.forEach(function (row) {
      if (!row || !/^\d{4}-\d{2}-\d{2}$/.test(row.date) || row.date > today ||
          (row.credit !== null && !amount(row.credit))) return;
      var bucket = ledger[row.date] || (ledger[row.date] = {});
      if (bucket.report && bucket.report.at > at) return;
      bucket.report = { used: row.credit, closed: row.date < today, at: at };
    });
  }

  // file:// 下的本地缓存以网关和凭据的 SHA-256 隔离。浏览器禁用存储时仍可展示本次结果。
  async function storeKey(cfg) {
    try {
      var base = cfg.gatewayBaseUrl.replace(/\/+$/, '');
      var bytes = new TextEncoder().encode(base + '\n' + cfg.apiKey);
      var digest = await crypto.subtle.digest('SHA-256', bytes);
      var hash = Array.from(new Uint8Array(digest), function (b) { return b.toString(16).padStart(2, '0'); }).join('');
      return 'blueregion-usage.credit-history.v1.' + hash;
    } catch (_) { return null; }
  }
  function read(key) {
    try {
      var data = key && JSON.parse(localStorage.getItem(key));
      return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
    } catch (_) { return {}; }
  }
  function save(key, ledger) {
    if (!key) return;
    try { localStorage.setItem(key, JSON.stringify(ledger)); } catch (_) { /* 内存记录仍可用 */ }
  }
  function display(bucket) {
    if (!bucket) return null;
    var daily = bucket.daily, sample = bucket.sample, report = bucket.report;
    if (report && (report.closed || (!sample || report.at >= sample.at) && (!daily || report.at >= daily.at))) {
      return Object.assign({}, report, { missing: daily && daily.at === report.at ? daily.missing : 0 });
    }
    if (daily && daily.closed && amount(daily.used)) return daily;
    if (sample && amount(sample.used) && (!daily || daily.allocated || daily.at <= sample.at || daily.used === null)) return sample;
    return daily || sample;
  }

  window.BRU.creditHistory = { dateAt: dateAt, range: range, record: record, recordReported: recordReported, storeKey: storeKey,
    read: read, save: save, display: display, DAY: DAY };
})();
