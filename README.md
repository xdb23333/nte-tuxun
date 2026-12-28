# 异环街溜子之战 · 海特洛市

面向《异环》（Neverness to Everness）**海特洛市**的 **360° 真全景街景图寻** 网页小游戏——纯静态、零外部 CDN 依赖，可直接部署到 GitHub Pages / Cloudflare Pages 在线游玩。

## 游戏特色

- **真 360° WebGL 全景自由观察**：支持 360° 水平拖拽环视、平滑俯仰与滚轮缩放，自带同步指北针（每道题均已按游戏内真实朝向校准正北方向），充分发挥 3D 开放世界的立体空间线索。
- **纯净高清海特洛大地图**：`4600×3674` 高分辨率 Canvas 2D 可缩放交互底图，已清理任务图标、鼠标指针与杂项标记，保留地标与路名。
- **45 道实拍 360° 全景题库（四档难度）**：
  - 简单 (`easy`)：15 题 —— 标志性建筑、路牌、广场与开阔观景位
  - 普通 (`normal`)：13 题 —— 街区路口、公园、滨海路段与特色商铺
  - 困难 (`hard`)：10 题 —— 居民区角落、无路牌巷道与局部街景
  - 整人 (`troll`)：7 题 —— 一线天建筑夹缝、室内餐馆、山洞死角与极窄后巷
- **单人 5 轮挑战 & 战绩分享**：支持全题库随机或按难度筛选 5 轮对局，实时距离算分与结果复盘。
- **本地题目编辑器 (`editor.html`)**：内置本地出题与标点校准工具（含二次确认防误触），配合 Python 工具链可实现录屏抽帧、去鼠标、360° 拼接与地图自动定位入库。

## 在线部署（纯静态）

仓库根目录的 `index.html` 与 `data/spots.json`、`assets/` 均为 100% 相对路径纯静态资源，无需任何后端服务或构建步骤：

- **GitHub Pages**：在仓库 `Settings -> Pages` 中选择 `Deploy from a branch`，分支选 `main`、目录选 `/ (root)` 保存即可发布。
- **Cloudflare Pages**：连接仓库后构建命令留空、输出目录填 `.` 即可零配置上线。

## 本地运行与开发

```powershell
# 1. 启动本地开发与出题服务（默认监听 http://127.0.0.1:8765/）
.\.venv\Scripts\python.exe tools\dev_server.py
```

- 游玩页：`http://127.0.0.1:8765/`
- 本地出题 / 校准页：`http://127.0.0.1:8765/editor.html`

### 自动化校验

```powershell
# 后端校验与安全测试
.\.venv\Scripts\python.exe -m unittest tests/test_dev_server.py -v

# 前端算分逻辑测试
node --test tests/test_scoring.mjs
```

## 目录结构

```text
.
├── index.html              # 纯静态玩家入口页
├── editor.html             # 本地题库编辑与坐标校准工具页
├── data/
│   └── spots.json          # 题库配置（坐标、正北偏角、俯仰范围、提示与难度）
├── assets/
│   ├── map/                # 海特洛纯净大地图 WebP 与元数据
│   └── panoramas/          # 4096×2048 360° 全景图 WebP 及对应元数据 JSON
├── web/
│   ├── css/style.css       # 响应式界面样式
│   └── js/                 # WebGL 全景查看器、Canvas 地图、计分与对局逻辑
├── tools/                  # 录屏自动抽帧、去鼠标、360° 拼接、地图自动定位与本地服务
└── tests/                  # Python & Node 自动化测试
```

## 免责声明

本项目为粉丝自制的非商业同人开源小游戏，游戏内场景截图、地名及相关美术素材版权均归完美世界 / Hotta Studio《异环》（Neverness to Everness）官方所有。
