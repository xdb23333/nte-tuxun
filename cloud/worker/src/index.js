/**
 * Cloudflare Workers + Chunked D1 玩家投稿收集后端
 * 《异环街溜子之战·海特洛市》(GPL-3.0)
 *
 * 纯 D1 分片存图架构：无需开通 R2、无需绑信用卡，5 GB 免费额度可容纳 2000+ 条投稿。
 *
 * Endpoints:
 *   GET    /v1/health                  - 健康检查
 *   POST   /v1/submissions             - 接收前端投稿（4~18 帧抽帧图 + 大地图截图）
 *   POST   /v1/feedback                - 接收单题玩家吐槽/反馈（按题聚合统计劣质题）
 *   GET    /v1/admin/submissions       - (Bearer ADMIN_TOKEN) 查看待审投稿列表（支持 ?blind=1）
 *   GET    /v1/admin/submissions/:id   - (Bearer ADMIN_TOKEN) 拉取单条投稿元数据与全部分片图片
 *   DELETE /v1/admin/submissions/:id   - (Bearer ADMIN_TOKEN) 删除已拉取投稿，回收 D1 存储空间
 *   GET    /v1/admin/feedback          - (Bearer ADMIN_TOKEN) 按吐槽数降序拉取单题反馈排行榜
 *   DELETE /v1/admin/feedback/:spotId  - (Bearer ADMIN_TOKEN) 修复或下架题目后清空该题吐槽记录
 */

const DATA_URL_PREFIX_RE = /^data:image\/(jpeg|jpg|png|webp);base64,/i;
const BASE64_BODY_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const SAFE_SPOT_ID_RE = /^[a-zA-Z0-9_-]{2,64}$/;
const ALLOWED_DIFFS = new Set(["easy", "normal", "hard", "troll"]);
const ALLOWED_TIERS = new Set(["standard", "hd", "4k"]);
const ALLOWED_SOURCES = new Set(["video", "images"]);
const ALLOWED_FEEDBACK_CATEGORIES = new Set([
  "coord_wrong",
  "pano_glitch",
  "diff_wrong",
  "hint_issue",
  "other",
]);

function getNumEnv(env, key, fallback) {
  const n = Number(env && env[key]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function buildCorsHeaders(request, env) {
  const rawAllowed = String((env && env.ALLOWED_ORIGINS) || "").trim();
  const origin = request.headers.get("Origin") || "";
  let allowOrigin = "*";
  if (rawAllowed && rawAllowed !== "*") {
    const allowedList = rawAllowed
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (origin && allowedList.includes(origin)) {
      allowOrigin = origin;
    } else if (allowedList.length > 0) {
      allowOrigin = allowedList[0];
    }
  }
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function isOriginAllowed(request, env) {
  const rawAllowed = String((env && env.ALLOWED_ORIGINS) || "").trim();
  if (!rawAllowed || rawAllowed === "*") return true;
  const origin = request.headers.get("Origin");
  if (!origin) return true; // non-browser CLI / admin curl
  const allowedList = rawAllowed
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return allowedList.includes(origin);
}

function jsonResp(obj, status = 200, corsHeaders = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...corsHeaders,
    },
  });
}

function timingSafeEqual(a, b) {
  const sa = String(a || "");
  const sb = String(b || "");
  const len = Math.max(sa.length, sb.length);
  let diff = sa.length ^ sb.length;
  for (let i = 0; i < len; i += 1) {
    diff |= (sa.charCodeAt(i) || 0) ^ (sb.charCodeAt(i) || 0);
  }
  return diff === 0;
}

function checkAdminAuth(request, env) {
  const token = String((env && env.ADMIN_TOKEN) || "").trim();
  if (!token) return false;
  const header = request.headers.get("Authorization") || "";
  if (!header.startsWith("Bearer ")) return false;
  return timingSafeEqual(header.slice(7).trim(), token);
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function isSafeHttpsUrl(url) {
  if (!url) return true;
  if (typeof url !== "string" || url.length > 300) return false;
  if (!url.startsWith("https://")) return false;
  if (/[\s\x00-\x1f\x7f]/.test(url)) return false;
  return true;
}

/**
 * 轻量验证 Data URL：检查合法 Base64、估算解码体积，并只解码前 12 字节核对 JPEG/PNG/WebP 魔法头。
 * 避免对几 MB Base64 全量解码，把 Worker CPU 耗时压到 < 1ms。
 */
export function validateImageDataUrl(dataUrl, maxBytes) {
  if (typeof dataUrl !== "string" || !dataUrl.trim()) {
    return { ok: false, error: "图片数据为空" };
  }
  const clean = dataUrl.trim();
  const match = DATA_URL_PREFIX_RE.exec(clean);
  if (!match) {
    return { ok: false, error: "仅支持 JPEG / PNG / WebP 格式的 Base64 图片" };
  }
  const declaredFmt = match[1].toLowerCase();
  const body = clean.slice(match[0].length).replace(/\s+/g, "");
  if (body.length < 32 || body.length % 4 !== 0 || !BASE64_BODY_RE.test(body)) {
    return { ok: false, error: "Base64 图片编码不合法" };
  }

  let pad = 0;
  if (body.endsWith("==")) pad = 2;
  else if (body.endsWith("=")) pad = 1;
  const decodedBytes = Math.floor((body.length * 3) / 4) - pad;
  if (decodedBytes < 64 || decodedBytes > maxBytes) {
    return {
      ok: false,
      error: `单张图片体积超出限制（${Math.round(decodedBytes / 1024)} KB，上限 ${Math.round(maxBytes / 1024)} KB）`,
    };
  }

  // Decode only the first 16 base64 chars (= 12 bytes) to verify binary magic header
  let headBytes;
  try {
    const bin = atob(body.slice(0, 16));
    headBytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      headBytes[i] = bin.charCodeAt(i);
    }
  } catch (_) {
    return { ok: false, error: "Base64 图片头解码失败" };
  }

  let ext = null;
  if (headBytes.length >= 3 && headBytes[0] === 0xff && headBytes[1] === 0xd8 && headBytes[2] === 0xff) {
    ext = "jpg";
  } else if (
    headBytes.length >= 8 &&
    headBytes[0] === 0x89 &&
    headBytes[1] === 0x50 &&
    headBytes[2] === 0x4e &&
    headBytes[3] === 0x47 &&
    headBytes[4] === 0x0d &&
    headBytes[5] === 0x0a &&
    headBytes[6] === 0x1a &&
    headBytes[7] === 0x0a
  ) {
    ext = "png";
  } else if (
    headBytes.length >= 12 &&
    headBytes[0] === 0x52 &&
    headBytes[1] === 0x49 &&
    headBytes[2] === 0x46 &&
    headBytes[3] === 0x46 &&
    headBytes[8] === 0x57 &&
    headBytes[9] === 0x45 &&
    headBytes[10] === 0x42 &&
    headBytes[11] === 0x50
  ) {
    ext = "webp";
  }

  if (!ext) {
    return { ok: false, error: `图片文件头与 ${declaredFmt} 格式不匹配` };
  }

  const normalizedDataUrl = `data:image/${ext === "jpg" ? "jpeg" : ext};base64,${body}`;
  return { ok: true, ext, sizeBytes: decodedBytes, dataUrl: normalizedDataUrl };
}

export function validateSubmissionPayload(payload, limits = {}) {
  const maxFrameBytes = limits.maxFrameBytes || 409600;
  const maxMapBytes = limits.maxMapBytes || 696320;
  const maxTotalBytes = limits.maxTotalBytes || 4718592;

  const errors = [];
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, errors: ["投稿请求体必须是 JSON 对象"] };
  }

  const mode = String(payload.mode || "new").trim();
  if (mode !== "new" && mode !== "remake") {
    errors.push("mode 必须是 new 或 remake");
  }

  const remakeSpotId = String(payload.remakeSpotId || "").trim();
  if (mode === "remake") {
    if (!SAFE_SPOT_ID_RE.test(remakeSpotId)) {
      errors.push("4K 重拍模式必须提供合法的原题 ID (remakeSpotId)");
    }
  } else if (remakeSpotId && !SAFE_SPOT_ID_RE.test(remakeSpotId)) {
    errors.push("remakeSpotId 格式不合法");
  }

  const author = String(payload.author || "").trim();
  if (!author || author.length > 40) {
    errors.push("请填写 1～40 字以内的 B站昵称或署名");
  }

  const authorUrl = String(payload.authorUrl || "").trim();
  if (authorUrl && !isSafeHttpsUrl(authorUrl)) {
    errors.push("主页链接必须以 https:// 开头且不含空白或控制字符");
  }

  const difficulty = String(payload.difficulty || "normal").trim();
  if (!ALLOWED_DIFFS.has(difficulty)) {
    errors.push("difficulty 必须是 easy / normal / hard / troll");
  }

  const qualityTier = String(payload.qualityTier || "standard").trim();
  if (!ALLOWED_TIERS.has(qualityTier)) {
    errors.push("qualityTier 必须是 standard / hd / 4k");
  }

  const sourceType = String(payload.sourceType || "video").trim();
  if (!ALLOWED_SOURCES.has(sourceType)) {
    errors.push("sourceType 必须是 video 或 images");
  }

  const spotTitle = String(payload.spotTitle || "").trim();
  if (spotTitle.length > 60) {
    errors.push("点位标题不能超过 60 字");
  }

  const note = String(payload.note || "").trim();
  if (note.length > 240) {
    errors.push("备注说明不能超过 240 字");
  }

  const uidMasked = payload.uidMasked === undefined ? true : Boolean(payload.uidMasked);
  const blindReview = payload.blindReview === undefined ? true : Boolean(payload.blindReview);

  const rawFrames = Array.isArray(payload.frames) ? payload.frames : [];
  if (rawFrames.length < 4 || rawFrames.length > 18) {
    errors.push("云端投稿全景素材需在 4～18 帧之间（推荐 12～14 帧）");
  }

  const frames = [];
  let totalBytes = 0;
  if (rawFrames.length >= 4 && rawFrames.length <= 18) {
    for (let i = 0; i < rawFrames.length; i += 1) {
      const res = validateImageDataUrl(rawFrames[i], maxFrameBytes);
      if (!res.ok) {
        errors.push(`frames[${i + 1}]: ${res.error}`);
        if (errors.length >= 6) break;
      } else {
        frames.push({ seq: i + 1, ...res });
        totalBytes += res.sizeBytes;
      }
    }
  }

  let mapFile = null;
  if (payload.mapShot) {
    const mRes = validateImageDataUrl(payload.mapShot, maxMapBytes);
    if (!mRes.ok) {
      errors.push(`位置截图 mapShot: ${mRes.error}`);
    } else {
      mapFile = mRes;
      totalBytes += mRes.sizeBytes;
    }
  } else if (mode === "new") {
    errors.push("投稿新点位必须上传 1 张包含黄色箭头的大地图位置截图");
  }

  if (totalBytes > maxTotalBytes) {
    errors.push(
      `单次投稿总大小超限（${(totalBytes / (1024 * 1024)).toFixed(2)} MB，上限 ${(maxTotalBytes / (1024 * 1024)).toFixed(1)} MB）`,
    );
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    clean: {
      mode,
      remakeSpotId: remakeSpotId || null,
      author,
      authorUrl: authorUrl || null,
      difficulty,
      qualityTier,
      sourceType,
      uidMasked,
      blindReview,
      spotTitle,
      note,
      frames,
      mapFile,
      totalBytes,
      totalKB: Math.round((totalBytes / 1024) * 10) / 10,
    },
  };
}

function generateSubmissionId(now = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  const stamp =
    `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}_` +
    `${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  const rand = new Uint8Array(3);
  crypto.getRandomValues(rand);
  const hex = [...rand].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `sub_${stamp}_${hex}`;
}

async function handleSubmit(request, env, corsHeaders) {
  if (!isOriginAllowed(request, env)) {
    return jsonResp({ ok: false, error: "当前来源未在允许投稿白名单内" }, 403, corsHeaders);
  }

  const maxTotalBytes = getNumEnv(env, "MAX_TOTAL_BYTES", 4718592);
  const maxBodyBytes = Math.ceil(maxTotalBytes * 1.45) + 128 * 1024;
  const contentLength = Number(request.headers.get("Content-Length") || 0);
  if (contentLength > maxBodyBytes) {
    return jsonResp({ ok: false, error: "请求体过大，请控制在 4.5 MB 图片总量以内" }, 413, corsHeaders);
  }

  let bodyText;
  try {
    bodyText = await request.text();
  } catch (_) {
    return jsonResp({ ok: false, error: "读取投稿请求失败" }, 400, corsHeaders);
  }
  if (bodyText.length > maxBodyBytes) {
    return jsonResp({ ok: false, error: "请求体过大，请控制在 4.5 MB 图片总量以内" }, 413, corsHeaders);
  }

  let payload;
  try {
    payload = JSON.parse(bodyText);
  } catch (_) {
    return jsonResp({ ok: false, error: "投稿内容不是合法 JSON" }, 400, corsHeaders);
  }

  const maxFrameBytes = getNumEnv(env, "MAX_FRAME_BYTES", 409600);
  const maxMapBytes = getNumEnv(env, "MAX_MAP_BYTES", 696320);
  const check = validateSubmissionPayload(payload, { maxFrameBytes, maxMapBytes, maxTotalBytes });
  if (!check.ok) {
    return jsonResp({ ok: false, error: check.errors[0], errors: check.errors }, 400, corsHeaders);
  }

  // Rate-limit using salted SHA-256 of client IP (plaintext IP is never persisted)
  const clientIp =
    request.headers.get("CF-Connecting-IP") ||
    request.headers.get("X-Forwarded-For") ||
    "unknown";
  const ipSalt = String((env && env.IP_SALT) || "nte-tuxun-default-salt");
  const ipHash = (await sha256Hex(`${ipSalt}:${clientIp}`)).slice(0, 32);

  const nowTs = Math.floor(Date.now() / 1000);
  const maxPerHour = getNumEnv(env, "MAX_SUBMISSIONS_PER_HOUR", 3);
  const maxPerDay = getNumEnv(env, "MAX_SUBMISSIONS_PER_DAY", 10);

  const hourRow = await env.DB.prepare(
    "SELECT COUNT(*) AS cnt FROM rate_limits WHERE ip_hash = ? AND created_ts >= ?",
  )
    .bind(ipHash, nowTs - 3600)
    .first();
  if ((hourRow && Number(hourRow.cnt)) >= maxPerHour) {
    return jsonResp(
      { ok: false, error: `投稿太频繁啦，每小时最多提交 ${maxPerHour} 条，请稍后再试～` },
      429,
      corsHeaders,
    );
  }

  const dayRow = await env.DB.prepare(
    "SELECT COUNT(*) AS cnt FROM rate_limits WHERE ip_hash = ? AND created_ts >= ?",
  )
    .bind(ipHash, nowTs - 86400)
    .first();
  if ((dayRow && Number(dayRow.cnt)) >= maxPerDay) {
    return jsonResp(
      { ok: false, error: `今日投稿次数已达上限（${maxPerDay} 条/天），非常感谢热情投喂！` },
      429,
      corsHeaders,
    );
  }

  const nowDate = new Date();
  const subId = generateSubmissionId(nowDate);
  const createdAt = nowDate.toISOString();
  const c = check.clean;

  const stmts = [
    env.DB.prepare(
      `INSERT INTO submissions (
        id, created_at, created_ts, status, mode, remake_spot_id,
        author, author_url, difficulty, quality_tier, source_type,
        uid_masked, blind_review, spot_title, note, frame_count, has_map_shot, total_kb, ip_hash
      ) VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      subId,
      createdAt,
      nowTs,
      c.mode,
      c.remakeSpotId,
      c.author,
      c.authorUrl,
      c.difficulty,
      c.qualityTier,
      c.sourceType,
      c.uidMasked ? 1 : 0,
      c.blindReview ? 1 : 0,
      c.spotTitle,
      c.note,
      c.frames.length,
      c.mapFile ? 1 : 0,
      c.totalKB,
      ipHash,
    ),
  ];

  for (const f of c.frames) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO submission_files (submission_id, kind, seq, ext, data_url, size_bytes)
         VALUES (?, 'frame', ?, ?, ?, ?)`,
      ).bind(subId, f.seq, f.ext, f.dataUrl, f.sizeBytes),
    );
  }

  if (c.mapFile) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO submission_files (submission_id, kind, seq, ext, data_url, size_bytes)
         VALUES (?, 'map', 0, ?, ?, ?)`,
      ).bind(subId, c.mapFile.ext, c.mapFile.dataUrl, c.mapFile.sizeBytes),
    );
  }

  stmts.push(
    env.DB.prepare("INSERT INTO rate_limits (ip_hash, created_ts) VALUES (?, ?)").bind(ipHash, nowTs),
  );

  await env.DB.batch(stmts);

  return jsonResp(
    {
      ok: true,
      id: subId,
      status: "pending",
      frameCount: c.frames.length,
      totalKB: c.totalKB,
      blindReview: c.blindReview,
    },
    201,
    corsHeaders,
  );
}

async function handleAdminList(request, env, corsHeaders) {
  if (!checkAdminAuth(request, env)) {
    return jsonResp({ ok: false, error: "Unauthorized" }, 401, corsHeaders);
  }
  const url = new URL(request.url);
  const blind = url.searchParams.get("blind") === "1";
  const status = url.searchParams.get("status") || "pending";

  const stmt =
    status === "all"
      ? env.DB.prepare(
          `SELECT id, created_at, status, mode, remake_spot_id, author, author_url,
                  difficulty, quality_tier, source_type, uid_masked, blind_review,
                  spot_title, note, frame_count, has_map_shot, total_kb
           FROM submissions ORDER BY created_ts DESC LIMIT 100`,
        )
      : env.DB.prepare(
          `SELECT id, created_at, status, mode, remake_spot_id, author, author_url,
                  difficulty, quality_tier, source_type, uid_masked, blind_review,
                  spot_title, note, frame_count, has_map_shot, total_kb
           FROM submissions WHERE status = ? ORDER BY created_ts DESC LIMIT 100`,
        ).bind(status);

  const res = await stmt.all();
  const rows = (res && res.results) || [];
  const submissions = rows.map((r) => ({
    id: r.id,
    createdAt: r.created_at,
    status: r.status,
    mode: r.mode,
    remakeSpotId: blind ? null : r.remake_spot_id || null,
    author: r.author,
    authorUrl: r.author_url || null,
    difficulty: r.difficulty,
    qualityTier: r.quality_tier,
    sourceType: r.source_type,
    uidMasked: Boolean(r.uid_masked),
    blindReview: Boolean(r.blind_review),
    spotTitle: blind ? "" : r.spot_title || "",
    note: blind ? "[盲审模式已隐藏备注]" : r.note || "",
    frameCount: Number(r.frame_count) || 0,
    hasMapShot: Boolean(r.has_map_shot),
    totalKB: Number(r.total_kb) || 0,
  }));

  return jsonResp({ ok: true, count: submissions.length, submissions }, 200, corsHeaders);
}

async function handleAdminGetOne(request, env, subId, corsHeaders) {
  if (!checkAdminAuth(request, env)) {
    return jsonResp({ ok: false, error: "Unauthorized" }, 401, corsHeaders);
  }
  if (!SAFE_SPOT_ID_RE.test(subId)) {
    return jsonResp({ ok: false, error: "Invalid submission id" }, 400, corsHeaders);
  }

  const row = await env.DB.prepare(
    `SELECT id, created_at, status, mode, remake_spot_id, author, author_url,
            difficulty, quality_tier, source_type, uid_masked, blind_review,
            spot_title, note, frame_count, has_map_shot, total_kb
     FROM submissions WHERE id = ?`,
  )
    .bind(subId)
    .first();

  if (!row) {
    return jsonResp({ ok: false, error: "Submission not found" }, 404, corsHeaders);
  }

  const filesRes = await env.DB.prepare(
    `SELECT kind, seq, ext, data_url, size_bytes
     FROM submission_files WHERE submission_id = ?
     ORDER BY kind ASC, seq ASC`,
  )
    .bind(subId)
    .all();

  const files = ((filesRes && filesRes.results) || []).map((f) => ({
    kind: f.kind,
    seq: Number(f.seq),
    ext: f.ext,
    dataUrl: f.data_url,
    sizeBytes: Number(f.size_bytes),
  }));

  return jsonResp(
    {
      ok: true,
      submission: {
        id: row.id,
        createdAt: row.created_at,
        status: row.status,
        mode: row.mode,
        remakeSpotId: row.remake_spot_id || null,
        author: row.author,
        authorUrl: row.author_url || null,
        difficulty: row.difficulty,
        qualityTier: row.quality_tier,
        sourceType: row.source_type,
        uidMasked: Boolean(row.uid_masked),
        blindReview: Boolean(row.blind_review),
        spotTitle: row.spot_title || "",
        note: row.note || "",
        frameCount: Number(row.frame_count) || 0,
        hasMapShot: Boolean(row.has_map_shot),
        totalKB: Number(row.total_kb) || 0,
      },
      files,
    },
    200,
    corsHeaders,
  );
}

async function handleAdminDelete(request, env, subId, corsHeaders) {
  if (!checkAdminAuth(request, env)) {
    return jsonResp({ ok: false, error: "Unauthorized" }, 401, corsHeaders);
  }
  if (!SAFE_SPOT_ID_RE.test(subId)) {
    return jsonResp({ ok: false, error: "Invalid submission id" }, 400, corsHeaders);
  }

  await env.DB.batch([
    env.DB.prepare("DELETE FROM submission_files WHERE submission_id = ?").bind(subId),
    env.DB.prepare("DELETE FROM submissions WHERE id = ?").bind(subId),
  ]);

  return jsonResp({ ok: true, deleted: subId }, 200, corsHeaders);
}

export function validateFeedbackPayload(payload) {
  const errors = [];
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, errors: ["反馈请求体必须是 JSON 对象"] };
  }
  const spotId = String(payload.spotId || "").trim();
  if (!SAFE_SPOT_ID_RE.test(spotId)) {
    errors.push("spotId 格式不合法");
  }
  const category = String(payload.category || "other").trim();
  if (!ALLOWED_FEEDBACK_CATEGORIES.has(category)) {
    errors.push("反馈分类不合法");
  }
  const comment = String(payload.comment || "").trim();
  if (comment.length > 160) {
    errors.push("吐槽说明不能超过 160 字");
  }
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, clean: { spotId, category, comment } };
}

async function handlePostFeedback(request, env, corsHeaders) {
  if (!isOriginAllowed(request, env)) {
    return jsonResp({ ok: false, error: "当前来源未在允许白名单内" }, 403, corsHeaders);
  }
  let bodyText;
  try {
    bodyText = await request.text();
  } catch (_) {
    return jsonResp({ ok: false, error: "读取反馈内容失败" }, 400, corsHeaders);
  }
  if (bodyText.length > 4096) {
    return jsonResp({ ok: false, error: "反馈内容过长" }, 413, corsHeaders);
  }
  let payload;
  try {
    payload = JSON.parse(bodyText);
  } catch (_) {
    return jsonResp({ ok: false, error: "反馈内容不是合法 JSON" }, 400, corsHeaders);
  }

  const check = validateFeedbackPayload(payload);
  if (!check.ok) {
    return jsonResp({ ok: false, error: check.errors[0], errors: check.errors }, 400, corsHeaders);
  }

  const clientIp =
    request.headers.get("CF-Connecting-IP") ||
    request.headers.get("X-Forwarded-For") ||
    "unknown";
  const ipSalt = String((env && env.IP_SALT) || "nte-tuxun-default-salt");
  const ipHash = (await sha256Hex(`${ipSalt}:${clientIp}`)).slice(0, 32);
  const nowTs = Math.floor(Date.now() / 1000);

  const dupRow = await env.DB.prepare(
    "SELECT COUNT(*) AS cnt FROM spot_feedback WHERE ip_hash = ? AND spot_id = ? AND created_ts >= ?",
  )
    .bind(ipHash, check.clean.spotId, nowTs - 600)
    .first();
  if ((dupRow && Number(dupRow.cnt)) >= 1) {
    return jsonResp(
      { ok: false, error: "你刚刚已经反馈过这道题啦，作者收到后会尽快查看～" },
      429,
      corsHeaders,
    );
  }

  const hourRow = await env.DB.prepare(
    "SELECT COUNT(*) AS cnt FROM spot_feedback WHERE ip_hash = ? AND created_ts >= ?",
  )
    .bind(ipHash, nowTs - 3600)
    .first();
  if ((hourRow && Number(hourRow.cnt)) >= 20) {
    return jsonResp(
      { ok: false, error: "反馈太频繁啦，请稍后再试～" },
      429,
      corsHeaders,
    );
  }

  const createdAt = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO spot_feedback (spot_id, category, comment, created_at, created_ts, ip_hash)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
    .bind(check.clean.spotId, check.clean.category, check.clean.comment, createdAt, nowTs, ipHash)
    .run();

  return jsonResp(
    { ok: true, spotId: check.clean.spotId, category: check.clean.category, createdAt },
    201,
    corsHeaders,
  );
}

async function handleAdminFeedbackList(request, env, corsHeaders) {
  if (!checkAdminAuth(request, env)) {
    return jsonResp({ ok: false, error: "Unauthorized" }, 401, corsHeaders);
  }
  const res = await env.DB.prepare(
    `SELECT id, spot_id, category, comment, created_at, created_ts
     FROM spot_feedback ORDER BY created_ts DESC LIMIT 1000`,
  ).all();
  const rows = (res && res.results) || [];

  const bySpot = new Map();
  for (const r of rows) {
    let entry = bySpot.get(r.spot_id);
    if (!entry) {
      entry = {
        spotId: r.spot_id,
        totalCount: 0,
        byCategory: {},
        latestAt: r.created_at,
        latestTs: Number(r.created_ts) || 0,
        recentComments: [],
      };
      bySpot.set(r.spot_id, entry);
    }
    entry.totalCount += 1;
    entry.byCategory[r.category] = (entry.byCategory[r.category] || 0) + 1;
    if ((Number(r.created_ts) || 0) > entry.latestTs) {
      entry.latestTs = Number(r.created_ts) || 0;
      entry.latestAt = r.created_at;
    }
    if (r.comment && entry.recentComments.length < 5) {
      entry.recentComments.push({
        category: r.category,
        comment: r.comment,
        createdAt: r.created_at,
      });
    }
  }

  const summary = [...bySpot.values()]
    .sort((a, b) => b.totalCount - a.totalCount || b.latestTs - a.latestTs)
    .map(({ latestTs, ...rest }) => rest);

  return jsonResp(
    { ok: true, totalFeedback: rows.length, spotCount: summary.length, summary },
    200,
    corsHeaders,
  );
}

async function handleAdminFeedbackDelete(request, env, spotId, corsHeaders) {
  if (!checkAdminAuth(request, env)) {
    return jsonResp({ ok: false, error: "Unauthorized" }, 401, corsHeaders);
  }
  if (!SAFE_SPOT_ID_RE.test(spotId)) {
    return jsonResp({ ok: false, error: "Invalid spotId" }, 400, corsHeaders);
  }
  await env.DB.prepare("DELETE FROM spot_feedback WHERE spot_id = ?").bind(spotId).run();
  return jsonResp({ ok: true, clearedSpotId: spotId }, 200, corsHeaders);
}

const SAFE_DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

function isReasonableDailyDateKey(dateKey, nowMs = Date.now()) {
  if (!SAFE_DATE_KEY_RE.test(dateKey)) return false;
  const parsed = Date.parse(`${dateKey}T00:00:00+08:00`);
  if (!Number.isFinite(parsed)) return false;
  const diffDays = Math.abs(nowMs - parsed) / 86400000;
  return diffDays <= 2.5;
}

export function validateDailyScorePayload(payload, nowMs = Date.now()) {
  const errors = [];
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, errors: ["请求体必须是 JSON 对象"] };
  }
  const dateKey = String(payload.dateKey || "").trim();
  if (!isReasonableDailyDateKey(dateKey, nowMs)) {
    errors.push("dateKey 不合法或超出当日有效范围");
  }
  const maxScore = Math.round(Number(payload.maxScore ?? 25000));
  if (!Number.isFinite(maxScore) || maxScore < 5000 || maxScore > 50000) {
    errors.push("maxScore 超出合法范围");
  }
  const score = Math.round(Number(payload.score));
  if (!Number.isFinite(score) || score < 0 || score > maxScore) {
    errors.push("score 超出合法范围");
  }
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, clean: { dateKey, score, maxScore } };
}

async function queryDailyStats(env, dateKey, targetScore = null, selfIncluded = false) {
  const hasScore = Number.isFinite(targetScore);
  const row = hasScore
    ? await env.DB.prepare(
        `SELECT COUNT(*) AS total, AVG(score) AS avg_score,
                SUM(CASE WHEN score < ? THEN 1 ELSE 0 END) AS below_cnt,
                SUM(CASE WHEN score = ? THEN 1 ELSE 0 END) AS equal_cnt
         FROM daily_scores WHERE date_key = ?`,
      )
        .bind(targetScore, targetScore, dateKey)
        .first()
    : await env.DB.prepare(
        `SELECT COUNT(*) AS total, AVG(score) AS avg_score
         FROM daily_scores WHERE date_key = ?`,
      )
        .bind(dateKey)
        .first();

  const totalPlayers = Number(row && row.total) || 0;
  const avgScore = totalPlayers > 0 ? Math.round(Number(row.avg_score) || 0) : 0;
  let beatPercent = null;
  if (hasScore && totalPlayers > 0) {
    const belowCnt = Number(row.below_cnt) || 0;
    const equalCnt = Number(row.equal_cnt) || 0;
    if (selfIncluded) {
      if (totalPlayers <= 1) {
        beatPercent = 100;
      } else {
        const otherPlayers = totalPlayers - 1;
        const tiedOthers = Math.max(0, equalCnt - 1);
        beatPercent = Math.round(((belowCnt + tiedOthers * 0.5) / otherPlayers) * 1000) / 10;
      }
    } else {
      beatPercent = Math.round(((belowCnt + equalCnt * 0.5) / totalPlayers) * 1000) / 10;
    }
    beatPercent = Math.max(0, Math.min(100, beatPercent));
  }
  return { dateKey, totalPlayers, avgScore, beatPercent };
}

async function handlePostDailyScore(request, env, corsHeaders) {
  if (!isOriginAllowed(request, env)) {
    return jsonResp({ ok: false, error: "当前来源未在允许白名单内" }, 403, corsHeaders);
  }
  let bodyText;
  try {
    bodyText = await request.text();
  } catch (_) {
    return jsonResp({ ok: false, error: "读取成绩数据失败" }, 400, corsHeaders);
  }
  if (bodyText.length > 2048) {
    return jsonResp({ ok: false, error: "请求体过大" }, 413, corsHeaders);
  }
  let payload;
  try {
    payload = JSON.parse(bodyText);
  } catch (_) {
    return jsonResp({ ok: false, error: "请求体不是合法 JSON" }, 400, corsHeaders);
  }

  const check = validateDailyScorePayload(payload);
  if (!check.ok) {
    return jsonResp({ ok: false, error: check.errors[0], errors: check.errors }, 400, corsHeaders);
  }

  const clientIp =
    request.headers.get("CF-Connecting-IP") ||
    request.headers.get("X-Forwarded-For") ||
    "unknown";
  const ipSalt = String((env && env.IP_SALT) || "nte-tuxun-default-salt");
  const ipHash = (await sha256Hex(`${ipSalt}:daily:${clientIp}`)).slice(0, 32);
  const nowTs = Math.floor(Date.now() / 1000);
  const createdAt = new Date().toISOString();

  const existing = await env.DB.prepare(
    "SELECT score FROM daily_scores WHERE date_key = ? AND ip_hash = ?",
  )
    .bind(check.clean.dateKey, ipHash)
    .first();

  let alreadyRecorded = false;
  let officialScore = check.clean.score;
  if (existing && Number.isFinite(Number(existing.score))) {
    alreadyRecorded = true;
    officialScore = Number(existing.score);
  } else {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO daily_scores (date_key, ip_hash, score, max_score, created_at, created_ts)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        check.clean.dateKey,
        ipHash,
        check.clean.score,
        check.clean.maxScore,
        createdAt,
        nowTs,
      )
      .run();
  }

  const stats = await queryDailyStats(env, check.clean.dateKey, officialScore, true);
  return jsonResp(
    {
      ok: true,
      alreadyRecorded,
      officialScore,
      ...stats,
    },
    alreadyRecorded ? 200 : 201,
    corsHeaders,
  );
}

async function handleGetDailyStats(request, env, corsHeaders) {
  const url = new URL(request.url);
  const dateKey = String(url.searchParams.get("date") || "").trim();
  if (!SAFE_DATE_KEY_RE.test(dateKey)) {
    return jsonResp({ ok: false, error: "缺少合法的 date 参数 (YYYY-MM-DD)" }, 400, corsHeaders);
  }
  const rawScore = url.searchParams.get("score");
  const parsedScore = rawScore !== null && rawScore !== "" ? Math.round(Number(rawScore)) : null;
  const targetScore = Number.isFinite(parsedScore) && parsedScore >= 0 ? parsedScore : null;
  const stats = await queryDailyStats(env, dateKey, targetScore, false);
  return jsonResp({ ok: true, ...stats }, 200, corsHeaders);
}

const VALID_RESET_SCOPES = new Set(["daily_scores", "spot_feedback", "submissions", "rate_limits"]);

async function handleAdminResetBeta(request, env, corsHeaders) {
  if (!checkAdminAuth(request, env)) {
    return jsonResp({ ok: false, error: "Unauthorized" }, 401, corsHeaders);
  }
  let payload;
  try {
    payload = JSON.parse(await request.text());
  } catch (_) {
    return jsonResp({ ok: false, error: "Invalid JSON body" }, 400, corsHeaders);
  }
  if (!payload || payload.confirm !== "RESET_ALL_BETA_DATA") {
    return jsonResp(
      { ok: false, error: "缺少确认口令 confirm: 'RESET_ALL_BETA_DATA'" },
      400,
      corsHeaders,
    );
  }
  const rawScopes = Array.isArray(payload.scopes) && payload.scopes.length > 0
    ? payload.scopes
    : ["daily_scores", "spot_feedback", "submissions", "rate_limits"];
  const scopes = rawScopes.filter((s) => VALID_RESET_SCOPES.has(s));
  if (scopes.length === 0) {
    return jsonResp({ ok: false, error: "未指定有效的清理范围" }, 400, corsHeaders);
  }

  const stmts = [];
  if (scopes.includes("daily_scores")) {
    stmts.push(env.DB.prepare("DELETE FROM daily_scores"));
  }
  if (scopes.includes("spot_feedback")) {
    stmts.push(env.DB.prepare("DELETE FROM spot_feedback"));
  }
  if (scopes.includes("submissions")) {
    stmts.push(env.DB.prepare("DELETE FROM submission_files"));
    stmts.push(env.DB.prepare("DELETE FROM submissions"));
  }
  if (scopes.includes("rate_limits")) {
    stmts.push(env.DB.prepare("DELETE FROM rate_limits"));
  }
  await env.DB.batch(stmts);
  return jsonResp({ ok: true, cleared: scopes }, 200, corsHeaders);
}

export default {
  async fetch(request, env) {
    const corsHeaders = buildCorsHeaders(request, env);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    try {
      if (request.method === "GET" && path === "/v1/health") {
        return jsonResp(
          { ok: true, service: "nte-tuxun-submit", storage: "d1-chunked" },
          200,
          corsHeaders,
        );
      }

      if (request.method === "POST" && path === "/v1/submissions") {
        return await handleSubmit(request, env, corsHeaders);
      }

      if (request.method === "POST" && path === "/v1/feedback") {
        return await handlePostFeedback(request, env, corsHeaders);
      }

      if (request.method === "POST" && path === "/v1/daily/score") {
        return await handlePostDailyScore(request, env, corsHeaders);
      }

      if (request.method === "GET" && path === "/v1/daily/stats") {
        return await handleGetDailyStats(request, env, corsHeaders);
      }

      if (request.method === "GET" && path === "/v1/admin/submissions") {
        return await handleAdminList(request, env, corsHeaders);
      }

      if (request.method === "GET" && path === "/v1/admin/feedback") {
        return await handleAdminFeedbackList(request, env, corsHeaders);
      }

      if (request.method === "POST" && path === "/v1/admin/reset-beta") {
        return await handleAdminResetBeta(request, env, corsHeaders);
      }

      const adminFbMatch = /^\/v1\/admin\/feedback\/([^/]+)$/.exec(path);
      if (adminFbMatch && request.method === "DELETE") {
        const spotId = decodeURIComponent(adminFbMatch[1]);
        return await handleAdminFeedbackDelete(request, env, spotId, corsHeaders);
      }

      const adminSubMatch = /^\/v1\/admin\/submissions\/([^/]+)$/.exec(path);
      if (adminSubMatch) {
        const subId = decodeURIComponent(adminSubMatch[1]);
        if (request.method === "GET") {
          return await handleAdminGetOne(request, env, subId, corsHeaders);
        }
        if (request.method === "DELETE") {
          return await handleAdminDelete(request, env, subId, corsHeaders);
        }
      }

      return jsonResp({ ok: false, error: "Not Found" }, 404, corsHeaders);
    } catch (err) {
      return jsonResp(
        { ok: false, error: "服务开小差了，请稍后重试", detail: String((err && err.message) || err) },
        500,
        corsHeaders,
      );
    }
  },
};
