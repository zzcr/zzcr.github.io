/**
 * GitHub Pages 默认配置（静态快照模式）
 * 数据由 GitHub Actions 定时从蓝区网关拉取并写入 data/snapshot.json，
 * 页面不存储任何 API Key。如需临时直连实时查询，可点击右上角「设置」覆盖配置（仅存于当前浏览器 localStorage）。
 */
window.APP_CONFIG = {
  gatewayBaseUrl: '__snapshot__',
  apiKey: '',
  trendDays: 14,
  theme: 'auto',
  numberStyle: 'wan',
  autoRefresh: 0,
  creditBasis: 'server',
  dailyCreditLimit: null,
  weeklyCreditLimit: null,
  monthlyCreditLimit: null,
  creditOverrides: {}
};
