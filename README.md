# GBU 劳动时管理平台

面向高校的劳动时（劳动教育）管理系统，覆盖「活动申报 → 审核 → 发布 → 报名 → 分配 → 公布 → 现场签到 → 记录生成 → 管理员批准 → 统计导出」的完整闭环。

## 快速开始

```bash
# 要求 Node.js 22 及以上
npm install        # 安装依赖
npm start          # 启动服务（默认 http://localhost:3200）
```

首次启动会自动初始化数据库并生成演示账号（见 `docs/演示账号说明.md`）。

## 项目主页与部署

- **项目介绍页（GitHub Pages）**：入口是 `docs/index.html`（界面截图在 `docs/assets/screenshots/`）；在仓库 Settings → Pages 选择 `main` 分支 `/docs` 目录即可发布，步骤见 [`docs/deploy.md`](docs/deploy.md)。
- **真实平台部署（Node 托管）**：仓库根目录附带 [`render.yaml`](render.yaml) 蓝图与启动脚本 `scripts/start-cloud.mjs`——连接到 Render 后可一键创建；首次启动若运行库不存在，会用 `testdata/gbu-test.db` 初始化演示库。免费实例（无持久磁盘）与 Starter + 持久磁盘的差别、其它托管平台的通用环境变量，见 [`docs/deploy.md`](docs/deploy.md)。
- GitHub Pages 只能托管静态页面，无法运行 `server.mjs`（Node + SQLite 后端），所以平台本体需要独立的 Node 托管或自己的服务器。

## 常用命令

```bash
npm test           # 单元测试
npm run smoke      # 端到端冒烟测试（需先启动服务）
npm run check:render # 渲染自检
npm run start:cloud  # 云托管入口：必要时先用演示测试库初始化运行库，再启动 server.mjs
```

## 目录结构

| 目录 / 文件 | 说明 |
|-------------|------|
| `server.mjs` | 服务端主入口（HTTP 路由、请求分发） |
| `core/` | 核心层：数据库、鉴权、密码、CSV、Excel、通知、迁移脚本 |
| `modules/` | 业务模块：报名、审核、发布、分配、签到、异常申报、记录、统计导出等 |
| `public/` | 前端：页面入口、交互逻辑、样式 |
| `docs/` | 开发过程中的技术文档（佐证图片方案、签到接入契约等） |
| `产品设计记录/` | 产品设计文档（21 份，需求与功能卡，含系统功能说明 docx） |
| `tests/` | 单元测试 |
| `scripts/` | 冒烟测试、渲染自检等辅助脚本 |

## 技术栈

- Node.js 22（内置 `node:sqlite`，无需外部数据库）
- 原生 ESM，零构建
- scrypt 密码哈希，Sessions 落库
- WAL 模式 SQLite

## 说明

- 演示账号与角色见 `docs/演示账号说明.md`（不含密码）。
- 数据库文件、上传文件、密码文件已通过 `.gitignore` 排除，不会进入版本库。
