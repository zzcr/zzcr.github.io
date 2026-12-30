# BlueRegion Usage Dashboard (GitHub Pages)

基于 [BlueRegionUsage](https://gitcode.com/solcao/BlueRegionUsage) 面板改造的个人蓝区用量看板，通过 **GitHub Actions 定时拉取快照 + GitHub Pages 托管**，在零暴露 API Key 的前提下随时随地查看个人蓝区 Token / Credit 用量。

- **访问地址**：https://zzcr.github.io

## 工作原理

1. GitHub Actions（`.github/workflows/update-and-deploy.yml`）每 2 小时自动运行 `scripts/fetch_usage.mjs`；
2. 脚本从 GitHub Secrets 读取 `BLUE_GATEWAY_BASE_URL` 与 `BLUE_API_KEY`，拉取蓝区 `/v1/models` 及 `/v1/usage/*` 各维度数据并脱敏保存至 `data/snapshot.json`；
3. 自动提交快照并发布静态站点到 GitHub Pages（仅发布 `index.html`、`config.js`、`css/`、`js/`、`data/`，不包含任何密钥）；
4. 也支持在页面右上角「设置」中填入网关与 Key，临时切换为浏览器直连实时查询模式（仅存当前浏览器 `localStorage`）。

## 配置 GitHub Secrets（必填）

前往仓库 **Settings → Secrets and variables → Actions → Secrets**，新增以下两项：

| Secret 名称 | 说明 | 示例 |
|---|---|---|
| `BLUE_GATEWAY_BASE_URL` | 蓝区网关基础地址（不带 `/v1`） | `https://gateway.example.com` |
| `BLUE_API_KEY` | 你的个人蓝区 API Key | `api-key-xxxxxxxx` |

或者直接在本地终端用 `gh` 一键设置：

```bash
gh secret set BLUE_GATEWAY_BASE_URL -R zzcr/zzcr.github.io
gh secret set BLUE_API_KEY -R zzcr/zzcr.github.io
```

### 可选 Variables（用于默认限额展示）

在 **Settings → Secrets and variables → Actions → Variables** 中可选配置：

- `DAILY_CREDIT_LIMIT`：每日 Credit 限额（如 `240`）
- `WEEKLY_CREDIT_LIMIT`：每周 Credit 限额（如 `1000`）
- `MONTHLY_CREDIT_LIMIT`：每月 Credit 限额（如 `2000`）
- `SHOW_CONSUMER_ID`：设为 `true` 时保留完整 consumer ID（默认脱敏）

配置完成后，前往仓库 **Actions → Update BlueRegion Usage & Deploy Pages → Run workflow** 即可立即拉取并刷新页面（或执行 `gh workflow run update-and-deploy.yml -R zzcr/zzcr.github.io`）。

## License

Apache-2.0（前端看板源自 [solcao/BlueRegionUsage](https://gitcode.com/solcao/BlueRegionUsage)）。
