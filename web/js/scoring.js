/**
 * 异环街溜子之战·海特洛市 核心纯逻辑：距离换算、指数衰减计分、罗盘归一化、抽题与战绩文案。
 */

export const PERFECT_RADIUS = 0.008;
export const DECAY_RATE = 7.5;
export const MAX_ROUND_SCORE = 5000;

export const DIFFICULTY_META = {
  all: { key: 'all', label: '全部混抽', shortLabel: '全部' },
  easy: { key: 'easy', label: '简单观光', shortLabel: '简单' },
  normal: { key: 'normal', label: '中等日常', shortLabel: '中等' },
  hard: { key: 'hard', label: '硬核挑战', shortLabel: '硬核' },
  troll: { key: 'troll', label: '阴间整人', shortLabel: '整人' },
};

export function getDifficultyLabel(difficulty) {
  const key = typeof difficulty === 'string' ? difficulty : 'normal';
  return (DIFFICULTY_META[key] && DIFFICULTY_META[key].shortLabel) || '中等';
}

export function filterSpotsByDifficulty(spots, difficulty = 'all') {
  if (!Array.isArray(spots)) return [];
  if (!difficulty || difficulty === 'all') return spots.slice();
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
  if (ratio >= 0.75) return { grade: 'A', label: '资深异象猎人' };
  if (ratio >= 0.52) return { grade: 'B', label: '街头巡游熟客' };
  if (ratio >= 0.28) return { grade: 'C', label: '刚领证的新人' };
  return { grade: 'D', label: '迷失在海特洛' };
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

/**
 * 从题库中无放回随机抽取 min(desiredRounds, spots.length) 道题目（Fisher-Yates）。
 */
export function sampleRoundSpots(spots, desiredRounds = 5, rng = Math.random) {
  if (!Array.isArray(spots) || spots.length === 0 || desiredRounds <= 0) {
    return [];
  }
  const pool = spots.slice();
  for (let i = pool.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, Math.min(desiredRounds, pool.length));
}

/**
 * 生成方便粘贴到群聊 / NGA / B站的一键战绩分享文案。
 */
export function buildShareText(results, totalScore, maxTotalScore, gradeInfo, modeLabel = '') {
  const header = modeLabel
    ? `【异环街溜子之战·海特洛市 · ${modeLabel}】`
    : `【异环街溜子之战·海特洛市 360° 挑战】`;
  const lines = [
    header,
    `总分：${totalScore} / ${maxTotalScore}（${gradeInfo.grade} · ${gradeInfo.label}）`,
  ];
  results.forEach((r, idx) => {
    const badge = r.timedOut ? '⏱ 超时未标点' : `误差 ${r.distanceText}`;
    lines.push(`R${idx + 1} ${r.spot.title}：${r.score} 分（${badge}）`);
  });
  return lines.join('\n');
}
