# 部署

## 用 Docker（推荐）

需要一台装了 Docker（带 Compose）的机器。云服务器建议至少 2 核、4 GB 内存，构建镜像时要用到。

```bash
git clone https://github.com/zhangheqing11/PsyHOT.git psyhot
cd psyhot
node scripts/init-env.ts --llm-key <你的模型 API Key>
docker compose up -d --build
```

`init-env.ts` 会生成 `.env`，填好随机密钥和管理员密码，并把密码打印一次。机器上没有 Node 的话，把 `.env.example` 复制成 `.env`，自己填 `ADMIN_PASSWORD`（至少 12 位）、`SESSION_SECRET`、`IMG_PROXY_SIGN_SECRET`、`POSTGRES_PASSWORD`（各用 `openssl rand -hex 32` 生成）和 `LLM_API_KEY`。

启动后打开 `http://服务器地址:3000`，后台在 `/admin`，用管理员密码登录。第一次启动会导入示范信源，一两分钟后开始出现内容；第一次导入的一百多条资料大约半小时处理完（每条都要预筛、评分，入选的还要写标题摘要）。

`docker compose` 会起五个容器：`db`（PostgreSQL 17）、`setup`（每次启动先跑数据库迁移和种子数据，然后退出）、`api`、`worker`（抓取、模型处理、定时任务）、`web`（网页）。

### 在中国大陆的服务器上

- 构建时 npm 走国内镜像：`docker compose build --build-arg NPM_REGISTRY=https://registry.npmmirror.com`，然后 `docker compose up -d`。
- 拉取 Docker 镜像慢，先给 Docker 配置镜像加速。
- 海外信源抓不到时，在 `.env` 里设置 `EGRESS_PROXY_URL`：抓信源、图片和模型榜数据时走这个代理，TypeSafe 角色评分也走此代理，其他模型接口沿用各自的路由。
- 对外提供网站服务需要先完成 ICP 备案，备案号填在 `industry/site.ts` 的 `icp`。

### 配域名和 HTTPS

先把域名解析到服务器，然后在 `.env` 里设置：

```bash
SITE_URL=https://example.com
SITE_DOMAIN=example.com
PORT=127.0.0.1:3000        # 3000 端口只给本机的 Caddy 用，不直接对外
TRUST_PROXY=true           # 访客地址从 Caddy 转来的请求头里读
```

再用带 HTTPS 的方式启动，Caddy 会自动申请和续期证书：

```bash
docker compose --profile https up -d --build
```

已经有 Nginx 的话，不用 Caddy，把站点反向代理到 `http://127.0.0.1:3000`，带上 `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`，并在 `.env` 里设 `TRUST_PROXY=true`。`SITE_URL` 一定要写成读者实际访问的地址：生成的链接、RSS、分享图和 MCP 都用它。

### 更新

```bash
git pull
docker compose up -d --build
```

数据库迁移只做向后兼容的增量，更新时自动执行。

修复历史重复报道的版本上线前应先备份并停止旧 worker；迁移会归并重复材料、更新同步记录并重建热度，随后再启动新 API 和 worker。操作与核验见 [重复报道与热度修复](material-identity-repair.md)。

收窄为科研内容的版本（迁移 0064–0071）上线时按这个顺序做，避开每天 08:00 出日报的时间：

1. 先按下面的“备份”手动导出一份数据库。这次要退回旧版本，只能连同这份备份一起恢复：重算会改写已有条目的公开状态，旧代码不会自己改回来。
2. 更新并启动。
3. 立刻预演，再写入。写入前，旧的公众号和媒体精选还留在首页和 RSS 里（日报不收）：
   ```bash
   docker compose exec worker node scripts/reproject-research.ts
   docker compose exec worker node scripts/reproject-research.ts --apply
   ```
   全站约 8000 条时要几分钟；中断了重跑一次即可。
4. 公众号和 X 反查的每日额度这次调低了，而旧版本最近 24 小时的调用仍计在内，所以上线后会先停大半天，第二天自动恢复，不丢内容。
5. 按 [科研信源](research-sources.md) 的“断更期间的补收”补回 PsyArXiv。

### 备份

在 `.env` 里配置 `DB_BACKUP_STORE_*`（任何 S3 兼容的对象存储），每天 04:10 自动备份到那里。也可以手动导出：

```bash
docker compose exec -T db pg_dump -U aihot aihot | gzip > myhot-$(date +%F).sql.gz
```

数据都在三个 Docker 卷里：`db`（数据库）、`data`（上传的图片、图片缓存、本地备份）、`caddy`（证书）。`docker compose down` 不会删除它们；`docker compose down -v` 会。

匿名反馈截图放在 `data` 卷的 `feedback-screenshots/`，单张最多 8 MiB，目录总量最多 512 MiB。超过总量上限时仍保存文字反馈，截图记为未保存；并发提交共用配额检查锁。飞书上传成功或放弃上传后删除本地截图；未转发的截图由 worker 每日清理，按文件修改时间删除超过 30 天的文件，即使内部飞书群未开启也一样。

订阅确认邮件的上限是滚动 24 小时内 200 次发送尝试，重发和失败尝试都占额度，删除订阅地址也不会恢复额度。同一未确认地址的正常重发至少间隔 10 分钟，并发请求只允许一个取得发送权；发送失败沿用原有回退规则。发送计数保留 30 天，由每日清理任务删除更早的记录。

### 看访问量

用 HTTPS 方式启动时，Caddy 会把访问日志写在 `caddy` 卷里（`/data/logs/`，满 20 MB 轮换，保留 30 天），隐私说明里要写明这一点。访问日志里订阅链接的令牌会被替换成 `REDACTED`。服务器上装好 `goaccess`（`sudo apt install goaccess`）后，生成一份网页报表：

```bash
sh deploy/stats.sh > report.html
```

报表按网页发出的浏览计数请求（`/_pv`，每打开一页发一次，站内跳转也算）来统计，所以预加载、不执行脚本的爬虫、静态资源和接口请求都不会算进去；浏览器开了“请勿追踪”的访客不计数。这个请求由 Caddy 直接应答，不用 HTTPS 方式部署时它会返回 404，不影响网站。想单独看某个渠道带来的访问，分享时给链接加个参数，比如 `?from=xhs`。

指向 PsyBrain 的链接被看到和点击了多少次，用 `sh deploy/psybrain.sh [--since YYYY-MM-DD]` 看：按日期、位置和论文列出展示、点击和点击率，数据同样来自访问日志。对方收到多少访问由 PsyBrain 自己统计，链接上带着 `utm_source=psyhot`。

改了 `deploy/Caddyfile` 之后要重建 Caddy 容器（`docker compose --profile https up -d --force-recreate caddy`）：它是单文件挂载，`git pull` 替换文件后，容器里看到的还是旧文件。

### 邮件订阅

日报页底部有订阅框（`industry/features.ts` 的 `emailDigest`）。读者留下邮箱后先收到一封确认邮件，点了“确认订阅”才会开始收日报；每天日报生成后 10 分钟内，worker 把它发给所有已确认的地址，每期每人只发一次。订阅不分视角，每个地址都收完整的一期（`industry/features.ts` 的 `tracks` 打开时，可以选综合、学界或业界）。每封邮件都带一键退订（邮件底部的链接，以及邮件客户端里的“退订”按钮），退订即删除地址；7 天没确认的地址也会删除。

发信用 SMTP，下面以阿里云邮件推送为例（别的服务填对应的 SMTP 地址即可）。腾讯云邮件推送的个人实名账号不能用 SMTP，只能用审核过的模板发信，放不下每天不同的日报。

1. 开通[邮件推送](https://dm.console.aliyun.com/)（账号要先实名认证），在“发信域名”里新建一个子域名，比如 `dm.你的域名`（用子域名，不影响主域名的其他邮件）。
2. 按页面给出的值，在域名解析里添加所有权验证、SPF、MX、DKIM、DMARC 记录，回到页面点“验证”。这些记录要一直保留，删了会发不出去。
3. 在“发信地址”里新建地址，比如 `daily@dm.你的域名`，类型选“批量邮件”，再点“设置 SMTP 密码”。
4. 在服务器的 `.env` 里填：
   ```bash
   EMAIL_ENABLED=true
   EMAIL_SMTP_HOST=smtpdm.aliyun.com
   EMAIL_SMTP_PORT=465
   EMAIL_SMTP_USER=daily@dm.你的域名
   EMAIL_SMTP_PASS=刚设的 SMTP 密码
   EMAIL_FROM=站名 <daily@dm.你的域名>
   ```
   然后 `docker compose --profile https up -d api worker` 让它生效。

没打开 `EMAIL_ENABLED` 或没填 SMTP 时，订阅框会提示“暂未开放”，什么都不会发出。阿里云每个账号共有 2000 封免费额度（每天最多 200 封），之后 2 元一千封；初始每天最多发 2000 封，随信誉等级调整。

### 看日志

```bash
docker compose logs -f --tail 100 api worker web
```

后台的“运行”页能看到每个定时任务最近的结果，“信源”页能看到每个信源的抓取状况。

## 花多少钱

- **模型**：每条新资料至少预筛一次；可能入选的再评分两次，入选的还要写标题摘要、打标签、归组，另外还有日报和事件综述。我们用示范信源在本地试跑，第一次导入的 152 条资料一共用了大约 930 次模型调用。之后每天用多少，取决于你的信源每天更新多少条。后台“模型与评测”页能看到每一步的调用次数和输入输出 token 数。
- **付费采集**（X、公众号、Jina）：按请求计费，默认不启用，填了 key 才会用。
- 所有付费服务都有每分钟、每小时、每天的调用上限（后台“设置 → 预算”），超过就暂停，不会一夜之间刷爆账单。填 0 表示立即停用这个服务。

## 不用 Docker

需要 Node.js 24.11 以上和 PostgreSQL 16 或 17。

```bash
npm ci
node scripts/init-env.ts --llm-key <你的模型 API Key>
createdb myhot
```

在 `.env` 里加上：

```bash
DATABASE_URL=postgres://你的用户名@127.0.0.1:5432/myhot
API_BASE_URL=http://127.0.0.1:3001
```

然后：

```bash
node --env-file=.env scripts/migrate.ts
node --env-file=.env scripts/seed.ts
npm run build -w @aihot/web

node --env-file=.env apps/api/src/main.ts          # 接口，3001 端口
node --env-file=.env apps/worker/src/main.ts       # 后台任务
cd apps/web && NODE_ENV=production node --env-file=../../.env server.ts   # 网页，3000 端口
```

三个进程要一直运行，生产环境用 systemd 或 pm2 守护。

开发时用带热更新的方式：`npm run dev:api`、`npm run dev:worker`、`npm run dev:web`。开发时想免登录进后台，在 `.env` 里设 `DEV_AUTH_ROLE=admin`（生产环境会拒绝启动）。

### 业界角色评分环境变量

`industry/selection.ts` 的 `industryRoles.engine` 默认 `jev`；改为 `llm` 恢复原来的 DeepSeek 路径。Jev 失败时任务失败，不自动切换模型。后台的角色评分模型由环境变量决定。

| 环境变量 | 默认值 | 用途 |
|---|---|---|
| `TYPESAFE_API_KEY` | 空 | TypeSafe API 密钥，只在后端使用 |
| `TYPESAFE_MODEL` | `jev-1.14.0` | 固定版本号，拒绝 `jev-latest` 等别名 |
| `EGRESS_PROXY_URL` | 空 | TypeSafe 出站代理；本机可设 `http://127.0.0.1:33210` |
| `MODEL_CALLS_ENABLED` | `true` | 设为 `false` 同时关闭 Jev 与其他模型调用 |
| `SCORE_ROLES_MODEL` | `default-think` | 仅 `engine=llm` 时生效 |

TypeSafe 输入 US$0.042 / 百万 token，输出免费，回执按返回 usage 记录费用。0063 迁移只补充预算配置（100 次/分钟、2000 次/小时、20000 次/天），已有配置不覆盖。429、529 和其他 5xx 最多共尝试 3 次，每次 30 秒。发送后超时保持 `unknown`，由现有回执恢复流程处理，避免不明扣费时立即重发。一小时内 3 次 HTTP 402 后暂停，复用现有 provider 拒绝服务飞书告警；不会自动降级到另一种评分尺度。
