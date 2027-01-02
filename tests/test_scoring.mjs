import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PERFECT_RADIUS,
  MAX_ROUND_SCORE,
  computeNormalizedDistance,
  computeRoundScore,
  formatDistanceMeters,
  computeGrade,
  normalizeHeadingDeg,
  sampleRoundSpots,
  buildShareText,
} from '../web/js/scoring.js';

test('perfect radius yields 5000 and exponential decay drops smoothly', () => {
  assert.equal(computeRoundScore(0), MAX_ROUND_SCORE);
  assert.equal(computeRoundScore(PERFECT_RADIUS), MAX_ROUND_SCORE);
  assert.equal(computeRoundScore(0.05), Math.round(5000 * Math.exp(-7.5 * (0.05 - 0.008))));
  assert.equal(computeRoundScore(0.15), Math.round(5000 * Math.exp(-7.5 * (0.15 - 0.008))));
  assert.ok(computeRoundScore(0.9) < 10);
});

test('timeout without placed pin yields 0 regardless of distance', () => {
  assert.equal(computeRoundScore(0, true), 0);
  assert.equal(computeRoundScore(null, true), 0);
});

test('aspect-corrected normalized distance scales shorter axis properly', () => {
  const dx = computeNormalizedDistance(0, 0, 0.5, 0, 4000, 2000);
  const dy = computeNormalizedDistance(0, 0, 0, 0.5, 4000, 2000);
  assert.ok(Math.abs(dx - 0.5) < 1e-6);
  assert.ok(Math.abs(dy - 0.25) < 1e-6);
});

test('formatDistanceMeters outputs meters under 1km and km at/above 1km', () => {
  assert.equal(formatDistanceMeters(0.01, 3500), '35 m');
  assert.equal(formatDistanceMeters(0.5, 3500), '1.75 km');
  assert.equal(formatDistanceMeters(null, 3500), '未标点');
});

test('normalizeHeadingDeg wraps smoothly across 0/360 and arbitrary offsets', () => {
  assert.equal(normalizeHeadingDeg(0, 0), 0);
  assert.equal(normalizeHeadingDeg(10, 20), 350);
  assert.equal(normalizeHeadingDeg(-30, -40), 10);
  assert.equal(normalizeHeadingDeg(725, 365), 0);
});

test('sampleRoundSpots handles empty, small (<5), and full (>=5) spot pools without duplicates', () => {
  assert.deepEqual(sampleRoundSpots([], 5), []);
  const three = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const picked3 = sampleRoundSpots(three, 5);
  assert.equal(picked3.length, 3);
  assert.equal(new Set(picked3.map(s => s.id)).size, 3);

  const eight = Array.from({ length: 8 }, (_, i) => ({ id: `s${i}` }));
  const picked5 = sampleRoundSpots(eight, 5);
  assert.equal(picked5.length, 5);
  assert.equal(new Set(picked5.map(s => s.id)).size, 5);
});

test('computeGrade and buildShareText format expected summary', () => {
  assert.equal(computeGrade(23500, 25000).grade, 'S');
  assert.equal(computeGrade(19000, 25000).grade, 'A');
  assert.equal(computeGrade(13000, 25000).grade, 'B');
  assert.equal(computeGrade(7000, 25000).grade, 'C');
  assert.equal(computeGrade(2000, 25000).grade, 'D');

  const text = buildShareText(
    [
      { spot: { title: '高架桥' }, score: 4950, distanceText: '28 m', timedOut: false },
      { spot: { title: '海角广场' }, score: 0, distanceText: '未标点', timedOut: true },
    ],
    4950,
    10000,
    computeGrade(4950, 10000),
  );
  assert.match(text, /异环街溜子之战·海特洛市/);
  assert.match(text, /4950 \/ 10000/);
  assert.match(text, /高架桥/);
  assert.match(text, /超时未标点/);
});

test('formatHeadingDeg never outputs 360° near 359.6°', async () => {
  const mod = await import('../web/js/scoring.js');
  assert.equal(typeof mod.formatHeadingDeg, 'function');
  assert.equal(mod.formatHeadingDeg(359.7), '0°');
  assert.equal(mod.formatHeadingDeg(0), '0°');
  assert.equal(mod.formatHeadingDeg(180.4), '180°');
});

test('filterSpotsByDifficulty filters easy/normal/hard/troll and all cleanly', async () => {
  const { filterSpotsByDifficulty, getDifficultyLabel } = await import('../web/js/scoring.js');
  const pool = [
    { id: '1', difficulty: 'easy' },
    { id: '2', difficulty: 'normal' },
    { id: '3', difficulty: 'hard' },
    { id: '4', difficulty: 'troll' },
    { id: '5' },
  ];
  assert.equal(filterSpotsByDifficulty(pool, 'all').length, 5);
  assert.deepEqual(filterSpotsByDifficulty(pool, 'regular').map(s => s.id), ['1', '2', '3', '5']);
  assert.deepEqual(filterSpotsByDifficulty(pool, 'easy').map(s => s.id), ['1']);
  assert.deepEqual(filterSpotsByDifficulty(pool, 'normal').map(s => s.id), ['2', '5']);
  assert.deepEqual(filterSpotsByDifficulty(pool, 'troll').map(s => s.id), ['4']);
  assert.equal(getDifficultyLabel('troll'), '整人');
});

test('sampleRoundSpots prioritizes unplayed spots before falling back to played ones', async () => {
  const { sampleRoundSpots: sample } = await import('../web/js/scoring.js');
  const pool = Array.from({ length: 8 }, (_, i) => ({ id: `s${i + 1}` }));

  // 5 unplayed, 3 played -> all 5 picked must be from unplayed
  const played3 = new Set(['s1', 's2', 's3']);
  const r1 = sample(pool, 5, Math.random, { playedIds: played3 });
  assert.equal(r1.length, 5);
  assert.ok(r1.every((s) => !played3.has(s.id)));

  // Only 2 unplayed -> both unplayed must be included + 3 played without duplicates
  const played6 = new Set(['s1', 's2', 's3', 's4', 's5', 's6']);
  const r2 = sample(pool, 5, Math.random, { playedIds: played6 });
  assert.equal(r2.length, 5);
  const ids2 = new Set(r2.map((s) => s.id));
  assert.equal(ids2.size, 5);
  assert.ok(ids2.has('s7') && ids2.has('s8'));
});

test('computeExplorationStats and filterSpotsByCity handle future multi-city and stale IDs', async () => {
  const { computeExplorationStats, filterSpotsByCity } = await import('../web/js/scoring.js');
  const spots = [
    { id: 'a' },
    { id: 'b', city: 'hethereau' },
    { id: 'c', city: 'city2' },
  ];
  const heth = filterSpotsByCity(spots, 'hethereau');
  assert.deepEqual(heth.map((s) => s.id), ['a', 'b']);

  const stats = computeExplorationStats(heth, new Set(['a', 'deleted_old_id']));
  assert.deepEqual(stats, { playedCount: 1, totalCount: 2, remainingCount: 1, percent: 50 });
});

test('formatSpotCredits formats dual credits, quality badges, and rejects unsafe URLs', async () => {
  const { formatSpotCredits } = await import('../web/js/scoring.js');
  const dual = formatSpotCredits({
    discoveredBy: '老街溜子',
    capturedBy: '4090大佬',
    qualityTier: '4k',
    authorUrl: 'https://space.bilibili.com/12345',
  });
  assert.equal(dual.text, '点位发现：老街溜子 · 摄影：4090大佬');
  assert.equal(dual.badge, '4K 超清');
  assert.equal(dual.authorUrl, 'https://space.bilibili.com/12345');

  const unsafe = formatSpotCredits({
    capturedBy: '测试',
    authorUrl: 'javascript:alert(1)',
    qualityTier: 'hd',
  });
  assert.equal(unsafe.text, '摄影 / 出题：测试');
  assert.equal(unsafe.badge, '高清重拍');
  assert.equal(unsafe.authorUrl, null);
});

test('challenge token encodes/decodes Chinese nicknames, deduplicates, and handles missing spots', async () => {
  const {
    encodeChallengeToken,
    decodeChallengeToken,
    buildChallengeUrl,
    buildShareText: mkShare,
  } = await import('../web/js/scoring.js');

  const allSpots = [
    { id: 's1', title: '点位一' },
    { id: 's2', title: '点位二' },
    { id: 's3', title: '点位三' },
  ];

  const token = encodeChallengeToken({
    spotIds: ['s1', 's2', 's2', 'deleted_id', 's3'],
    timedMode: true,
    challengerScore: 14200,
    challengerName: '海特洛老街溜子',
  });
  assert.ok(token.startsWith('v1.'));

  const decoded = decodeChallengeToken(token, allSpots);
  assert.ok(decoded);
  assert.deepEqual(decoded.spots.map((s) => s.id), ['s1', 's2', 's3']);
  assert.equal(decoded.timedMode, true);
  assert.equal(decoded.challengerScore, 14200);
  assert.equal(decoded.challengerName, '海特洛老街溜子');

  assert.equal(decodeChallengeToken('invalid-token', allSpots), null);
  assert.equal(decodeChallengeToken(encodeChallengeToken({ spotIds: ['nope'] }), allSpots), null);

  const url = buildChallengeUrl('https://tuxun.example.com/?old=1#hash', {
    spotIds: ['s1', 's2'],
    timedMode: false,
    challengerScore: 9500,
  });
  assert.ok(url.startsWith('https://tuxun.example.com/?challenge=v1.'));
  assert.ok(!url.includes('old=1'));

  const shareWithLink = mkShare(
    [{ spot: { title: '点位一' }, score: 5000, distanceText: '10 m', timedOut: false }],
    5000,
    5000,
    { grade: 'S', label: '海特洛活地图' },
    '同题挑战',
    { challengeUrl: url },
  );
  assert.match(shareWithLink, /同题 PK 链接/);
  assert.ok(shareWithLink.includes(url));
});

test('getSpotAssistantHints returns 2 hints for normal spots and forces troll sass on troll spots', async () => {
  const { getSpotAssistantHints, TROLL_HINT_TEXT } = await import('../web/js/scoring.js');
  assert.deepEqual(
    getSpotAssistantHints({
      difficulty: 'normal',
      hints: ['第一条轻提示', '第二条进阶提示'],
      hint: '完整解析',
    }),
    ['第一条轻提示', '第二条进阶提示'],
  );
  assert.deepEqual(
    getSpotAssistantHints({
      difficulty: 'troll',
      hints: ['就算写了提示也应该被拦掉'],
      hint: '秘密',
    }),
    [TROLL_HINT_TEXT, TROLL_HINT_TEXT],
  );
  assert.deepEqual(
    getSpotAssistantHints({ difficulty: 'easy', hint: '兜底老提示' }),
    ['兜底老提示'],
  );
});

test('getChinaDateKey uses UTC+8 boundary and sampleDailySpots is deterministic regardless of input order', async () => {
  const {
    getChinaDateKey,
    sampleDailySpots,
    getDailyInitialHeadingDeg,
    buildShareText: mkShare,
  } = await import('../web/js/scoring.js');

  assert.equal(getChinaDateKey(new Date('2026-12-28T15:59:59Z')), '2026-12-28');
  assert.equal(getChinaDateKey(new Date('2026-12-28T16:00:00Z')), '2026-12-29');

  const pool = Array.from({ length: 20 }, (_, i) => ({
    id: `spot_${String(i + 1).padStart(2, '0')}`,
    title: `点位 ${i + 1}`,
    difficulty: i % 4 === 0 ? 'troll' : 'normal',
  }));
  const reversed = pool.slice().reverse();

  const d1a = sampleDailySpots(pool, '2026-12-29', 5).map((s) => s.id);
  const d1b = sampleDailySpots(reversed, '2026-12-29', 5).map((s) => s.id);
  const d2 = sampleDailySpots(pool, '2026-12-30', 5).map((s) => s.id);

  assert.equal(d1a.length, 5);
  assert.equal(new Set(d1a).size, 5);
  assert.deepEqual(d1a, d1b);
  assert.notDeepEqual(d1a, d2);
  // Daily challenge must exclude troll spots by default
  const byId = new Map(pool.map((s) => [s.id, s]));
  assert.ok(d1a.every((id) => byId.get(id).difficulty !== 'troll'));
  assert.ok(d2.every((id) => byId.get(id).difficulty !== 'troll'));

  assert.equal(sampleDailySpots(pool.slice(0, 3), '2026-12-29', 5).length, 2);
  assert.equal(sampleDailySpots(pool.slice(1, 4), '2026-12-29', 5).length, 3);
  assert.equal(
    sampleDailySpots([{ id: 't1', difficulty: 'troll' }, { id: 't2', difficulty: 'troll' }], '2026-12-29', 5).length,
    2,
  );
  assert.deepEqual(sampleDailySpots([], '2026-12-29', 5), []);

  const h1 = getDailyInitialHeadingDeg('2026-12-29', 'spot_01');
  const h2 = getDailyInitialHeadingDeg('2026-12-29', 'spot_01');
  assert.equal(h1, h2);
  assert.ok(h1 >= 0 && h1 < 360);

  const shareDaily = mkShare(
    [{ spot: { title: '海角广场' }, score: 4800, distanceText: '42 m', timedOut: false }],
    4800,
    5000,
    { grade: 'S', label: '海特洛活地图' },
    '',
    { dailyDateKey: '2026-12-29' },
  );
  assert.match(shareDaily, /每日一考 2026-12-29/);
});

test('aggregateContributorLeaderboard merges contributors, counts remakes, and sanitizes URLs', async () => {
  const { aggregateContributorLeaderboard } = await import('../web/js/scoring.js');
  const spots = [
    { id: 's1', title: '官方初始点位' },
    { id: 's2', title: '老玩家投稿', discoveredBy: '海特洛小王', capturedBy: '海特洛小王', qualityTier: 'hd', authorUrl: 'https://space.bilibili.com/111' },
    { id: 's3', title: '重拍升级点位', discoveredBy: '海特洛小王', capturedBy: '4K大佬', qualityTier: '4k', authorUrl: 'https://space.bilibili.com/222' },
    { id: 's4', title: '恶意链接点位', discoveredBy: '路人甲', authorUrl: 'javascript:alert(1)' },
  ];
  const board = aggregateContributorLeaderboard(spots);
  assert.equal(board.totalSpots, 4);
  assert.equal(board.founderSpotCount, 1);
  assert.equal(board.communitySpotCount, 3);
  assert.equal(board.contributors.length, 3);
  assert.equal(board.contributors[0].name, '海特洛小王');
  assert.equal(board.contributors[0].originalCount, 2);
  assert.equal(board.contributors[0].authorUrl, 'https://space.bilibili.com/111');
  const remakeAuthor = board.contributors.find((c) => c.name === '4K大佬');
  assert.equal(remakeAuthor.remakeCount, 1);
  assert.equal(remakeAuthor.bestQualityTier, '4k');
  const badUrlAuthor = board.contributors.find((c) => c.name === '路人甲');
  assert.equal(badUrlAuthor.authorUrl, null);
});

test('buildBilibiliEmojiShareText outputs spoiler-free emoji blocks and daily percentile', async () => {
  const { buildBilibiliEmojiShareText } = await import('../web/js/scoring.js');
  const txt = buildBilibiliEmojiShareText(
    [
      { spot: { title: '绝密点位A' }, score: 5000, timedOut: false },
      { spot: { title: '绝密点位B' }, score: 4200, timedOut: false },
      { spot: { title: '绝密点位C' }, score: 3100, timedOut: false },
      { spot: { title: '绝密点位D' }, score: 1500, timedOut: false },
      { spot: { title: '绝密点位E' }, score: 0, timedOut: true },
    ],
    13800,
    25000,
    { grade: 'B', label: '海特洛常客' },
    '常规混抽',
    {
      dailyDateKey: '2027-01-02',
      dailyStats: { totalPlayers: 128, avgScore: 12100, beatPercent: 68.5 },
      siteUrl: 'https://tuxun.ntetools.top',
    },
  );
  assert.ok(txt.includes('🟩🟦🟨🟧⬛'));
  assert.ok(txt.includes('击败了 68.5%'));
  assert.ok(txt.includes('tuxun.ntetools.top'));
  assert.ok(!txt.includes('绝密点位A'));
});
