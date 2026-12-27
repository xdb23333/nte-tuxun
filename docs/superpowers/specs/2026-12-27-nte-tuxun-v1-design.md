# 异环图寻（NTE Tuxun）V1 设计文档

- **日期**：2026-12-27
- **项目路径**：`D:\hn的代码仓库\nte-tuxun`
- **目标版本**：V1（纯静态单人经典 5 轮 360° 全景图寻 + 本地录题工作台）

---

## 1. 产品意图与背景

目前市面上已有的两个《异环》（Neverness to Everness）同人图寻网页均为英文界面且只支持静态截图，没有发挥《异环》作为 UE5 3D 都市开放世界的空间环顾优势，也缺少国内玩家顺手的中文地图和交互体验。

本项目打造面向海特洛市（Hethereau）的 **真·360° 全景中文图寻小游戏**，首版以**零后端纯静态形态**快速落地可玩的单人经典 5 轮核心体验，同时配备高效的本地全景拼接与录题工具链，让作者能以分钟级成本持续扩充高质量 360° 点位题库。

---

## 2. 范围界定

### Goals（V1 必须交付）
1. **带路名与地标图标的高清海特洛大地图资产**：以 `map-base.webp`（`8800×8800`）为无漂移几何基准，融合用户实机地图录屏中的中文路名与彩色地标图标（含海特洛主城区、东南乐园岛、南侧异象管理局），导出优化裁剪后的单张静态 WebP 生产底图（约 4K 级分辨率，体积控制在 1.5–2.5 MB 内），并支持未来零代码替换底图。
2. **单人经典 5 轮 360° 图寻游玩页（`web/index.html`）**：
   - 开局页：展示游戏标题、当前题库可用点数、计时选项（默认不限时 / 可选 60 秒限时）、历史本地最高分（`localStorage`），以及「开始探索」按钮。
   - 题库不足 5 题时的降级：自动按当前可用题数开局（例如 `N < 5` 时显示「当前题库共 N 题，本局共 N 轮」），不阻塞初期试玩；题库 `>= 5` 题时每局不重复随机抽取 5 题。
   - 360° 全景视口：纯 WebGL 等距柱状全景渲染器，支持鼠标/触屏 360° 无限环顾、惯性阻尼、滚轮缩放 FOV、按每题 `minPitchDeg`/`maxPitchDeg` 自动限制俯仰角避免黑边、顶部与真实大地图对齐的指南针条（读取每题 `northOffsetDeg`）。
   - 右下角可交互海特洛大地图：默认收起为小窗，鼠标移入或点击展开，支持“锁定大图”按钮、滚轮以鼠标指针为中心无极缩放、鼠标拖拽平移、点击插旗与重新选点、点击「确认猜测」提交；初始视野默认聚焦海特洛主城区而非大片空白海域。
   - 单轮结算视图：地图展开，同时绘制「猜测点」与「真实点」标旗及连线，自动缩放居中框住两点，显示换算距离（归一化地图比例/估算米数）、本轮得分（0～5000）、进度条动画、以及该点位的地区名称与简短线索说明；点击「下一轮」进入下题。
   - 终局总览页：汇总 5 轮总分（满分 `5000 × 轮数`）、评级（S/A/B/C/D）、在全城大地图上同时画出全部轮次的猜测连线与轮次编号、逐轮明细表、以及「一键复制战绩」和「再来一局」。
   - 基础版权免责声明：页脚/开局页角落注明《异环》相关美术与地图素材归属完美世界 / Hotta Studio，本项目为非商用粉丝同人作品。
3. **本地点位录入与正北校准工作台（`web/editor.html` + `tools/dev_server.py`）**：
   - 扫描 `assets/panoramas/` 下已拼好的全景图列表（或输入全景图 ID），实时预览 360° 全景；
   - 点击「把当前镜头朝向设为正北（N）」即可 3 秒计算并预览校准后的 `northOffsetDeg`；
   - 在带路名海特洛大地图上点击标注拍摄点精确归一化坐标 `(x, y)`（范围 `[0, 1]`，与底图分辨率解耦，换更清晰底图时点位不偏移！）；
   - 填写地点名称、所属街区、可选文字提示与难度标签；
   - 支持直接点击「保存到本地题库」写入 `data/spots.json`（由 `tools/dev_server.py` 提供的本地开发 API 完成，支持新增、编辑与删除），并附带「导出 JSON」按钮方便备份。
4. **可重复使用的本地资产流水线脚本（`tools/`）**：
   - `tools/stitch_pano.py`（已验证）：一键自动裁掉拍立得相框与 UID、CLAHE 逆光增强、360° 闭环拼接并导出 4K WebP 与 `.json` 元数据。
   - `tools/build_labeled_map.py`：从实机录屏 + 基准底图生成干净的生产级海特洛带标注大地图 `assets/map/hethereau_map.webp` 与尺寸元数据 `assets/map/map_meta.json`。

### Non-Goals（V1 明确不做，留待后续版本）
- 不做后端服务器、用户登录注册、云端数据库、全球排行榜。
- 不做多人实时联机（好友房 / 1v1 扣血对决）与每日种子挑战（V2 再做）。
- 不做在线用户自由上传图片与审核后台（「角色雷霆抓拍」先在数据结构中预留 `mediaType` 和 `tags` 扩展字段，V2 接对象存储与审核队列后再开放）。
- 不做移动端原生 App 或微信小程序打包（V1 保证 PC 桌面端极致手感，移动端浏览器保持基础可用与触控拖拽兼容）。

### Anti-Goals（避坑底线）
- 绝不依赖任何外部海外 CDN（Three.js / Leaflet / Google Fonts 等），防止国内玩家打开白屏或卡死。
- 绝不在题库中写死绝对像素坐标（必须用 `[0, 1]` 归一化坐标），防止后续更新高清底图或开放薄暮区时所有历史题目坐标报废。
- 绝不向公开页面暴露原始录屏或游戏截图里的个人 UID 水印。

---

## 3. 架构方案对比与最终选型

### 备选方案
1. **方案 A：零构建原生纯静态（HTML + ES Modules + 纯 WebGL 全景 + 自研 Canvas 2D 地图）**
   - 零 `npm` 依赖、零构建打包、零外部 CDN，直接沿用已验证的纯 WebGL 全景着色器；前端按功能拆分为干净的原生 ES Modules；本地由轻量的 Python `tools/dev_server.py` 同时提供静态预览和录题写盘 API，部署线上时直接上传 `web/`、`assets/`、`data/` 即为 100% 纯静态网站。
2. **方案 B：Vite + React + TypeScript 纯静态构建**
   - 组件化与中后期叠加多人联机/社区画廊等重状态页面更省心，但需要维护 Node 构建链与第三方包，起步较重。

### 选定方案：**方案 A（零构建原生纯静态）**
- **静态托管根目录约定（我方裁定）**：将 `index.html` 与 `editor.html` 放在项目根目录，静态资源放在同级 `assets/`、`data/`、`web/css/`、`web/js/` 下，所有引用统一使用**无前导斜杠的相对路径**（如 `assets/panoramas/test_overpass.webp`、`data/spots.json`）。这样部署到 GitHub Pages 子路径（`/nte-tuxun/`）、Cloudflare Pages 或本地服务时，无需任何构建重写即可直接访问。

---

## 4. 关键技术与数据设计

### 4.1 仓库目录结构（`D:\hn的代码仓库\nte-tuxun`）
```text
nte-tuxun/
├── index.html                      # 单人 5 轮正式游玩页（纯静态发布入口）
├── editor.html                     # 本地录题与正北校准工作台
├── assets/
│   ├── map/
│   │   ├── hethereau_map.webp      # 融合路名与图标后的生产级海特洛大地图
│   │   └── map_meta.json           # 底图尺寸、默认城区聚焦框、比例尺换算
│   ├── panoramas/
│   │   ├── test_overpass.webp      # 360° 成品全景图
│   │   └── test_overpass.json      # 拼接元数据（有效俯仰角等）
│   └── raw/                        # 原始游戏截图（.gitignore 忽略）
├── data/
│   └── spots.json                  # 静态题库（游玩页只读；本地编辑器可读写）
├── tools/
│   ├── stitch_pano.py              # 360° 自动裁边拼接脚本
│   ├── build_labeled_map.py        # 录屏+底图融合导出生产大地图脚本（CLI 参数接收视频与基准底图）
│   └── dev_server.py               # 本地静态服 + 仅限 127.0.0.1 的录题保存 API
└── web/
    ├── css/
    │   └── style.css               # 深色超自然都市霓虹风样式
    └── js/
        ├── pano-viewer.js          # 可复用 WebGL 360° 全景组件（支持 northOffsetDeg）
        ├── map-canvas.js           # 自研高清 Canvas 2D 海特洛互动地图（缩放/平移/插旗/连线）
        ├── scoring.js              # 归一化距离计算与 0~5000 指数衰减计分纯函数
        ├── game.js                 # 单人 5 轮状态机、计时器、结算与 localStorage 记录
        └── editor.js               # 本地录题工作台逻辑
```

### 4.2 题库数据结构（`data/spots.json`）
```json
{
  "version": 1,
  "mapId": "hethereau_v1",
  "spots": [
    {
      "id": "spot_overpass_01",
      "title": "高架桥夕阳弯道",
      "district": "米格尔区",
      "mediaType": "pano360",
      "image": "assets/panoramas/test_overpass.webp",
      "x": 0.4821,
      "y": 0.5134,
      "northOffsetDeg": 115.0,
      "minPitchDeg": -21.8,
      "maxPitchDeg": 19.9,
      "hint": "留意远处雪山和红白 SALE 招牌",
      "difficulty": "normal",
      "tags": ["高架桥", "夕阳"]
    }
  ]
}
```
- **坐标约定**：`x, y ∈ [0, 1]` 表示点位在 `hethereau_map.webp` 中的归一化比例位置（左上角 `(0, 0)`，右下角 `(1, 1)`）。
- **指南针约定**：`northOffsetDeg` 表示全景图中真实正北（N）对应的原始 `yaw` 角度；游玩页顶部指南针显示 `((currentYaw - northOffsetDeg) % 360 + 360) % 360`，保证 0° 严格指向大地图正上方。
- **静态部署路径约定**：前端统一以项目根目录为基准解析无前导斜杠的相对路径（如 `data/spots.json`、`assets/panoramas/...`、`assets/map/hethereau_map.webp`），保证直接发布到 GitHub Pages 子路径（`/nte-tuxun/`）或根目录时零 404。

### 4.3 计分公式（`web/js/scoring.js`）
- 设猜测点 `(gx, gy)` 与真实点 `(tx, ty)` 在归一化地图坐标中的欧氏距离（按底图宽高比校正为等比距离）为 $d = \sqrt{((gx - tx) \cdot \frac{W}{S})^2 + ((gy - ty) \cdot \frac{H}{S})^2}$，其中 $S = \max(W, H)$。
- **完美满分阈值**：$d \le 0.008$（约对应主城区 25 米内的精准落点）直接判 **5000 分**。
- **指数衰减区间**：$d > 0.008$ 时，
  $$\text{score} = \operatorname{round}\left(5000 \cdot e^{-7.5 \cdot (d - 0.008)}\right)$$
  - 示例校准：偏差约 1% 地图宽 ≈ `4925` 分；偏差 5% ≈ `3650` 分；偏差 15% ≈ `1725` 分；偏差 40% ≈ `265` 分；偏差 70%+ 趋近 `0` 分。
- **显示距离**：以 `map_meta.json` 中的 `metersPerMapWidth`（默认取海特洛城区估算尺度，如 `3500` 米，可随时在 JSON 中微调）换算为人类易读的 `xx m` 或 `x.xx km`。

### 4.4 本地开发服务与安全边界（`tools/dev_server.py`）
- 仅监听 `127.0.0.1:8765`（不对外网暴露）。
- 提供静态文件服务（直接以项目根目录为网站根，访问 `/` 即 `index.html`，访问 `/editor.html` 即本地录题页）。
- 仅在本地开放三个 JSON 接口供 `editor.html` 使用：
  - `GET /api/panoramas`：扫描 `assets/panoramas/*.webp` 及同名 `.json` 元数据列表；
  - `GET /api/spots`：读取 `data/spots.json`；
  - `POST /api/spots`：校验 schema 与相对路径安全后原子写入 `data/spots.json`。
- 当项目被部署到纯静态托管（无 `/api/*`）时，`index.html` 完全不调用 `/api/*`，只读取静态 `data/spots.json`、`assets/map/map_meta.json` 与静态图片。

---

## 5. 地图资产生产管线与待验证要点
1. **地图资产生成（`tools/build_labeled_map.py`）**：将本次已验证通过的视频配准实验脚本正式沉淀入 `tools/build_labeled_map.py`（支持 `--video` 与 `--base-map` 参数，默认以用户录屏 `D:\录屏文件\2026-12-27 13-12-32.mp4` + 基准 `map-base.webp` 跑出首版资产），并完成三项优化：
   - 降低孤岛帧活跃阈值，把南侧「异象管理局」小岛也精准对齐纳入；
   - 收窄左侧/底部 UI 遮罩仅贴合真实按钮，减少边缘图标裁切，同时统一视频黑海与基准底图色阶；
   - 裁剪聚焦海特洛可玩区域导出 `assets/map/hethereau_map.webp`，自动生成 `assets/map/map_meta.json`（含 `width`、`height`、`defaultFocusBox` 城区默认视野框、`metersPerMapWidth`）。
2. **自动化与端到端验证**：为 `scoring.js` 编写边界单元测试；验证完整 5 轮游玩流程（含题库不足 5 题时的降级、60 秒限时到期自动判 0 分或提交已插旗位置、重开一局）以及 `editor.html` 录题保存流程。
