/**
 * ECharts 封装：初始化、深浅主题自适应、resize、销毁重建
 * 不再使用 ECharts 内置 'dark' 主题（其默认深蓝背景与卡片冲突），
 * 改为 transparent 画布 + 与 style.css 同步的主题 Token
 */
(function () {
  'use strict';

  var instances = {}; // name -> echarts instance
  var observers = {}; // name -> ResizeObserver（容器尺寸变化时自动 resize，如切周期 grid 重排）

  function isDark() {
    return document.documentElement.getAttribute('data-theme') === 'dark';
  }

  /** 读 style.css 的主题变量；读不到（如无 DOM 的测试沙箱）时退回内置兜底色 */
  function cssVar(name, fallback) {
    try {
      var v = window.getComputedStyle(document.documentElement).getPropertyValue(name);
      return (v && v.trim()) || fallback;
    } catch (e) {
      return fallback;
    }
  }

  /**
   * 图表配色直接取 style.css 的主题变量，避免与面板主题两套硬编码漂移
   * （尤其环形图的 borderColor 必须与卡片底色一致）
   */
  function themeTokens() {
    var dark = isDark();
    return {
      dark: dark,
      text: cssVar('--text-secondary', dark ? '#cbd5e1' : '#334155'),
      textMuted: cssVar('--text-muted', dark ? '#94a3b8' : '#475569'),
      titleText: cssVar('--text', dark ? '#f1f5f9' : '#0f172a'),
      splitLine: cssVar('--border-subtle', dark ? '#1f2937' : '#edf2f7'),
      axisLine: cssVar('--border', dark ? '#334155' : '#cbd5e1'),
      tooltipBg: cssVar('--card-bg', dark ? '#111827' : '#ffffff'),
      tooltipBorder: cssVar('--border', dark ? '#334155' : '#e2e8f0'),
      tooltipText: cssVar('--text', dark ? '#f1f5f9' : '#0f172a'),
      tooltipDivider: cssVar('--border', dark ? '#334155' : '#e2e8f0'),
      // 半透明叠色没有对应变量，按主题给固定值
      axisShadow: dark ? 'rgba(148, 163, 184, .06)' : 'rgba(15, 23, 42, .04)',
      cardBg: cssVar('--card-bg', dark ? '#111827' : '#ffffff')
    };
  }

  /**
   * 获取图表实例：已存在则复用（仅 setOption 数据过渡，无重复入场动画），
   * 不存在才 init 创建。主题切换时由 disposeAll 清空后重建。
   */
  function init(name, el) {
    if (!el) return null;
    if (instances[name] && !instances[name].isDisposed()) return instances[name];
    var chart = window.echarts.init(el, null, { renderer: 'canvas' });
    instances[name] = chart;
    // 容器尺寸变化（切周期 grid 通铺/窗口缩放/卡片显隐）时自动 resize 画布
    if (window.ResizeObserver && !observers[name]) {
      observers[name] = new ResizeObserver(function () {
        // 隐藏卡片（display:none，如非今日周期的分时卡）尺寸归 0，跳过避免 0×0 resize
        if (el.clientWidth > 0 && instances[name] && !instances[name].isDisposed()) instances[name].resize();
      });
      observers[name].observe(el);
    }
    return chart;
  }

  /** 更新数据：首次渲染播入场动画；复用实例的更新（缓存预载 → 网络覆盖）关动画瞬时完成 */
  function setOption(name, el, option) {
    var chart = init(name, el);
    if (!chart) return;
    if (!chart.__rendered) {
      chart.__rendered = true;
      chart.setOption(option);
    } else {
      // replaceMerge: 数据降级时（如旧后端无 daily/hourly-credit）新 option 少一条 Credit
      // series/副轴/图例项，默认 merge 会把旧组件留在图上，必须按组件类型整体替换
      chart.setOption(Object.assign({ animation: false }, option), {
        lazyUpdate: true,
        replaceMerge: ['series', 'yAxis', 'legend']
      });
    }
  }

  function dispose(name) {
    if (instances[name]) {
      instances[name].dispose();
      delete instances[name];
    }
    if (observers[name]) {
      observers[name].disconnect();
      delete observers[name];
    }
  }

  /** 销毁全部图表（主题切换时调用） */
  function disposeAll() {
    Object.keys(instances).forEach(dispose);
  }

  function resizeAll() {
    Object.keys(instances).forEach(function (k) {
      var inst = instances[k];
      if (!inst || inst.isDisposed()) return;
      var dom = inst.getDom();
      if (dom && dom.clientWidth === 0) return; // 隐藏卡片跳过
      inst.resize();
    });
  }

  // 窗口尺寸变化时统一 resize（防抖）
  var resizeTimer = null;
  window.addEventListener('resize', function () {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(resizeAll, 150);
  });

  // ---- 现代高对比度配色（深浅主题下均清晰和谐）----
  var COLOR_UNCACHED = '#3b82f6';  // 输入·缓存未命中
  var COLOR_CACHED = '#8b5cf6';    // 输入·缓存命中
  var COLOR_RSP = '#14b8a6';       // 输出 tokens
  var COLOR_LINE = '#f59e0b';      // 请求数折线
  var COLOR_CREDIT = '#ec4899';    // 每日 Credit 折线（品红，与请求数金色区分）
  var PALETTE = ['#3b82f6', '#14b8a6', '#8b5cf6', '#f59e0b', '#ec4899', '#06b6d4', '#6366f1', '#10b981'];

  /** Credit 副轴刻度：小值保留两位小数并去掉尾零，大值收成 k，避免坐标轴标签过宽 */
  function creditAxisLabel(v) {
    if (v === null || v === undefined || !isFinite(Number(v))) return '';
    v = Number(v);
    if (Math.abs(v) >= 1000) return (v / 1000).toFixed(1) + 'k';
    return String(Number(v.toFixed(2)));
  }

  /** 刻度文字粗略像素宽（12px 字号：ASCII 约 6.5px，中文 11px），用于右轴间距自适应 */
  function approxWidth(s) {
    var w = 0;
    s = String(s);
    for (var i = 0; i < s.length; i++) w += s.charCodeAt(i) > 0xFF ? 11 : 6.5;
    return w;
  }

  function baseTooltip(trigger, t) {
    var tip = {
      trigger: trigger || 'axis',
      backgroundColor: t.tooltipBg,
      borderColor: t.tooltipBorder,
      borderWidth: 1,
      padding: [10, 12],
      borderRadius: 10,
      extraCssText: 'box-shadow: 0 10px 28px rgba(15, 23, 42, .18);',
      textStyle: { color: t.tooltipText, fontSize: 12 }
    };
    if (tip.trigger === 'axis') {
      tip.axisPointer = {
        type: 'shadow',
        shadowStyle: { color: t.axisShadow }
      };
    }
    return tip;
  }

  /**
   * token 三类堆叠柱 + 请求数折线（+ 可选 Credit 折线）通用 option
   * items: [{ label, tipTitle, uncached, cached, rsp, cnt, complete }]
   * opts.credit: 与 items 等长的每日 Credit 数组（仅趋势图传入，分时图不传；无值用 null 断线）
   * 未完结桶（complete=false）柱子降透明度
   */
  function stackOption(items, fmt, opts) {
    opts = opts || {};
    var t = themeTokens();
    var creditSrc = opts.credit || [];
    var labels = [], uncached = [], cached = [], rsp = [], cnt = [], credit = [];
    var hasCredit = false;
    var maxCnt = 0;
    items.forEach(function (it, idx) {
      labels.push(it.label);
      // 圆角只给每个桶最顶上的那一段：输出为 0 时顶部是缓存命中段，避免圆角凭空消失
      var topSeg = it.rsp > 0 ? 2 : (it.cached > 0 ? 1 : (it.uncached > 0 ? 0 : -1));
      var styleOf = function (seg) {
        var s = { borderRadius: seg === topSeg ? [3, 3, 0, 0] : [0, 0, 0, 0] };
        if (it.complete === false) s.opacity = 0.45;
        return s;
      };
      uncached.push({ value: it.uncached, itemStyle: styleOf(0) });
      cached.push({ value: it.cached, itemStyle: styleOf(1) });
      rsp.push({ value: it.rsp, itemStyle: styleOf(2) });
      cnt.push(it.cnt);
      if (it.cnt > maxCnt) maxCnt = it.cnt;
      var cv = creditSrc[idx];
      if (typeof cv === 'number' && isFinite(cv)) {
        hasCredit = true;
        credit.push(cv);
      } else {
        credit.push(null);
      }
    });
    var legendData = ['输入（缓存未命中）', '输入（缓存命中）', '输出 Tokens', '请求数'];
    var colors = [COLOR_UNCACHED, COLOR_CACHED, COLOR_RSP, COLOR_LINE];
    // 第三轴（Credit）间距按请求数刻度宽度自适应：4 位数保持 42px，出现 5 位数再往外让
    var rightOffset = Math.max(42, Math.ceil(approxWidth(fmt.abbrev(maxCnt)) + 12));
    var showSym = items.length <= 12;
    var yAxis = [
      {
        type: 'value',
        splitLine: { lineStyle: { color: t.splitLine, type: 'dashed' } },
        axisLabel: { color: t.textMuted, fontSize: 11, formatter: function (v) { return fmt.abbrev(v); } }
      },
      // 请求数刻度染成折线金色，与 Credit 轴（品红刻度）对称，避免两个右轴无从区分
      {
        type: 'value',
        splitLine: { show: false },
        axisLabel: { color: COLOR_LINE, fontSize: 11, formatter: function (v) { return fmt.abbrev(v); } }
      }
    ];
    var series = [
      { name: '输入（缓存未命中）', type: 'bar', stack: 'tokens', data: uncached, barMaxWidth: 26 },
      { name: '输入（缓存命中）', type: 'bar', stack: 'tokens', data: cached, barMaxWidth: 26 },
      {
        name: '输出 Tokens',
        type: 'bar',
        stack: 'tokens',
        data: rsp,
        barMaxWidth: 26
      },
      {
        name: '请求数',
        type: 'line',
        yAxisIndex: 1,
        data: cnt,
        smooth: true,
        showSymbol: showSym,
        symbolSize: 5,
        lineStyle: { width: 2 }
      }
    ];
    if (hasCredit) {
      legendData.push('Credit');
      colors.push(COLOR_CREDIT);
      yAxis.push({
        type: 'value',
        position: 'right',
        offset: rightOffset,
        splitLine: { show: false },
        axisLabel: { color: COLOR_CREDIT, fontSize: 11, formatter: creditAxisLabel }
      });
      series.push({
        name: 'Credit',
        // 每日趋势用柱（与 Tokens 柱并排），分时仍用折线
        type: opts.creditBar ? 'bar' : 'line',
        yAxisIndex: 2,
        data: credit,
        barMaxWidth: 18,
        smooth: true,
        showSymbol: showSym,
        symbolSize: 5,
        lineStyle: { width: 2.5 },
        itemStyle: { color: COLOR_CREDIT },
        // 非本月日期 / 当日无生效价目时保持断点，不能画成 0
        connectNulls: false
      });
      // 每日限额参考线：本地配置值（非后端数据），与 Credit 同轴
      if (opts.limit !== null && opts.limit !== undefined) {
        legendData.push('当前日限额');
        colors.push(COLOR_LINE);
        series.push({
          name: '当前日限额',
          type: 'line',
          yAxisIndex: 2,
          symbol: 'none',
          lineStyle: { type: 'dashed', width: 1.5, color: COLOR_LINE },
          data: labels.map(function () { return opts.limit; })
        });
      }
    }
    // 图例用短名让 5 项在半宽卡片一屏放下，避免 Credit 被翻到第 2 页；tooltip 仍显示全称
    var SHORT_LEGEND = {
      '输入（缓存未命中）': '输入未命中',
      '输入（缓存命中）': '输入命中',
      '输出 Tokens': '输出'
    };
    var legend = {
      data: legendData,
      top: 0,
      itemWidth: 12,
      itemHeight: 8,
      itemGap: 14,
      textStyle: { fontSize: 12, color: t.text },
      // 滚动图例的翻页文字/箭头默认 #666，暗色卡片上偏暗，统一跟随主题
      pageTextStyle: { color: t.textMuted },
      pageIconColor: t.textMuted,
      pageIconInactiveColor: t.axisLine,
      formatter: function (name) { return SHORT_LEGEND[name] || name; }
    };
    // 极窄屏仍放不下时保留滚动图例兜底，不挤压绘图区
    if (hasCredit) legend.type = 'scroll';
    return {
      backgroundColor: 'transparent',
      color: colors,
      tooltip: Object.assign(baseTooltip('axis', t), {
        formatter: function (params) {
          if (!params || !params.length) return '';
          var idx = params[0].dataIndex;
          var it = items[idx];
          var html = '<div style="font-weight:600;margin-bottom:4px">'
            + it.tipTitle + (it.complete === false ? '（进行中）' : '') + '</div>';
          params.forEach(function (p) {
            var isCredit = p.seriesName === 'Credit' || p.seriesName === '当前日限额';
            var text = isCredit
              ? (p.value === null || p.value === undefined ? '--' : fmt.credit(p.value))
              : fmt.fullNumber(p.value);
            html += p.marker + p.seriesName + '：<strong>' + text + '</strong><br/>';
          });
          var totalIn = it.uncached + it.cached;
          html += '<div style="border-top:1px solid ' + t.tooltipDivider + ';margin:5px 0 3px;padding-top:4px;color:' + t.textMuted + '">'
            + '输入合计：' + fmt.fullNumber(totalIn)
            + '（缓存命中 ' + fmt.hitRate(totalIn > 0 ? it.cached / totalIn : null) + '）</div>';
          return html;
        }
      }),
      legend: legend,
      // 右侧留白随第三轴偏移自适应，容纳请求数与 Credit 两列刻度
      grid: {
        left: 6,
        right: hasCredit ? Math.ceil(rightOffset) + 26 : 12,
        top: 40,
        bottom: 12,
        containLabel: true
      },
      // hideOverlap: 标签密集 (月视图 31 天/分时 24 小时) 时自动抽稀, 避免 axisLabel 互相重叠
      xAxis: {
        type: 'category',
        data: labels,
        axisLine: { lineStyle: { color: t.axisLine } },
        axisTick: { alignWithLabel: true, lineStyle: { color: t.axisLine } },
        axisLabel: { hideOverlap: true, color: t.textMuted, fontSize: 11 }
      },
      yAxis: yAxis,
      series: series
    };
  }

  /**
   * 每日用量趋势：输入拆分为 缓存未命中/缓存命中（OpenAI 规范 req 含命中），
   * 与输出三类堆叠 + 请求数折线；creditByDate（date -> Credit）非空时叠加每日 Credit 柱（opts.limit 给定时再画限额虚线）。
   * Credit 仅覆盖当前自然月（1 日至今），趋势窗口超出本月的日期留空断线。
   */
  function trendOption(rows, fmt, creditByDate, opts) {
    var items = rows.map(function (r) {
      var cached = r.cached_tokens || 0;
      return {
        label: fmt.shortDate(r.date),
        tipTitle: r.date,
        uncached: Math.max((r.req_tokens || 0) - cached, 0),
        cached: cached,
        rsp: r.rsp_tokens || 0,
        cnt: r.request_count || 0,
        complete: r.complete
      };
    });
    var credit = rows.map(function (r) {
      return creditByDate ? creditByDate[r.date] : null;
    });
    return stackOption(items, fmt, { credit: credit, creditBar: true, limit: opts ? opts.limit : null });
  }

  /** 今日分时：整点小时桶，当前未完结小时降透明度；creditByTs（ts -> Credit）非空时叠加逐时 Credit */
  function hourlyOption(rows, fmt, creditByTs) {
    var items = rows.map(function (r) {
      var cached = r.cached_tokens || 0;
      return {
        label: fmt.hourLabel(r.ts),
        tipTitle: fmt.hourLabel(r.ts) + ' - ' + fmt.hourLabel(r.ts + 3600),
        uncached: Math.max((r.req_tokens || 0) - cached, 0),
        cached: cached,
        rsp: r.rsp_tokens || 0,
        cnt: r.request_count || 0,
        complete: r.complete
      };
    });
    var credit = rows.map(function (r) {
      return creditByTs ? creditByTs[r.ts] : null;
    });
    return stackOption(items, fmt, { credit: credit });
  }

  /** 量测最宽模型名像素宽度，避免截断或挤压柱区 */
  function measureLabelWidth(names, fontSize, maxWidth) {
    var w = 0;
    try {
      var ctx = document.createElement('canvas').getContext('2d');
      ctx.font = fontSize + 'px sans-serif';
      names.forEach(function (n) { w = Math.max(w, ctx.measureText(String(n)).width); });
      w = Math.ceil(w) + 8;   // 留一点内边距，避免贴边截断
    } catch (e) {
      w = maxWidth;
    }
    return Math.max(56, Math.min(Math.round(w), maxWidth));
  }

  /** 每日 Credit 历史：按日柱状 + 当前日限额虚线；缺价/未完结降透明度 */
  function creditHistoryOption(dates, ledger, limit) {
    var history = window.BRU.creditHistory;
    var fmt = window.BRU.format;
    var t = themeTokens();
    var values = dates.map(function (date) {
      var v = history.display(ledger[date]);
      return { value: v ? v.used : null, itemStyle: {
        color: v && v.used > limit && limit !== null ? '#e58739' : COLOR_UNCACHED,
        opacity: !v || !v.closed || v.missing ? 0.55 : 0.95
      } };
    });
    var series = [{ name: '已用 Credit', type: 'bar', data: values, barMaxWidth: 32 }];
    if (limit !== null) series.push({ name: '当前日限额', type: 'line', lineStyle: { type: 'dashed' },
      symbol: 'none', color: COLOR_LINE, data: dates.map(function () { return limit; }) });
    return {
      backgroundColor: 'transparent',
      legend: { data: series.map(function (s) { return s.name; }), top: 0, textStyle: { color: t.text } },
      grid: { left: 8, right: 16, top: 38, bottom: 20, containLabel: true },
      xAxis: { type: 'category', data: dates.map(fmt.shortDate), axisLine: { lineStyle: { color: t.axisLine } },
        axisLabel: { hideOverlap: true, color: t.textMuted } },
      yAxis: { type: 'value', min: 0, axisLabel: { color: t.textMuted },
        splitLine: { lineStyle: { color: t.splitLine } } },
      tooltip: Object.assign(baseTooltip('axis', t), {
        formatter: function (params) {
          var date = dates[params[0].dataIndex], bucket = ledger[date], v = history.display(bucket);
          var info = [date];
          if (v && v.used !== null) {
            info.push((v.missing ? '已计价部分 ' : '已用 ') + fmt.credit(v.used) + ' Credit');
            info.push(v.allocated ? '按各模型、各类 Token 的窗口平均折后价分摊' : '网关计量估算');
            if (v.missing) info.push(v.missing + ' 个模型缺少计量');
            if (!v.closed) info.push('截至 ' + fmt.dateTime(new Date(v.at)) + '，当日未完结');
            if (bucket.sample && v !== bucket.sample && bucket.sample.used !== null) {
              info.push('当日采样 ' + fmt.credit(bucket.sample.used) + ' Credit（' +
                fmt.dateTime(new Date(bucket.sample.at)) + '）');
            }
          } else info.push('暂无可计量的记录');
          if (limit !== null) info.push('当前日限额 ' + fmt.credit(limit) + ' Credit');
          return info.join('<br/>');
        }
      }),
      series: series
    };
  }

  /** 模型分布：横向渐变条形图，Top 10，其余合并"其他" */
  function modelBarOption(list, fmt, chartWidth) {
    var t = themeTokens();
    var sorted = list.slice().sort(function (a, b) { return b.total_tokens - a.total_tokens; });
    var top = sorted.slice(0, 10);
    var rest = sorted.slice(10);
    if (rest.length) {
      top.push({
        model: '其他（' + rest.length + ' 个模型）',
        total_tokens: rest.reduce(function (s, r) { return s + r.total_tokens; }, 0),
        req_tokens: rest.reduce(function (s, r) { return s + (r.req_tokens || 0); }, 0),
        rsp_tokens: rest.reduce(function (s, r) { return s + (r.rsp_tokens || 0); }, 0),
        cached_tokens: rest.reduce(function (s, r) { return s + (r.cached_tokens || 0); }, 0),
        request_count: rest.reduce(function (s, r) { return s + r.request_count; }, 0)
      });
    }
    var names = top.map(function (r) { return r.model; }).reverse();
    var values = top.map(function (r) { return r.total_tokens; }).reverse();
    // 标签字号与标签区宽度：宽度按最长名称自适应，上限为图宽的 42%（图宽未知时按 190px 兜底）
    var LABEL_FONT = 11;
    var maxLabelW = chartWidth > 0 ? Math.max(80, Math.min(200, Math.round(chartWidth * 0.42))) : 190;
    var labelW = measureLabelWidth(names, LABEL_FONT, maxLabelW);
    var barColor = (window.echarts && window.echarts.graphic && window.echarts.graphic.LinearGradient)
      ? new window.echarts.graphic.LinearGradient(0, 0, 1, 0, [
        { offset: 0, color: '#3b82f6' },
        { offset: 1, color: '#06b6d4' }
      ])
      : COLOR_UNCACHED;

    return {
      backgroundColor: 'transparent',
      color: [COLOR_UNCACHED],
      tooltip: Object.assign(baseTooltip('item', t), {
        formatter: function (p) {
          var d = top[top.length - 1 - p.dataIndex];
          var cached = d.cached_tokens || 0;
          return '<div style="font-weight:600;margin-bottom:4px">' + p.name + '</div>'
            + '输入（缓存未命中）：<strong>' + fmt.fullNumber(Math.max((d.req_tokens || 0) - cached, 0)) + '</strong><br/>'
            + '输入（缓存命中）：<strong>' + fmt.fullNumber(cached) + '</strong><br/>'
            + '输出：<strong>' + fmt.fullNumber(d.rsp_tokens || 0) + '</strong><br/>'
            + '请求数：<strong>' + fmt.fullNumber(d.request_count || 0) + '</strong>';
        }
      }),
      grid: { left: 6, right: 56, top: 8, bottom: 8, containLabel: true },
      xAxis: {
        type: 'value',
        splitNumber: 4,
        splitLine: { lineStyle: { color: t.splitLine, type: 'dashed' } },
        axisLabel: { hideOverlap: true, color: t.textMuted, fontSize: 11, formatter: function (v) { return fmt.abbrev(v); } }
      },
      // 模型名比 id 长：标签区按实际最长名称自适应（上限为图宽 42%，避免挤压柱状区），
      // interval:0 保证每个模型都出标签；仍超长的由 tooltip 兜底显示全名
      yAxis: {
        type: 'category',
        data: names,
        axisLine: { lineStyle: { color: t.axisLine } },
        axisTick: { show: false },
        axisLabel: {
          color: t.text,
          width: labelW,
          overflow: 'truncate',
          fontSize: LABEL_FONT,
          interval: 0,
          margin: 8
        }
      },
      series: [{
        type: 'bar',
        data: values,
        barMaxWidth: 20,
        label: {
          show: true,
          position: 'right',
          color: t.textMuted,
          fontSize: 11,
          formatter: function (p) { return fmt.abbrev(p.value); }
        },
        itemStyle: {
          color: barColor,
          borderRadius: [0, 6, 6, 0]
        }
      }]
    };
  }

  /** 供应商分布：环形图，中心显示总请求数 */
  function providerDonutOption(list, fmt) {
    var t = themeTokens();
    var totalReq = list.reduce(function (s, r) { return s + (r.request_count || 0); }, 0);
    var data = list.map(function (r) {
      return { name: r.provider, value: r.total_tokens, requestCount: r.request_count, share: r.share };
    });
    return {
      backgroundColor: 'transparent',
      color: PALETTE,
      tooltip: Object.assign(baseTooltip('item', t), {
        formatter: function (p) {
          var d = p.data;
          return '<div style="font-weight:600;margin-bottom:4px">' + d.name + '</div>'
            + 'Tokens：<strong>' + fmt.fullNumber(d.value) + '</strong><br/>'
            + '请求数：<strong>' + fmt.fullNumber(d.requestCount) + '</strong><br/>'
            + '占比：<strong>' + fmt.hitRate(d.share) + '</strong>';
        }
      }),
      legend: {
        bottom: 0,
        type: 'scroll',
        icon: 'circle',
        itemWidth: 9,
        itemHeight: 9,
        itemGap: 14,
        textStyle: { color: t.text, fontSize: 12 },
        pageTextStyle: { color: t.textMuted },
        pageIconColor: t.textMuted,
        pageIconInactiveColor: t.axisLine
      },
      title: {
        text: fmt.fullNumber(totalReq),
        subtext: '总请求数',
        left: 'center',
        top: '37%',
        textStyle: { fontSize: 21, fontWeight: 700, color: t.titleText },
        subtextStyle: { fontSize: 12, color: t.textMuted }
      },
      series: [{
        type: 'pie',
        radius: ['56%', '76%'],
        center: ['50%', '45%'],
        avoidLabelOverlap: true,
        itemStyle: {
          borderRadius: 6,
          borderColor: t.cardBg,
          borderWidth: 2
        },
        label: { show: false },
        emphasis: {
          label: { show: true, formatter: '{b}\n{d}%', fontSize: 13, fontWeight: 600, color: t.titleText }
        },
        data: data
      }]
    };
  }

  window.BRU = window.BRU || {};
  window.BRU.charts = {
    init: init,
    setOption: setOption,
    dispose: dispose,
    disposeAll: disposeAll,
    resizeAll: resizeAll,
    creditHistoryOption: creditHistoryOption,
    trendOption: trendOption,
    hourlyOption: hourlyOption,
    modelBarOption: modelBarOption,
    providerDonutOption: providerDonutOption,
    isDark: isDark
  };
})();
