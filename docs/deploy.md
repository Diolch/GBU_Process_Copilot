# 部署到云平台（Node 托管）

平台本体是单个 Node.js 进程 + 一个 SQLite 文件，没有外部数据库或 SaaS 依赖。本文说明如何把它部署为公网可访问的网页，以及如何发布 `docs/` 下的静态介绍页。

> 说明：**GitHub Pages 只能托管静态文件**，不能运行 `server.mjs`（Node 服务 + SQLite + 登录/报名接口）。因此：
> - `docs/index.html` 是项目介绍页，可发布到 GitHub Pages；
> - 真实平台需要部署到支持 Node.js 的托管平台（本文推荐 Render）或自己的服务器。

## 一、推荐：Render 蓝图部署（免费演示）

仓库根目录已包含 [`render.yaml`](../render.yaml) 与启动脚本 [`scripts/start-cloud.mjs`](../scripts/start-cloud.mjs)。

1. 确认代码已推送到 GitHub 仓库 `main` 分支。
2. 用 GitHub 账号登录 [Render](https://render.com)，在控制台点 **New + → Blueprint**。
3. 选择仓库 `Diolch/GBU_Process_Copilot`，Render 会自动读取根目录的 `render.yaml`。
4. 确认服务配置并创建：
   - 运行时：Node（`NODE_VERSION=22`，需 ≥ 22.5，使用内置 `node:sqlite`）
   - 区域：`singapore`
   - 构建命令：`npm ci`；启动命令：`npm run start:cloud`
   - 健康检查：`/healthz`
5. 等待构建完成，得到公网地址 `https://<服务名>.onrender.com`。首次访问会自动执行：
   - 检测到运行库不存在 → 把 `testdata/gbu-test.db` 复制为运行库（`DATA_ENV=demo`）；
   - 启动 `server.mjs`，监听平台注入的 `PORT`。
6. 之后每次 push 到 `main`，Render 自动重新部署。

### 免费实例的行为（演示用）

- 约 15 分钟无人访问会休眠，下次访问冷启动需等数十秒。
- **没有持久磁盘**：每次休眠重启或重新部署后，磁盘文件清空，演示库会重新从 `testdata/gbu-test.db` 初始化——账号、演示活动、劳动时回到初始状态；新上传的图片、修改过的规则、报名/签到记录会丢失。
- 适合公网演示与验收，不适合保存真实业务数据。

### 需要保留数据时（可选升级）

1. 编辑 `render.yaml`：
   - `plan: free` 改为 `plan: starter`（约 $7/月，以 Render 官网价格为准）；
   - 取消 `DB_FILE`（`/var/data/demo.db`）、`UPLOAD_DIR`（`/var/data/uploads`）与 `disk` 段的注释；
2. commit 并 push，Render 自动重新部署（首次挂载磁盘后库为空，会自动初始化演示库；之后数据写入持久磁盘）。

## 二、部署到其它 Node 托管 / 自己的服务器

要求：Node.js ≥ 22.5、单进程长驻、有可写磁盘目录（放数据库与上传附件）、平台注入或自行指定 `PORT`。

通用步骤：

```bash
npm ci --omit=dev
DATA_ENV=demo \
DB_FILE=/你的持久目录/demo.db \
UPLOAD_DIR=/你的持久目录/uploads \
PORT=3200 \
npm run start:cloud
```

环境变量说明：

| 变量 | 说明 | 默认值 |
|------|------|--------|
| `DATA_ENV` | `demo` 演示环境（首次可用测试库初始化、启动时尝试创建签到演示活动）；`prod` 正式环境（不灌演示数据） | `demo` |
| `DB_FILE` | SQLite 数据库文件路径 | `<项目>/data/<DATA_ENV>.db` |
| `UPLOAD_DIR` | 上传附件（海报、群二维码、佐证图片等）目录 | 与数据库同级的 `uploads/` |
| `PORT` | 监听端口 | `3200` |
| `SEED_DB_FILE` | 演示种子库路径，仅 `start-cloud.mjs` 在运行库不存在时使用 | `<项目>/testdata/gbu-test.db` |

其它说明：

- 只用 `npm start`（即 `node server.mjs`）也可以，但容器首次启动前需要自己把测试库复制到 `DB_FILE`（或让平台启动命令用 `npm run start:cloud`）。
- 若托管平台使用临时文件系统（无持久卷），每次重启都会恢复为演示初始库——效果与 Render 免费实例相同。
- 反向代理需转发 `Cookie` 与 `X-Forwarded-*`，并保持长连接；平台本身不使用 WebSocket。

## 三、发布静态介绍页（GitHub Pages）

`docs/index.html` 是独立的项目介绍页（配图在 `docs/assets/screenshots/`），不依赖平台后端。

1. 把仓库推送到 GitHub（`main` 分支，`docs/` 目录已在仓库内）。
2. 打开仓库 **Settings → Pages**：
   - **Source** 选 `Deploy from a branch`；
   - **Branch** 选 `main`，目录选 `/docs`，保存。
3. 等待 Pages 构建完成，访问：
   `https://<你的 GitHub 用户名>.github.io/<仓库名>/`
   （本仓库对应 `https://diolch.github.io/GBU_Process_Copilot/`）。
4. 之后修改 `docs/index.html` 或截图并 push，Pages 会自动更新。

注意：GitHub Pages 对公开仓库免费；若仓库是私有的，需要账号支持私有库 Pages（Pro 等）或把仓库设为公开。

## 四、公网安全提示（务必先读）

- 演示库 `testdata/gbu-test.db` 是**合成测试数据**，不含真实学生信息；里面的账号、口令（含管理员测试账号）写在仓库的 `testdata/测试账号清单.md` 里，属于公开信息。
- 用演示库公开部署后，**任何访客都可以用公开测试账号登录（包括管理员）并修改数据**。这只适合演示，不要录入真实姓名、学号、联系方式或照片。
- 若要正式使用：
  1. 改用全新的正式库（`DATA_ENV=prod`，首次启动为空库），不要沿用演示库；
  2. 用管理员导入名册/教师账号，并尽快修改口令（或开启强制改密规则 `security.force_password_change`）；
  3. 不要把正式库 `data/*.db`、`data/演示账号.txt`、`data/uploads/` 提交到仓库（`.gitignore` 已排除这些路径）；
  4. 定期备份：`npm run backup`（SQLite 在线备份，输出到 `data/backups/`）。

## 五、常见问题

- **页面打开 502 / 超时**：Render 免费实例休眠后需要冷启动，等待并刷新；或看 Render 的 Logs。
- **登录提示学号或密码不正确**：免费实例重启/重新部署后会恢复初始演示库，口令以 `testdata/测试账号清单.md` 为准；自己改过的密码会随重启丢失。
- **启动日志出现「签到测试活动未就绪：找不到负责人账号 20240004」**：演示环境的自动签到活动沿用旧学号查找负责人，在统一测试库中找不到该账号会跳过，不影响使用（测试库自带签到演示活动）。
- **演示活动时间过期**：测试库中的活动时间是生成时刻（2026-12-24）的相对样例，过期后活动显示已结束或不可报名属于数据问题，不是程序错误。
- **Node 版本报错（`node:sqlite` 不可用）**：确认运行环境 Node.js ≥ 22.5（`NODE_VERSION=22` 或更高）。
