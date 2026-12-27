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
  assert.deepEqual(filterSpotsByDifficulty(pool, 'easy').map(s => s.id), ['1']);
  assert.deepEqual(filterSpotsByDifficulty(pool, 'normal').map(s => s.id), ['2', '5']);
  assert.deepEqual(filterSpotsByDifficulty(pool, 'troll').map(s => s.id), ['4']);
  assert.equal(getDifficultyLabel('troll'), '整人');
});
