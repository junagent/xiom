# XIOM Desktop

XIOM 是基于开源项目 [dsh-xdpool](https://github.com/XDTrees/dsh-xdpool)（MIT）构建的**独立大模型路由桌面应用**。

## 它做什么

- **账号池**：自动发现本机已登录的 WorkBuddy / CodeArts 等账号，多账号自动容错（429 冷却换号）
- **登录通道**：24 家厂商扫码 / 网页登录，登一次即可用其免费模型
- **聚合渠道**：77 家外部厂商填 API Key 即接入
- **路由**：把多个模型串成一条链（兜底 / 轮转），被限流自动切下一个
- **网关**：本机 OpenAI 兼容端点 `http://127.0.0.1:8326/v1`，固定密钥，可对局域网开放
- **数据看板 / 备份**：用量统计、加密导出恢复

## 架构

```
Electron 主进程 (main.mjs)
 ├─ backend.mjs  cordis 容器 + DSH 宿主服务(llm/webServer/settings/credentials/connection)
 │               └─ 原版 dsh-xdpool 插件 apply()  → 全部 lane + OpenAI shim + LAN relay
 └─ BrowserWindow → http://127.0.0.1:<port>/  渲染原版 React 卡片 (renderer/)
```

## 开发

```sh
npm install --legacy-peer-deps
npm run build:renderer   # 打包 react 到 renderer/vendor.js
npm start                # 开发运行
npm run dist             # 生成安装包到 release/
```

上游插件数据目录沿用 `~/.dsh/.xdpool`（与 DSH 共享账号池、路由链、API Key）。
