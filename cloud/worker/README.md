# 《异环街溜子之战》免绑卡云端投稿后端（Cloudflare Workers + 分片 D1）

本目录提供一套**零 R2、零信用卡、永久免费额度**的线上投稿接收后端，前端玩家点击首页「📸 投稿点位 / 4K 画质重拍」即可直接把浏览器本地抽好的 14 帧脱敏图片 + 大地图截图上传到云端；作者随时用仓库自带的 `tools/pull_submissions.py` 一键拉取到本地并支持 `--blind` 防剧透盲审入库。

- **为什么不需要 R2 和信用卡？** Cloudflare D1 免费版提供 **5 GB 存储**，无需绑卡。我们将每张图分片存为 `submission_files` 表的独立一行（每行约 150~300 KB，远低于 D1 单行 1 MB 限制），拉取入库后自动 `DELETE` 回收空间，免费额度足够长期承载数千条社区投稿！

---

## 5 分钟上线部署步骤

### 第 1 步：部署静态前端（Cloudflare Pages）

1. 登录 [Cloudflare Dashboard](https://dash.cloudflare.com/) → **Workers & Pages** → **Create** → **Pages** → **Connect to Git**。
2. 选择你的 `nte-tuxun` 仓库：
   - **Production branch**: `main`
   - **Build command**: 留空（纯静态 HTML/JS，无需构建）
   - **Build output directory**: `/`（根目录）
3. 点击 **Save and Deploy**！项目根目录自带 `_headers`（WebP 长缓存与安全响应头）和 `_redirects`（自动屏蔽 `/editor.html`、`/tools/*`、`/cloud/*` 等内部目录）。
4. （可选，强烈推荐）在 Pages 的 **Custom domains** 绑定你自己的域名（例如 `tuxun.你的域名.com`），国内直连更稳。

### 第 2 步：部署免绑卡投稿 Worker（Cloudflare Workers + D1）

在本地终端进入 `cloud/worker/` 目录执行：

```powershell
cd cloud/worker
npm install
npx wrangler login
```

1. **创建 D1 数据库**：
   ```powershell
   npx wrangler d1 create nte_tuxun_db
   ```
   将控制台输出里的 `database_id` 填回 `cloud/worker/wrangler.toml` 的 `REPLACE_WITH_YOUR_D1_DATABASE_ID`。

2. **初始化数据表**：
   ```powershell
   npx wrangler d1 execute nte_tuxun_db --remote --file=./schema.sql
   ```

3. **设置两个私密环境变量**（绝不写入 Git 仓库）：
   ```powershell
   # 用于本地脚本拉取/删除投稿的管理员令牌（建议随便生成 32 位以上随机字母数字）
   npx wrangler secret put ADMIN_TOKEN

   # 用于加盐哈希 IP 限流的随机盐（数据库绝不存明文 IP）
   npx wrangler secret put IP_SALT
   ```

4. **（推荐）配置 CORS 白名单并发布**：
   编辑 `cloud/worker/wrangler.toml` 的 `ALLOWED_ORIGINS`，填入你的 Pages 域名（多个用逗号隔开），然后发布：
   ```powershell
   npx wrangler deploy
   ```
   强烈建议在 Cloudflare Dashboard → Workers → `nte-tuxun-submit` → **Settings → Domains & Routes** 绑定一个自定义子域名（如 `tuxun-api.你的域名.com`），避免默认的 `*.workers.dev` 在国内部分网络无法直连。

### 第 3 步：打开前端云端投稿开关

修改仓库里的 `data/config.json`：

```json
{
  "submitApiBase": "https://tuxun-api.你的域名.com",
  "maxFrames": 14,
  "frameWidth": 1280,
  "frameQuality": 0.82
}
```

提交推送到 `main`，Cloudflare Pages 会自动更新。之后玩家打开网页点「📸 投稿点位」，顶部会自动亮起 **「🌐 云端直传通道已就绪」**！

---

## 本地一键拉取与盲审入库

在仓库根目录执行：

```powershell
# 设置环境变量（仅当前终端有效）
$env:NTE_SUBMIT_API = "https://tuxun-api.你的域名.com"
$env:NTE_ADMIN_TOKEN = "你刚才设置的 ADMIN_TOKEN"

# 1. 只看列表（--blind 隐藏备注和原题防剧透）
.\.venv\Scripts\python.exe tools\pull_submissions.py --list --blind

# 2. 拉取全部待审投稿到 submissions/pending/，拉完后自动清理云端 D1 省空间
.\.venv\Scripts\python.exe tools\pull_submissions.py --pull --delete-remote --blind

# 3. 方案 B 绿灯自动入库（达标的直接写入 data/spots.json + 归档，黄灯留 staged 复核，红灯移入 rejected）
.\.venv\Scripts\python.exe tools\pull_submissions.py --process --auto-import --blind

# 4. 查看玩家单题吐槽排行榜（按吐槽次数降序，一眼定位劣质题 / 歪坐标）
.\.venv\Scripts\python.exe tools\pull_submissions.py --feedback

# 5. 修复或下架某道高吐槽题后，清空它的历史吐槽记录
.\.venv\Scripts\python.exe tools\pull_submissions.py --clear-feedback spot_xxx
```

## 运行 Worker 单元测试

```powershell
cd cloud/worker
npm test
```
