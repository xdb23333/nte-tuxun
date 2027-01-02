/**
 * 异环街溜子之战·海特洛市 核心纯逻辑：距离换算、指数衰减计分、罗盘归一化、抽题与战绩文案。
 */

export const PERFECT_RADIUS = 0.008;
export const DECAY_RATE = 7.5;
export const MAX_ROUND_SCORE = 5000;
export const TROLL_HINT_TEXT = '我在整你还想要提示？';

export const DIFFICULTY_META = {
  regular: { key: 'regular', label: '常规混抽', shortLabel: '常规' },
  all: { key: 'all', label: '全部混抽', shortLabel: '全部' },
  easy: { key: 'easy', label: '简单观光', shortLabel: '简单' },
  normal: { key: 'normal', label: '中等日常', shortLabel: '中等' },
  hard: { key: 'hard', label: '硬核挑战', shortLabel: '硬核' },
  troll: { key: 'troll', label: '阴间整人', shortLabel: '整人' },
};

export const QUALITY_TIER_META = {
  standard: { key: 'standard', label: '标准画质', badge: null },
  hd: { key: 'hd', label: '高清画质', badge: '高清重拍' },
  '4k': { key: '4k', label: '4K 超清', badge: '4K 超清' },
};

export function getDifficultyLabel(difficulty) {
  const key = typeof difficulty === 'string' ? difficulty : 'normal';
  return (DIFFICULTY_META[key] && DIFFICULTY_META[key].shortLabel) || '中等';
}

/**
 * 获取曳尔沐 AI 小助手对当前点位的两条渐进提示。
 * 整人难度（troll）强制返回两条嘲讽文案。
 */
export function getSpotAssistantHints(spot) {
  if (!spot || typeof spot !== 'object') return [];
  if ((spot.difficulty || 'normal') === 'troll') {
    return [TROLL_HINT_TEXT, TROLL_HINT_TEXT];
  }
  const cleanList = Array.isArray(spot.hints)
    ? spot.hints.map((h) => (typeof h === 'string' ? h.trim() : '')).filter(Boolean).slice(0, 2)
    : [];
  if (cleanList.length >= 2) {
    return cleanList;
  }
  const fallback = typeof spot.hint === 'string' ? spot.hint.trim() : '';
  if (cleanList.length === 1) {
    if (fallback && fallback !== cleanList[0]) {
      return [cleanList[0], fallback];
    }
    return cleanList;
  }
  if (fallback) {
    return [fallback];
  }
  return ['转一圈看看四周的招牌、建筑轮廓和顶部罗盘方向吧～'];
}

export function filterSpotsByCity(spots, cityId = 'hethereau') {
  if (!Array.isArray(spots)) return [];
  if (!cityId || cityId === 'all') return spots.slice();
  return spots.filter((s) => (s.city || 'hethereau') === cityId);
}

export function filterSpotsByDifficulty(spots, difficulty = 'all') {
  if (!Array.isArray(spots)) return [];
  if (!difficulty || difficulty === 'all') return spots.slice();
  if (difficulty === 'regular') {
    return spots.filter((s) => (s.difficulty || 'normal') !== 'troll');
  }
  return spots.filter((s) => (s.difficulty || 'normal') === difficulty);
}

/**
 * 计算按底图宽高比校正的归一化欧氏距离（基准尺度为 max(width, height)）。
 */
export function computeNormalizedDistance(gx, gy, tx, ty, mapWidth = 1, mapHeight = 1) {
  const maxDim = Math.max(mapWidth, mapHeight, 1);
  const dx = (gx - tx) * (mapWidth / maxDim);
  const dy = (gy - ty) * (mapHeight / maxDim);
  return Math.hypot(dx, dy);
}

/**
 * 单轮计分：误差 <= 0.008 满分 5000，超出后按指数衰减；超时未标点直接 0 分。
 */
export function computeRoundScore(distance, timedOutWithoutPin = false) {
  if (timedOutWithoutPin || distance === null || distance === undefined || Number.isNaN(distance)) {
    return 0;
  }
  if (distance <= PERFECT_RADIUS) {
    return MAX_ROUND_SCORE;
  }
  const raw = MAX_ROUND_SCORE * Math.exp(-DECAY_RATE * (distance - PERFECT_RADIUS));
  return Math.max(0, Math.min(MAX_ROUND_SCORE, Math.round(raw)));
}

/**
 * 将归一化距离换算为易读的米 / 公里文案。
 */
export function formatDistanceMeters(distance, metersPerMapWidth = 3500) {
  if (distance === null || distance === undefined || Number.isNaN(distance)) {
    return '未标点';
  }
  const meters = Math.round(distance * metersPerMapWidth);
  if (meters < 1000) {
    return `${meters} m`;
  }
  return `${(meters / 1000).toFixed(2)} km`;
}

/**
 * 根据总分比例评定 S / A / B / C / D 级。
 */
export function computeGrade(totalScore, maxTotalScore) {
  const ratio = maxTotalScore > 0 ? totalScore / maxTotalScore : 0;
  if (ratio >= 0.9) return { grade: 'S', label: '海特洛活地图' };
  if (ratio >= 0.75) return { grade: 'A', label: '资深异象街溜子' };
  if (ratio >= 0.52) return { grade: 'B', label: '街头巡游熟客' };
  if (ratio >= 0.28) return { grade: 'C', label: '刚领证的新人' };
  return { grade: 'D', label: '迷失在薄暮区' };
}

/**
 * 将原始相机 yaw 与正北校准偏移角 northOffsetDeg 转为 [0, 360) 真实罗盘朝向。
 */
export function normalizeHeadingDeg(rawYawDeg, northOffsetDeg = 0) {
  const deg = (rawYawDeg - northOffsetDeg) % 360;
  return (deg + 360) % 360;
}

/**
 * 格式化罗盘整数角度（避免 359.7° 四舍五入输出 360°）。
 */
export function formatHeadingDeg(headingDeg) {
  const norm = ((headingDeg % 360) + 360) % 360;
  return `${Math.round(norm) % 360}°`;
}

function shuffleCopy(list, rng = Math.random) {
  const arr = list.slice();
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function hashString32(str) {
  let h = 2166136261 >>> 0;
  const s = String(str || '');
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 获取东八区（北京时间 UTC+8）当前日期键 YYYY-MM-DD，保证全球玩家同一天拿到相同每日考卷。
 */
export function getChinaDateKey(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const ts = Number.isFinite(d.getTime()) ? d.getTime() : Date.now();
  const shifted = new Date(ts + 8 * 3600 * 1000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const day = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * 基于日期键确定性抽取每日挑战 5 道点位（先按 id 稳定排序再 seeded Fisher-Yates 洗牌）。
 * 默认排除整人（troll）难度，除非显式传入 includeTroll: true 或题库内仅剩整人题。
 */
export function sampleDailySpots(spots, dateKey = getChinaDateKey(), desiredRounds = 5, options = {}) {
  if (!Array.isArray(spots) || spots.length === 0 || desiredRounds <= 0) {
    return [];
  }
  const includeTroll = Boolean(options && options.includeTroll);
  const validSpots = spots.filter((s) => s && typeof s.id === 'string');
  const nonTroll = includeTroll
    ? validSpots
    : validSpots.filter((s) => (s.difficulty || 'normal') !== 'troll');
  const source = nonTroll.length > 0 ? nonTroll : validSpots;
  const stable = source.slice().sort((a, b) => a.id.localeCompare(b.id));
  if (stable.length === 0) return [];
  const targetCount = Math.min(desiredRounds, stable.length);
  const seed = hashString32(`nte-tuxun-daily::${dateKey}`);
  const rng = mulberry32(seed);
  return shuffleCopy(stable, rng).slice(0, targetCount);
}

/**
 * 为每日一考的指定轮次生成稳定的初始镜头朝向，保证全网玩家开局视角一致。
 */
export function getDailyInitialHeadingDeg(dateKey, spotId) {
  const h = hashString32(`nte-tuxun-heading::${dateKey}::${spotId}`);
  return (h % 3600) / 10;
}

/**
 * 从题库中无放回随机抽取 min(desiredRounds, spots.length) 道题目（Fisher-Yates）。
 * 当传入 options.playedIds 时，优先从未玩过的点位抽取；不足时再从已玩点位随机补齐。
 */
export function sampleRoundSpots(spots, desiredRounds = 5, rng = Math.random, options = {}) {
  if (!Array.isArray(spots) || spots.length === 0 || desiredRounds <= 0) {
    return [];
  }
  const targetCount = Math.min(desiredRounds, spots.length);
  const rawPlayed = options && options.playedIds;
  const playedSet =
    rawPlayed instanceof Set
      ? rawPlayed
      : Array.isArray(rawPlayed)
        ? new Set(rawPlayed)
        : null;

  if (!playedSet || playedSet.size === 0) {
    return shuffleCopy(spots, rng).slice(0, targetCount);
  }

  const unplayed = [];
  const played = [];
  for (const s of spots) {
    if (playedSet.has(s.id)) {
      played.push(s);
    } else {
      unplayed.push(s);
    }
  }

  const picked = shuffleCopy(unplayed, rng).slice(0, targetCount);
  if (picked.length < targetCount) {
    const need = targetCount - picked.length;
    picked.push(...shuffleCopy(played, rng).slice(0, need));
  }
  return picked;
}

/**
 * 统计指定题池的已探索进度（仅计算当前仍存在于题池中的点位 ID）。
 */
export function computeExplorationStats(spots, playedIds) {
  const totalCount = Array.isArray(spots) ? spots.length : 0;
  if (totalCount === 0) {
    return { playedCount: 0, totalCount: 0, remainingCount: 0, percent: 0 };
  }
  const playedSet =
    playedIds instanceof Set
      ? playedIds
      : Array.isArray(playedIds)
        ? new Set(playedIds)
        : new Set();
  let playedCount = 0;
  for (const s of spots) {
    if (playedSet.has(s.id)) playedCount += 1;
  }
  return {
    playedCount,
    totalCount,
    remainingCount: Math.max(0, totalCount - playedCount),
    percent: Math.round((playedCount / totalCount) * 100),
  };
}

/**
 * 仅允许安全的 https:// 作者主页链接，防止 XSS。
 */
export function sanitizeAuthorUrl(url) {
  if (typeof url !== 'string') return null;
  const s = url.trim();
  if (!s || s.length > 300 || !s.startsWith('https://')) return null;
  if (/\s/.test(s)) return null;
  return s;
}

/**
 * 格式化点位的双署名（点位发现者 + 高画质重拍摄影师）与画质徽章。
 */
export function formatSpotCredits(spot) {
  if (!spot || typeof spot !== 'object') {
    return { text: '', badge: null, qualityTier: 'standard', authorUrl: null };
  }
  const discoveredBy = typeof spot.discoveredBy === 'string' ? spot.discoveredBy.trim() : '';
  const capturedBy = typeof spot.capturedBy === 'string' ? spot.capturedBy.trim() : '';
  const qualityTier = QUALITY_TIER_META[spot.qualityTier] ? spot.qualityTier : 'standard';
  const badge = QUALITY_TIER_META[qualityTier].badge;
  const authorUrl = sanitizeAuthorUrl(spot.authorUrl);

  let text = '';
  if (discoveredBy && capturedBy && discoveredBy !== capturedBy) {
    text = `点位发现：${discoveredBy} · 摄影：${capturedBy}`;
  } else if (capturedBy) {
    text = `摄影 / 出题：${capturedBy}`;
  } else if (discoveredBy) {
    text = `出题：${discoveredBy}`;
  }

  return { text, badge, qualityTier, authorUrl };
}

/**
 * 生成方便粘贴到群聊 / NGA / B站的一键战绩分享文案。
 */
export function buildShareText(
  results,
  totalScore,
  maxTotalScore,
  gradeInfo,
  modeLabel = '',
  options = {},
) {
  const dailyDateKey =
    options && typeof options.dailyDateKey === 'string' && options.dailyDateKey.trim()
      ? options.dailyDateKey.trim()
      : '';
  const effectiveLabel = dailyDateKey
    ? `📅 每日一考 ${dailyDateKey}`
    : modeLabel;
  const header = effectiveLabel
    ? `【异环街溜子之战·海特洛市 · ${effectiveLabel}】`
    : `【异环街溜子之战·海特洛市 360° 挑战】`;
  const lines = [
    header,
    `总分：${totalScore} / ${maxTotalScore}（${gradeInfo.grade} · ${gradeInfo.label}）`,
  ];
  results.forEach((r, idx) => {
    const badge = r.timedOut ? '⏱ 超时未标点' : `误差 ${r.distanceText}`;
    lines.push(`R${idx + 1} ${r.spot.title}：${r.score} 分（${badge}）`);
  });
  if (options && typeof options.challengeUrl === 'string' && options.challengeUrl.trim()) {
    lines.push(`⚔️ 同题 PK 链接（来测测这 5 题你能拿多少分）：${options.challengeUrl.trim()}`);
  }
  return lines.join('\n');
}

/**
 * 将单轮分数映射为无剧透 Emoji 色块（适合发 B 站评论区打卡）。
 */
export function scoreToEmojiBlock(score, timedOut = false) {
  if (timedOut || !Number.isFinite(score) || score <= 0) return '⬛';
  if (score >= 4800) return '🟩';
  if (score >= 3800) return '🟦';
  if (score >= 2500) return '🟨';
  if (score >= 1000) return '🟧';
  return '🟥';
}

/**
 * 生成适合发 B 站评论区 / 群聊的「无剧透 Emoji 战绩块」（不暴露具体地名）。
 */
export function buildBilibiliEmojiShareText(
  results,
  totalScore,
  maxTotalScore,
  gradeInfo,
  modeLabel = '',
  options = {},
) {
  const dailyDateKey =
    options && typeof options.dailyDateKey === 'string' && options.dailyDateKey.trim()
      ? options.dailyDateKey.trim()
      : '';
  const tag = dailyDateKey
    ? `${dailyDateKey} 每日一考`
    : modeLabel || '360° 挑战';
  const list = Array.isArray(results) ? results : [];
  const blocks = list.map((r) => scoreToEmojiBlock(r.score, Boolean(r.timedOut))).join('');
  const scoreList = list.map((r) => (r.timedOut ? '0' : String(r.score))).join(' / ');
  const lines = [
    `#异环街溜子之战# ${tag} ${totalScore}/${maxTotalScore}（${gradeInfo.grade} · ${gradeInfo.label}）`,
    `${blocks}（单轮：${scoreList}）`,
  ];
  const dailyStats = options && options.dailyStats;
  if (
    dailyStats &&
    Number(dailyStats.totalPlayers) >= 2 &&
    Number.isFinite(Number(dailyStats.beatPercent))
  ) {
    lines.push(
      `🔥 今日全网 ${dailyStats.totalPlayers} 人交卷（均分 ${dailyStats.avgScore}），击败了 ${dailyStats.beatPercent}% 的海特洛街溜子！`,
    );
  }
  if (options && typeof options.siteUrl === 'string' && options.siteUrl.trim()) {
    lines.push(`🧭 来测测你是活地图还是路痴 👉 ${options.siteUrl.trim()}`);
  }
  return lines.join('\n');
}

const QUALITY_RANK = { standard: 1, hd: 2, '4k': 3 };

function getContributorTitleBadge(totalCount) {
  if (totalCount >= 10) return '👑 首席街溜子摄影师';
  if (totalCount >= 5) return '🌟 资深海特洛摄影师';
  if (totalCount >= 2) return '📸 海特洛街景摄影师';
  return '✨ 海特洛街景先锋';
}

/**
 * 从 spots.json 自动聚合社区摄影师鸣谢榜（零手动维护，合并同名作者并校验主页 URL）。
 */
export function aggregateContributorLeaderboard(spots) {
  const list = Array.isArray(spots) ? spots : [];
  let founderSpotCount = 0;
  let communitySpotCount = 0;
  const byKey = new Map();

  const touch = (rawName, qualityTier, rawUrl) => {
    const cleanName = typeof rawName === 'string' ? rawName.trim() : '';
    if (!cleanName) return null;
    const key = cleanName.toLowerCase();
    let rec = byKey.get(key);
    if (!rec) {
      rec = {
        name: cleanName,
        authorUrl: null,
        originalCount: 0,
        remakeCount: 0,
        highResCount: 0,
        totalCount: 0,
        bestQualityTier: 'standard',
      };
      byKey.set(key, rec);
    }
    const safeUrl = sanitizeAuthorUrl(rawUrl);
    if (safeUrl && !rec.authorUrl) {
      rec.authorUrl = safeUrl;
    }
    const tier = QUALITY_TIER_META[qualityTier] ? qualityTier : 'standard';
    if ((QUALITY_RANK[tier] || 1) > (QUALITY_RANK[rec.bestQualityTier] || 1)) {
      rec.bestQualityTier = tier;
    }
    return rec;
  };

  for (const spot of list) {
    if (!spot || typeof spot !== 'object') continue;
    const discovered =
      (typeof spot.discoveredBy === 'string' && spot.discoveredBy.trim()) ||
      (typeof spot.author === 'string' && spot.author.trim()) ||
      '';
    const captured =
      (typeof spot.capturedBy === 'string' && spot.capturedBy.trim()) ||
      (typeof spot.remakeAuthor === 'string' && spot.remakeAuthor.trim()) ||
      '';

    if (!discovered && !captured) {
      founderSpotCount += 1;
      continue;
    }

    communitySpotCount += 1;
    const tier = QUALITY_TIER_META[spot.qualityTier] ? spot.qualityTier : 'standard';
    const isHighRes = tier === '4k' || tier === 'hd';

    if (discovered && captured && discovered.toLowerCase() !== captured.toLowerCase()) {
      const dRec = touch(discovered, 'standard', null);
      if (dRec) {
        dRec.originalCount += 1;
        dRec.totalCount += 1;
      }
      const cRec = touch(captured, tier, spot.authorUrl);
      if (cRec) {
        cRec.remakeCount += 1;
        cRec.totalCount += 1;
        if (isHighRes) cRec.highResCount += 1;
      }
    } else {
      const soleName = captured || discovered;
      const rec = touch(soleName, tier, spot.authorUrl);
      if (rec) {
        rec.originalCount += 1;
        rec.totalCount += 1;
        if (isHighRes) rec.highResCount += 1;
      }
    }
  }

  const contributors = Array.from(byKey.values())
    .sort(
      (a, b) =>
        b.totalCount - a.totalCount ||
        b.originalCount - a.originalCount ||
        b.highResCount - a.highResCount ||
        a.name.localeCompare(b.name, 'zh-Hans-CN'),
    )
    .map((item, idx) => ({
      ...item,
      rank: idx + 1,
      titleBadge: getContributorTitleBadge(item.totalCount),
      qualityBadge: QUALITY_TIER_META[item.bestQualityTier]?.badge || null,
    }));

  return {
    totalSpots: list.length,
    founderSpotCount,
    communitySpotCount,
    contributors,
  };
}

function bytesToBase64Url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]);
  }
  const b64 = typeof btoa === 'function'
    ? btoa(bin)
    : Buffer.from(bytes).toString('base64');
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(str) {
  if (typeof str !== 'string' || !str) return null;
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  if (typeof atob === 'function') {
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  }
  return new Uint8Array(Buffer.from(padded, 'base64'));
}

/**
 * 将固定 1~5 道题目与发起人信息编码为 URL 安全的同题挑战 Token。
 */
export function encodeChallengeToken({
  spotIds = [],
  timedMode = false,
  challengerScore = null,
  challengerName = '',
} = {}) {
  const uniqueIds = [];
  const seen = new Set();
  for (const id of Array.isArray(spotIds) ? spotIds : []) {
    if (typeof id !== 'string') continue;
    const clean = id.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    uniqueIds.push(clean);
    if (uniqueIds.length >= 5) break;
  }
  if (uniqueIds.length === 0) return '';

  const payload = { ids: uniqueIds };
  if (timedMode) payload.t = 1;
  if (Number.isFinite(challengerScore) && challengerScore >= 0) {
    payload.s = Math.round(challengerScore);
  }
  if (typeof challengerName === 'string' && challengerName.trim()) {
    payload.n = challengerName.trim().slice(0, 20);
  }

  const jsonBytes = new TextEncoder().encode(JSON.stringify(payload));
  return `v1.${bytesToBase64Url(jsonBytes)}`;
}

/**
 * 解析同题挑战 Token 并映射回当前题库中存在的点位列表；无效返回 null。
 */
export function decodeChallengeToken(token, allSpots = []) {
  if (typeof token !== 'string' || !token.startsWith('v1.')) return null;
  try {
    const bytes = base64UrlToBytes(token.slice(3));
    if (!bytes) return null;
    const raw = JSON.parse(new TextDecoder().decode(bytes));
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.ids)) return null;

    const spotMap = new Map();
    for (const s of Array.isArray(allSpots) ? allSpots : []) {
      if (s && typeof s.id === 'string') spotMap.set(s.id, s);
    }

    const spots = [];
    const seen = new Set();
    for (const id of raw.ids) {
      if (typeof id !== 'string' || seen.has(id)) continue;
      const found = spotMap.get(id);
      if (found) {
        seen.add(id);
        spots.push(found);
        if (spots.length >= 5) break;
      }
    }
    if (spots.length === 0) return null;

    const challengerScore =
      Number.isFinite(raw.s) && raw.s >= 0 && raw.s <= spots.length * MAX_ROUND_SCORE
        ? Math.round(raw.s)
        : null;
    const challengerName =
      typeof raw.n === 'string' && raw.n.trim() ? raw.n.trim().slice(0, 20) : '';

    return {
      spots,
      timedMode: Boolean(raw.t),
      challengerScore,
      challengerName,
    };
  } catch (_) {
    return null;
  }
}

/**
 * 基于当前页面地址构造干净的 ?challenge=... 分享链接。
 */
export function buildChallengeUrl(baseHref, payload) {
  const token = encodeChallengeToken(payload);
  if (!token) return '';
  const url = new URL(baseHref);
  url.search = '';
  url.hash = '';
  url.searchParams.set('challenge', token);
  return url.toString();
}
