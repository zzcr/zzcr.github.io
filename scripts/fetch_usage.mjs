#!/usr/bin/env node
/**
 * 蓝区用量快照拉取脚本（供 GitHub Actions 定时运行，也支持本地执行）
 * 零外部依赖，需要 Node.js >= 18（内置 fetch）。
 *
 * 必需环境变量：
 *   BLUE_GATEWAY_BASE_URL  蓝区网关地址（如 https://gateway.example.com，不带 /v1）
 *   BLUE_API_KEY           个人蓝区 API Key
 *
 * 可选环境变量：
 *   DAILY_CREDIT_LIMIT     每日 Credit 限额（数字）
 *   WEEKLY_CREDIT_LIMIT    每周 Credit 限额（数字）
 *   MONTHLY_CREDIT_LIMIT   每月 Credit 限额（数字）
 *   TREND_DAYS             趋势天数，默认 14（减轻 VMP 查询压力）
 *   SHOW_CONSUMER_ID       是否原样保留 consumer ID（默认 false，脱敏展示）
 *   OUTPUT_PATH            输出路径，默认 data/snapshot.json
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
const trendDays = Math.min(31, Math.max(1, Number(process.env.TREND_DAYS || 14) || 14));

if (!rawBaseUrl || !apiKey) {
  console.error('缺少必需环境变量：BLUE_GATEWAY_BASE_URL 或 BLUE_API_KEY');
  process.exit(1);
}

// 规范化网关地址：去掉末尾斜杠与误填的 /v1 后缀
const baseUrl = rawBaseUrl.replace(/\/+$/, '').replace(/\/v\d+(\.\d+)?$/, '');

const REQUEST_TIMEOUT_MS = 25000;
const STEP_DELAY_MS = 1200;
const MAX_RETRIES = 3;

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

async function fetchJson(endpointPath, params = null, { optional = false, retries = MAX_RETRIES } = {}) {
  const url = new URL(`${baseUrl}${endpointPath}`);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) {
        url.searchParams.set(k, String(v));
      }
    }
  }

  let lastError = null;
  for (let attempt = 1; attempt <= retries; attempt++) {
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
        // 非 JSON 响应
      }

      if (resp.ok) {
        if (body === null || typeof body !== 'object') {
          throw new Error(`接口 ${endpointPath} 返回非 JSON 内容`);
        }
        return { ok: true, status: resp.status, data: body };
      }

      // 404 对可选端点直接返回缺失，不重试
      if (resp.status === 404 && optional) {
        return { ok: false, status: 404, data: null };
      }

      // 429 / 502 / 503 / 504 采用更温和的退避重试，避免高峰期撞上限流
      if ([429, 502, 503, 504].includes(resp.status) && attempt < retries) {
        const retryAfter = Number(resp.headers.get('retry-after') || 0);
        const backoffMs = Math.max(attempt * 3000, retryAfter > 0 ? Math.min(12000, retryAfter * 1000) : 0);
        console.warn(`[retry ${attempt}/${retries}] ${endpointPath} HTTP ${resp.status}，${backoffMs}ms 后重试`);
        await sleep(backoffMs);
        continue;
      }

      const errMsg = body?.error?.message || body?.error_message || `HTTP ${resp.status}`;
      return { ok: false, status: resp.status, error: errMsg, data: null };
    } catch (err) {
      clearTimeout(timer);
      lastError = err;
      if (attempt < retries) {
        const backoffMs = attempt * 3000;
        console.warn(`[retry ${attempt}/${retries}] ${endpointPath} 请求异常，${backoffMs}ms 后重试`);
        await sleep(backoffMs);
        continue;
      }
    }
  }

  return {
    ok: false,
    status: null,
    error: lastError?.name === 'AbortError' ? '请求超时' : (lastError?.message || '网络请求失败'),
    data: null
  };
}

async function main() {
  console.log('开始拉取蓝区用量快照...');
  const prev = loadExistingSnapshot();
  const prevEp = prev?.endpoints || {};

  // 以已有成功快照作为兜底，本次拉取成功的端点覆盖对应字段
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

  let freshSuccessCount = 0;

  // 1. 模型目录 /v1/models
  const modelsRes = await fetchJson('/v1/models', null, { optional: true });
  if (modelsRes.ok && modelsRes.data) {
    const cloned = structuredClone(modelsRes.data);
    if (cloned.consumer) {
      cloned.consumer = maskConsumer(cloned.consumer);
    }
    endpoints.models = cloned;
    freshSuccessCount++;
    console.log(`✓ /v1/models (${Array.isArray(cloned.data) ? cloned.data.length : 0} 个模型)`);
  } else {
    console.warn(`⚠ /v1/models 获取失败: ${modelsRes.error || modelsRes.status}`);
  }
  await sleep(STEP_DELAY_MS);

  // 2. 核心周期数据：summary + by-model（优先拉完三周期核心指标）
  const windows = ['today', 'week', 'month'];
  for (const win of windows) {
    const sumRes = await fetchJson('/v1/usage/summary', { window: win });
    if (sumRes.ok) {
      endpoints.summary[win] = sumRes.data;
      freshSuccessCount++;
      console.log(`✓ /v1/usage/summary?window=${win}`);
    } else {
      console.warn(`⚠ /v1/usage/summary?window=${win} 失败: ${sumRes.error || sumRes.status}`);
    }
    await sleep(STEP_DELAY_MS);

    const bmRes = await fetchJson('/v1/usage/by-model', { window: win });
    if (bmRes.ok) {
      endpoints.byModel[win] = bmRes.data;
      freshSuccessCount++;
      console.log(`✓ /v1/usage/by-model?window=${win}`);
    } else {
      console.warn(`⚠ /v1/usage/by-model?window=${win} 失败: ${bmRes.error || bmRes.status}`);
    }
    await sleep(STEP_DELAY_MS);
  }

  // 3. 每日趋势 & 每日 Credit
  const dailyRes = await fetchJson('/v1/usage/daily', { days: trendDays });
  if (dailyRes.ok) {
    endpoints.daily = dailyRes.data;
    freshSuccessCount++;
    console.log(`✓ /v1/usage/daily?days=${trendDays}`);
  } else {
    console.warn(`⚠ /v1/usage/daily 失败: ${dailyRes.error || dailyRes.status}`);
  }
  await sleep(STEP_DELAY_MS);

  const dailyCreditRes = await fetchJson('/v1/usage/daily-credit', { days: trendDays }, { optional: true });
  if (dailyCreditRes.ok) {
    endpoints.dailyCredit = dailyCreditRes.data;
    freshSuccessCount++;
    console.log(`✓ /v1/usage/daily-credit?days=${trendDays}`);
  } else {
    console.warn(`⚠ /v1/usage/daily-credit 未获取 (${dailyCreditRes.status || dailyCreditRes.error})`);
  }
  await sleep(STEP_DELAY_MS);

  // 4. 今日分时 & 分时 Credit
  const hourlyRes = await fetchJson('/v1/usage/hourly');
  if (hourlyRes.ok) {
    endpoints.hourly = hourlyRes.data;
    freshSuccessCount++;
    console.log('✓ /v1/usage/hourly');
  } else {
    console.warn(`⚠ /v1/usage/hourly 失败: ${hourlyRes.error || hourlyRes.status}`);
  }
  await sleep(STEP_DELAY_MS);

  const hourlyCreditRes = await fetchJson('/v1/usage/hourly-credit', null, { optional: true });
  if (hourlyCreditRes.ok) {
    endpoints.hourlyCredit = hourlyCreditRes.data;
    freshSuccessCount++;
    console.log('✓ /v1/usage/hourly-credit');
  } else {
    console.warn(`⚠ /v1/usage/hourly-credit 未获取 (${hourlyCreditRes.status || hourlyCreditRes.error})`);
  }
  await sleep(STEP_DELAY_MS);

  // 5. 供应商分布（次要图表，最多重试 2 次）
  for (const win of windows) {
    const bpRes = await fetchJson('/v1/usage/by-provider', { window: win }, { optional: true, retries: 2 });
    if (bpRes.ok) {
      endpoints.byProvider[win] = bpRes.data;
      freshSuccessCount++;
      console.log(`✓ /v1/usage/by-provider?window=${win}`);
    } else {
      console.warn(`⚠ /v1/usage/by-provider?window=${win} 失败: ${bpRes.error || bpRes.status}`);
    }
    await sleep(STEP_DELAY_MS);
  }

  // 6. 今日性能指标（辅助卡片，最多重试 2 次）
  const perfRes = await fetchJson('/v1/usage/performance', { hours: 24, group_by: 'model' }, { optional: true, retries: 2 });
  if (perfRes.ok) {
    endpoints.performance['24'] = perfRes.data;
    freshSuccessCount++;
    console.log('✓ /v1/usage/performance?hours=24');
  } else {
    console.warn(`⚠ /v1/usage/performance?hours=24 未获取 (${perfRes.status || perfRes.error})`);
  }

  const hasAnyCore = Object.keys(endpoints.summary).length > 0 || Object.keys(endpoints.byModel).length > 0;
  if (freshSuccessCount === 0 || !hasAnyCore) {
    console.error('核心用量接口全部拉取失败，保留现有快照不覆盖。');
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
  console.log(`快照已更新（本次成功 ${freshSuccessCount} 项）：${path.relative(ROOT_DIR, outputPath)} (${snapshot.fetchedAt})`);
}

main().catch((err) => {
  console.error('脚本执行异常：', err?.message || err);
  process.exit(1);
});
