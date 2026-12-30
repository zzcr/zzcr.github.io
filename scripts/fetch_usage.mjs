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

if (!rawBaseUrl || !apiKey) {
  console.error('缺少必需环境变量：BLUE_GATEWAY_BASE_URL 或 BLUE_API_KEY');
  process.exit(1);
}

// 规范化网关地址：去掉末尾斜杠与误填的 /v1 后缀
const baseUrl = rawBaseUrl.replace(/\/+$/, '').replace(/\/v\d+(\.\d+)?$/, '');

const REQUEST_TIMEOUT_MS = 20000;
const STEP_DELAY_MS = 350;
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

async function fetchJson(endpointPath, params = null, { optional = false } = {}) {
  const url = new URL(`${baseUrl}${endpointPath}`);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) {
        url.searchParams.set(k, String(v));
      }
    }
  }

  let lastError = null;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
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

      // 429 / 502 / 503 / 504 进行退避重试
      if ([429, 502, 503, 504].includes(resp.status) && attempt < MAX_RETRIES) {
        const retryAfter = Number(resp.headers.get('retry-after') || 0);
        const backoffMs = retryAfter > 0
          ? Math.min(10000, retryAfter * 1000)
          : attempt * 1500;
        console.warn(`[retry ${attempt}/${MAX_RETRIES}] ${endpointPath} HTTP ${resp.status}，${backoffMs}ms 后重试`);
        await sleep(backoffMs);
        continue;
      }

      // 400 等客户端错误不重试
      const errMsg = body?.error?.message || body?.error_message || `HTTP ${resp.status}`;
      return { ok: false, status: resp.status, error: errMsg, data: null };
    } catch (err) {
      clearTimeout(timer);
      lastError = err;
      if (attempt < MAX_RETRIES) {
        const backoffMs = attempt * 1200;
        console.warn(`[retry ${attempt}/${MAX_RETRIES}] ${endpointPath} 请求异常，${backoffMs}ms 后重试`);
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

async function fetchDailyWithFallback(endpointPath, optional = false) {
  // 优先拉取 31 天（覆盖本月所有天数），若网关限制最大 15 天则自动回退
  for (const days of [31, 15]) {
    const res = await fetchJson(endpointPath, { days }, { optional });
    if (res.ok) return { ...res, days };
    if (res.status === 404 && optional) return { ...res, days: 0 };
    if (res.status !== 400) return { ...res, days: 0 };
    console.warn(`${endpointPath}?days=${days} 返回 400，尝试更小天数`);
    await sleep(STEP_DELAY_MS);
  }
  return { ok: false, status: 400, data: null, days: 0 };
}

async function main() {
  console.log('开始拉取蓝区用量快照...');
  const endpoints = {
    models: null,
    summary: {},
    byModel: {},
    byProvider: {},
    daily: null,
    dailyCredit: null,
    hourly: null,
    hourlyCredit: null,
    performance: {}
  };

  let coreSuccessCount = 0;

  // 1. 模型目录 /v1/models
  const modelsRes = await fetchJson('/v1/models', null, { optional: true });
  if (modelsRes.ok && modelsRes.data) {
    const cloned = structuredClone(modelsRes.data);
    if (cloned.consumer) {
      cloned.consumer = maskConsumer(cloned.consumer);
    }
    endpoints.models = cloned;
    console.log(`✓ /v1/models (${Array.isArray(cloned.data) ? cloned.data.length : 0} 个模型)`);
  } else {
    console.warn(`⚠ /v1/models 获取失败: ${modelsRes.error || modelsRes.status}`);
  }
  await sleep(STEP_DELAY_MS);

  // 2. 今日 / 本周 / 本月 汇总、按模型、按供应商
  const windows = ['today', 'week', 'month'];
  for (const win of windows) {
    const sumRes = await fetchJson('/v1/usage/summary', { window: win });
    if (sumRes.ok) {
      endpoints.summary[win] = sumRes.data;
      coreSuccessCount++;
      console.log(`✓ /v1/usage/summary?window=${win}`);
    } else {
      console.warn(`⚠ /v1/usage/summary?window=${win} 失败: ${sumRes.error || sumRes.status}`);
    }
    await sleep(STEP_DELAY_MS);

    const bmRes = await fetchJson('/v1/usage/by-model', { window: win });
    if (bmRes.ok) {
      endpoints.byModel[win] = bmRes.data;
      coreSuccessCount++;
      console.log(`✓ /v1/usage/by-model?window=${win}`);
    } else {
      console.warn(`⚠ /v1/usage/by-model?window=${win} 失败: ${bmRes.error || bmRes.status}`);
    }
    await sleep(STEP_DELAY_MS);

    const bpRes = await fetchJson('/v1/usage/by-provider', { window: win });
    if (bpRes.ok) {
      endpoints.byProvider[win] = bpRes.data;
      console.log(`✓ /v1/usage/by-provider?window=${win}`);
    } else {
      console.warn(`⚠ /v1/usage/by-provider?window=${win} 失败: ${bpRes.error || bpRes.status}`);
    }
    await sleep(STEP_DELAY_MS);
  }

  // 3. 每日趋势 & 每日 Credit
  const dailyRes = await fetchDailyWithFallback('/v1/usage/daily', false);
  if (dailyRes.ok) {
    endpoints.daily = dailyRes.data;
    console.log(`✓ /v1/usage/daily?days=${dailyRes.days}`);
  } else {
    console.warn(`⚠ /v1/usage/daily 失败: ${dailyRes.error || dailyRes.status}`);
  }
  await sleep(STEP_DELAY_MS);

  const dailyCreditRes = await fetchDailyWithFallback('/v1/usage/daily-credit', true);
  if (dailyCreditRes.ok) {
    endpoints.dailyCredit = dailyCreditRes.data;
    console.log(`✓ /v1/usage/daily-credit?days=${dailyCreditRes.days}`);
  } else {
    console.warn(`⚠ /v1/usage/daily-credit 未获取 (${dailyCreditRes.status || dailyCreditRes.error})`);
  }
  await sleep(STEP_DELAY_MS);

  // 4. 今日分时 & 分时 Credit
  const hourlyRes = await fetchJson('/v1/usage/hourly');
  if (hourlyRes.ok) {
    endpoints.hourly = hourlyRes.data;
    console.log('✓ /v1/usage/hourly');
  } else {
    console.warn(`⚠ /v1/usage/hourly 失败: ${hourlyRes.error || hourlyRes.status}`);
  }
  await sleep(STEP_DELAY_MS);

  const hourlyCreditRes = await fetchJson('/v1/usage/hourly-credit', null, { optional: true });
  if (hourlyCreditRes.ok) {
    endpoints.hourlyCredit = hourlyCreditRes.data;
    console.log('✓ /v1/usage/hourly-credit');
  } else {
    console.warn(`⚠ /v1/usage/hourly-credit 未获取 (${hourlyCreditRes.status || hourlyCreditRes.error})`);
  }
  await sleep(STEP_DELAY_MS);

  // 5. 性能指标（按今日/本周/本月常用小时桶）
  for (const hours of [24, 168, 720]) {
    const perfRes = await fetchJson('/v1/usage/performance', { hours, group_by: 'model' }, { optional: true });
    if (perfRes.ok) {
      endpoints.performance[String(hours)] = perfRes.data;
      console.log(`✓ /v1/usage/performance?hours=${hours}`);
    } else {
      console.warn(`⚠ /v1/usage/performance?hours=${hours} 未获取 (${perfRes.status || perfRes.error})`);
    }
    await sleep(STEP_DELAY_MS);
  }

  if (coreSuccessCount === 0) {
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
  console.log(`快照已更新：${path.relative(ROOT_DIR, outputPath)} (${snapshot.fetchedAt})`);
}

main().catch((err) => {
  console.error('脚本执行异常：', err?.message || err);
  process.exit(1);
});
