#!/usr/bin/env node
/**
 * 蓝区用量快照拉取脚本（供 GitHub Actions 定时运行，也支持本地执行）
 * 零外部依赖，需要 Node.js >= 18（内置 fetch）。
 *
 * 策略：采用「两轮拉取」适配蓝区后端的 stale-while-revalidate (SWR) 缓存机制：
 *   - 第 1 轮：逐接口单次请求（不死磕重试），顺带预热后端 VMP 异步查询；
 *   - 冷却 15 秒后第 2 轮：仅对第 1 轮失败的接口再补拉一次（大概率命中后端缓存）；
 *   - 若仍有缺项，再等待 15 秒进行第 3 轮收尾补拉；
 *   - 保留旧快照中已有的数据作为兜底，仅用本次成功结果覆盖对应端点。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

const rawBaseUrl = (process.env.BLUE_GATEWAY_BASE_URL || '').trim();
const apiKey = (process.env.BLUE_API_KEY || '').trim();
const outputPath = path.resolve(ROOT_DIR, process.env.OUTPUT_PATH || 'data/snapshot.json');
const showConsumerId = String(process.env.SHOW_CONSUMER_ID || '').toLowerCase() === 'true';
const missingOnly = String(process.env.MISSING_ONLY || '').toLowerCase() === 'true';
const trendDays = Math.min(31, Math.max(1, Number(process.env.TREND_DAYS || 14) || 14));

if (!rawBaseUrl || !apiKey) {
  console.error('缺少必需环境变量：BLUE_GATEWAY_BASE_URL 或 BLUE_API_KEY');
  process.exit(1);
}

const baseUrl = rawBaseUrl.replace(/\/+$/, '').replace(/\/v\d+(\.\d+)?$/, '');

const REQUEST_TIMEOUT_MS = 25000;
const STEP_DELAY_MS = 1000;
const ROUND_COOLDOWN_MS = 15000;
const MAX_ROUNDS = 3;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseOptionalNumber(val) {
  if (val === undefined || val === null || String(val).trim() === '') return null;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function maskConsumer(consumer) {
  if (!consumer || typeof consumer !== 'string') return '';
  if (showConsumerId) return consumer;
  if (consumer.length <= 8) return '****';
  return `${consumer.slice(0, 4)}****${consumer.slice(-4)}`;
}

function loadExistingSnapshot() {
  try {
    if (!fs.existsSync(outputPath)) return null;
    const raw = JSON.parse(fs.readFileSync(outputPath, 'utf8'));
    if (raw && raw.status === 'ready' && raw.endpoints) return raw;
  } catch {
    // 忽略损坏的旧快照
  }
  return null;
}

async function fetchOnce(endpointPath, params = null) {
  const url = new URL(`${baseUrl}${endpointPath}`);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) {
        url.searchParams.set(k, String(v));
      }
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const resp = await fetch(url.toString(), {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json'
      },
      signal: controller.signal
    });
    clearTimeout(timer);

    const text = await resp.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      // 非 JSON
    }

    if (resp.ok) {
      if (body === null || typeof body !== 'object') {
        return { ok: false, status: resp.status, retryable: false, error: '返回非 JSON 内容' };
      }
      return { ok: true, status: resp.status, data: body };
    }

    const errMsg = body?.error?.message || body?.error_message || `HTTP ${resp.status}`;
    const retryable = [429, 502, 503, 504].includes(resp.status);
    return { ok: false, status: resp.status, retryable, error: errMsg };
  } catch (err) {
    clearTimeout(timer);
    return {
      ok: false,
      status: null,
      retryable: true,
      error: err?.name === 'AbortError' ? '请求超时' : (err?.message || '网络请求失败')
    };
  }
}

async function main() {
  console.log(`开始拉取蓝区用量快照...${missingOnly ? '（仅补拉缺失项）' : ''}`);
  const prev = loadExistingSnapshot();
  const prevEp = prev?.endpoints || {};

  const endpoints = {
    models: prevEp.models || null,
    summary: { ...(prevEp.summary || {}) },
    byModel: { ...(prevEp.byModel || {}) },
    byProvider: { ...(prevEp.byProvider || {}) },
    daily: prevEp.daily || null,
    dailyCredit: prevEp.dailyCredit || null,
    hourly: prevEp.hourly || null,
    hourlyCredit: prevEp.hourlyCredit || null,
    performance: { ...(prevEp.performance || {}) }
  };

  // 定义全部拉取任务（按重要性排序）
  const tasks = [
    {
      label: '/v1/models',
      path: '/v1/models',
      hasExisting: () => !!endpoints.models,
      apply: (data) => {
        const cloned = structuredClone(data);
        if (cloned.consumer) cloned.consumer = maskConsumer(cloned.consumer);
        endpoints.models = cloned;
      }
    },
    ...['today', 'week', 'month'].flatMap((win) => [
      {
        label: `/v1/usage/summary?window=${win}`,
        path: '/v1/usage/summary',
        params: { window: win },
        hasExisting: () => !!endpoints.summary[win],
        apply: (data) => { endpoints.summary[win] = data; }
      },
      {
        label: `/v1/usage/by-model?window=${win}`,
        path: '/v1/usage/by-model',
        params: { window: win },
        hasExisting: () => !!endpoints.byModel[win],
        apply: (data) => { endpoints.byModel[win] = data; }
      }
    ]),
    {
      label: `/v1/usage/daily?days=${trendDays}`,
      path: '/v1/usage/daily',
      params: { days: trendDays },
      hasExisting: () => !!endpoints.daily,
      apply: (data) => { endpoints.daily = data; }
    },
    {
      label: `/v1/usage/daily-credit?days=${trendDays}`,
      path: '/v1/usage/daily-credit',
      params: { days: trendDays },
      optional: true,
      hasExisting: () => !!endpoints.dailyCredit,
      apply: (data) => { endpoints.dailyCredit = data; }
    },
    {
      label: '/v1/usage/hourly',
      path: '/v1/usage/hourly',
      hasExisting: () => !!endpoints.hourly,
      apply: (data) => { endpoints.hourly = data; }
    },
    {
      label: '/v1/usage/hourly-credit',
      path: '/v1/usage/hourly-credit',
      optional: true,
      hasExisting: () => !!endpoints.hourlyCredit,
      apply: (data) => { endpoints.hourlyCredit = data; }
    },
    ...['today', 'week', 'month'].map((win) => ({
      label: `/v1/usage/by-provider?window=${win}`,
      path: '/v1/usage/by-provider',
      params: { window: win },
      optional: true,
      hasExisting: () => !!endpoints.byProvider[win],
      apply: (data) => { endpoints.byProvider[win] = data; }
    })),
    {
      label: '/v1/usage/performance?hours=24',
      path: '/v1/usage/performance',
      params: { hours: 24, group_by: 'model' },
      optional: true,
      hasExisting: () => !!endpoints.performance['24'],
      apply: (data) => { endpoints.performance['24'] = data; }
    }
  ];

  let pending = missingOnly ? tasks.filter((t) => !t.hasExisting()) : tasks.slice();
  let freshSuccessCount = 0;

  for (let round = 1; round <= MAX_ROUNDS && pending.length > 0; round++) {
    if (round > 1) {
      console.log(`--- 等待 ${ROUND_COOLDOWN_MS / 1000}s 后进入第 ${round}/${MAX_ROUNDS} 轮补拉（剩余 ${pending.length} 项） ---`);
      await sleep(ROUND_COOLDOWN_MS);
    } else {
      console.log(`--- 第 1/${MAX_ROUNDS} 轮拉取（共 ${pending.length} 项） ---`);
    }

    const nextPending = [];
    for (const task of pending) {
      const res = await fetchOnce(task.path, task.params);
      if (res.ok) {
        task.apply(res.data);
        freshSuccessCount++;
        console.log(`✓ ${task.label}`);
      } else if (res.status === 404 && task.optional) {
        console.warn(`- ${task.label} 不支持 (404)，跳过`);
      } else {
        console.warn(`⚠ ${task.label} 失败: ${res.error}`);
        if (res.retryable) nextPending.push(task);
      }
      await sleep(STEP_DELAY_MS);
    }
    pending = nextPending;
  }

  const hasAnyCore = Object.keys(endpoints.summary).length > 0 || Object.keys(endpoints.byModel).length > 0;
  if (freshSuccessCount === 0 && !prev) {
    console.error('核心用量接口全部拉取失败，保留现有快照不覆盖。');
    process.exit(1);
  }
  if (!hasAnyCore) {
    console.error('无可用核心用量数据，保留现有快照。');
    process.exit(1);
  }

  const snapshot = {
    schemaVersion: 1,
    status: 'ready',
    fetchedAt: new Date().toISOString(),
    timezone: 'Asia/Shanghai',
    limits: {
      dailyCreditLimit: parseOptionalNumber(process.env.DAILY_CREDIT_LIMIT),
      weeklyCreditLimit: parseOptionalNumber(process.env.WEEKLY_CREDIT_LIMIT),
      monthlyCreditLimit: parseOptionalNumber(process.env.MONTHLY_CREDIT_LIMIT)
    },
    endpoints
  };

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const tmpPath = `${outputPath}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, outputPath);
  console.log(`快照已更新（本次成功 ${freshSuccessCount} 项，剩余未拉到 ${pending.length} 项）：${path.relative(ROOT_DIR, outputPath)} (${snapshot.fetchedAt})`);
}

main().catch((err) => {
  console.error('脚本执行异常：', err?.message || err);
  process.exit(1);
});
