import test from "node:test";
import assert from "node:assert/strict";

import worker, { validateImageDataUrl, validateSubmissionPayload } from "../src/index.js";

// Valid tiny JPEG & PNG data URLs (>= 64 bytes decoded)
function makeFakeJpegDataUrl(size = 128) {
  const buf = Buffer.alloc(size, 0x42);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = 0xe0;
  return `data:image/jpeg;base64,${buf.toString("base64")}`;
}

function makeFakePngDataUrl(size = 128) {
  const buf = Buffer.alloc(size, 0x24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  return `data:image/png;base64,${buf.toString("base64")}`;
}

function makeValidSubmission(overrides = {}) {
  return {
    version: 1,
    mode: "new",
    remakeSpotId: "",
    author: "海特洛摄影师",
    authorUrl: "https://space.bilibili.com/123456",
    difficulty: "hard",
    qualityTier: "4k",
    sourceType: "video",
    uidMasked: true,
    blindReview: true,
    note: "在天台拍的，风景很好",
    frames: [
      makeFakeJpegDataUrl(200),
      makeFakeJpegDataUrl(210),
      makeFakeJpegDataUrl(220),
      makeFakeJpegDataUrl(230),
    ],
    mapShot: makeFakePngDataUrl(260),
    ...overrides,
  };
}

class MockD1 {
  constructor() {
    this.submissions = new Map();
    this.files = [];
    this.rateLimits = [];
    this.feedback = [];
    this.dailyScores = [];
    this._fbSeq = 1;
  }

  prepare(sql) {
    const db = this;
    const normSql = sql.replace(/\s+/g, " ").trim();
    return {
      _sql: normSql,
      _args: [],
      bind(...args) {
        this._args = args;
        return this;
      },
      async first() {
        const res = await this.all();
        return res.results[0] || null;
      },
      async all() {
        const a = this._args;
        if (normSql.startsWith("SELECT COUNT(*) AS cnt FROM rate_limits")) {
          const [ipHash, since] = a;
          const cnt = db.rateLimits.filter((r) => r.ip_hash === ipHash && r.created_ts >= since).length;
          return { results: [{ cnt }] };
        }
        if (normSql.startsWith("SELECT COUNT(*) AS cnt FROM spot_feedback WHERE ip_hash = ? AND spot_id = ?")) {
          const [ipHash, spotId, since] = a;
          const cnt = db.feedback.filter(
            (r) => r.ip_hash === ipHash && r.spot_id === spotId && r.created_ts >= since,
          ).length;
          return { results: [{ cnt }] };
        }
        if (normSql.startsWith("SELECT COUNT(*) AS cnt FROM spot_feedback WHERE ip_hash = ? AND created_ts")) {
          const [ipHash, since] = a;
          const cnt = db.feedback.filter((r) => r.ip_hash === ipHash && r.created_ts >= since).length;
          return { results: [{ cnt }] };
        }
        if (normSql.includes("FROM spot_feedback ORDER BY created_ts DESC")) {
          const rows = [...db.feedback].sort((x, y) => y.created_ts - x.created_ts);
          return { results: rows };
        }
        if (normSql.startsWith("SELECT score FROM daily_scores WHERE date_key = ? AND ip_hash = ?")) {
          const [dateKey, ipHash] = a;
          const found = db.dailyScores.find((r) => r.date_key === dateKey && r.ip_hash === ipHash);
          return { results: found ? [{ score: found.score }] : [] };
        }
        if (normSql.includes("FROM daily_scores WHERE date_key = ?")) {
          const hasScore = a.length === 3;
          const dateKey = hasScore ? a[2] : a[0];
          const targetScore = hasScore ? Number(a[0]) : null;
          const rows = db.dailyScores.filter((r) => r.date_key === dateKey);
          const total = rows.length;
          const avg_score = total > 0 ? rows.reduce((acc, r) => acc + r.score, 0) / total : null;
          const below_cnt = hasScore ? rows.filter((r) => r.score < targetScore).length : 0;
          const equal_cnt = hasScore ? rows.filter((r) => r.score === targetScore).length : 0;
          return { results: [{ total, avg_score, below_cnt, equal_cnt }] };
        }
        if (normSql.includes("FROM submissions WHERE status = ?")) {
          const [status] = a;
          const rows = [...db.submissions.values()]
            .filter((r) => r.status === status)
            .sort((x, y) => y.created_ts - x.created_ts);
          return { results: rows };
        }
        if (normSql.includes("FROM submissions ORDER BY created_ts DESC")) {
          const rows = [...db.submissions.values()].sort((x, y) => y.created_ts - x.created_ts);
          return { results: rows };
        }
        if (normSql.includes("FROM submissions WHERE id = ?")) {
          const row = db.submissions.get(a[0]);
          return { results: row ? [row] : [] };
        }
        if (normSql.includes("FROM submission_files WHERE submission_id = ?")) {
          const rows = db.files
            .filter((f) => f.submission_id === a[0])
            .sort((x, y) => (x.kind < y.kind ? -1 : x.kind > y.kind ? 1 : x.seq - y.seq));
          return { results: rows };
        }
        throw new Error(`Unhandled SELECT in MockD1: ${normSql}`);
      },
      async run() {
        const a = this._args;
        if (normSql.startsWith("INSERT INTO submissions")) {
          const [
            id, created_at, created_ts, mode, remake_spot_id,
            author, author_url, difficulty, quality_tier, source_type,
            uid_masked, blind_review, spot_title, note, frame_count, has_map_shot, total_kb, ip_hash,
          ] = a;
          db.submissions.set(id, {
            id, created_at, created_ts, status: "pending", mode, remake_spot_id,
            author, author_url, difficulty, quality_tier, source_type,
            uid_masked, blind_review, spot_title, note, frame_count, has_map_shot, total_kb, ip_hash,
          });
          return { success: true };
        }
        if (normSql.startsWith("INSERT INTO spot_feedback")) {
          const [spot_id, category, comment, created_at, created_ts, ip_hash] = a;
          db.feedback.push({
            id: db._fbSeq++,
            spot_id,
            category,
            comment,
            created_at,
            created_ts,
            ip_hash,
          });
          return { success: true };
        }
        if (normSql.startsWith("DELETE FROM spot_feedback WHERE spot_id = ?")) {
          db.feedback = db.feedback.filter((f) => f.spot_id !== a[0]);
          return { success: true };
        }
        if (normSql.startsWith("INSERT OR IGNORE INTO daily_scores")) {
          const [date_key, ip_hash, score, max_score, created_at, created_ts] = a;
          const dup = db.dailyScores.find((r) => r.date_key === date_key && r.ip_hash === ip_hash);
          if (!dup) {
            db.dailyScores.push({ date_key, ip_hash, score, max_score, created_at, created_ts });
          }
          return { success: true };
        }
        if (normSql.startsWith("INSERT INTO submission_files") && normSql.includes("'frame'")) {
          const [submission_id, seq, ext, data_url, size_bytes] = a;
          db.files.push({ submission_id, kind: "frame", seq, ext, data_url, size_bytes });
          return { success: true };
        }
        if (normSql.startsWith("INSERT INTO submission_files") && normSql.includes("'map'")) {
          const [submission_id, ext, data_url, size_bytes] = a;
          db.files.push({ submission_id, kind: "map", seq: 0, ext, data_url, size_bytes });
          return { success: true };
        }
        if (normSql.startsWith("INSERT INTO rate_limits")) {
          const [ip_hash, created_ts] = a;
          db.rateLimits.push({ ip_hash, created_ts });
          return { success: true };
        }
        if (normSql.startsWith("DELETE FROM submission_files WHERE submission_id = ?")) {
          db.files = db.files.filter((f) => f.submission_id !== a[0]);
          return { success: true };
        }
        if (normSql.startsWith("DELETE FROM submissions WHERE id = ?")) {
          db.submissions.delete(a[0]);
          return { success: true };
        }
        if (normSql === "DELETE FROM daily_scores") {
          db.dailyScores = [];
          return { success: true };
        }
        if (normSql === "DELETE FROM spot_feedback") {
          db.feedback = [];
          return { success: true };
        }
        if (normSql === "DELETE FROM submission_files") {
          db.files = [];
          return { success: true };
        }
        if (normSql === "DELETE FROM submissions") {
          db.submissions.clear();
          return { success: true };
        }
        if (normSql === "DELETE FROM rate_limits") {
          db.rateLimits = [];
          return { success: true };
        }
        throw new Error(`Unhandled RUN in MockD1: ${normSql}`);
      },
    };
  }

  async batch(stmts) {
    const out = [];
    for (const s of stmts) {
      out.push(await s.run());
    }
    return out;
  }
}

test("validateImageDataUrl rejects spoofed magic headers and oversized images", () => {
  const spoofed = `data:image/jpeg;base64,${Buffer.alloc(120, 0x41).toString("base64")}`;
  assert.equal(validateImageDataUrl(spoofed, 409600).ok, false);

  const okJpg = validateImageDataUrl(makeFakeJpegDataUrl(200), 409600);
  assert.equal(okJpg.ok, true);
  assert.equal(okJpg.ext, "jpg");
  assert.equal(okJpg.sizeBytes, 200);

  const tooBig = validateImageDataUrl(makeFakeJpegDataUrl(500), 300);
  assert.equal(tooBig.ok, false);
});

test("validateSubmissionPayload rejects unsafe authorUrl and missing mapShot in new mode", () => {
  const badUrl = validateSubmissionPayload(makeValidSubmission({ authorUrl: "javascript:alert(1)" }));
  assert.equal(badUrl.ok, false);

  const noMap = validateSubmissionPayload(makeValidSubmission({ mapShot: "" }));
  assert.equal(noMap.ok, false);

  const remakeOk = validateSubmissionPayload(
    makeValidSubmission({ mode: "remake", remakeSpotId: "spot_test_01", mapShot: "" }),
  );
  assert.equal(remakeOk.ok, true);
});

test("end-to-end submit, chunked D1 storage, rate limit, admin blind list, fetch, and delete", async () => {
  const db = new MockD1();
  const env = {
    DB: db,
    ADMIN_TOKEN: "super-secret-admin-token-123456",
    IP_SALT: "random-salt-xyz",
    ALLOWED_ORIGINS: "https://tuxun.example.com",
    MAX_SUBMISSIONS_PER_HOUR: "2",
    MAX_SUBMISSIONS_PER_DAY: "5",
  };

  // Health & CORS preflight
  const healthRes = await worker.fetch(new Request("https://api.example.com/v1/health"), env);
  assert.equal(healthRes.status, 200);
  assert.equal((await healthRes.json()).ok, true);

  const optRes = await worker.fetch(
    new Request("https://api.example.com/v1/submissions", {
      method: "OPTIONS",
      headers: { Origin: "https://tuxun.example.com" },
    }),
    env,
  );
  assert.equal(optRes.status, 204);
  assert.equal(optRes.headers.get("Access-Control-Allow-Origin"), "https://tuxun.example.com");

  // Disallowed origin rejected with 403
  const badOriginRes = await worker.fetch(
    new Request("https://api.example.com/v1/submissions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://evil.example.com",
      },
      body: JSON.stringify(makeValidSubmission()),
    }),
    env,
  );
  assert.equal(badOriginRes.status, 403);

  // Valid submission #1
  const sub1Res = await worker.fetch(
    new Request("https://api.example.com/v1/submissions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://tuxun.example.com",
        "CF-Connecting-IP": "203.0.113.10",
      },
      body: JSON.stringify(makeValidSubmission()),
    }),
    env,
  );
  assert.equal(sub1Res.status, 201);
  const sub1Json = await sub1Res.json();
  assert.equal(sub1Json.ok, true);
  assert.equal(sub1Json.frameCount, 4);
  assert.equal(sub1Json.blindReview, true);
  assert.equal(db.submissions.size, 1);
  assert.equal(db.files.length, 5); // 4 frames + 1 map

  // Plaintext IP must never be stored
  const storedRow = db.submissions.get(sub1Json.id);
  assert.notEqual(storedRow.ip_hash, "203.0.113.10");
  assert.equal(storedRow.ip_hash.length, 32);

  // Valid submission #2 from same IP succeeds, #3 hits hourly limit (2)
  const sub2Res = await worker.fetch(
    new Request("https://api.example.com/v1/submissions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://tuxun.example.com",
        "CF-Connecting-IP": "203.0.113.10",
      },
      body: JSON.stringify(makeValidSubmission({ author: "二号摄影师" })),
    }),
    env,
  );
  assert.equal(sub2Res.status, 201);

  const sub3Res = await worker.fetch(
    new Request("https://api.example.com/v1/submissions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://tuxun.example.com",
        "CF-Connecting-IP": "203.0.113.10",
      },
      body: JSON.stringify(makeValidSubmission({ author: "三号触发限流" })),
    }),
    env,
  );
  assert.equal(sub3Res.status, 429);

  // Admin auth checks
  const unauthRes = await worker.fetch(new Request("https://api.example.com/v1/admin/submissions"), env);
  assert.equal(unauthRes.status, 401);

  const blindListRes = await worker.fetch(
    new Request("https://api.example.com/v1/admin/submissions?blind=1", {
      headers: { Authorization: `Bearer ${env.ADMIN_TOKEN}` },
    }),
    env,
  );
  assert.equal(blindListRes.status, 200);
  const blindList = await blindListRes.json();
  assert.equal(blindList.count, 2);
  assert.equal(blindList.submissions[0].note, "[盲审模式已隐藏备注]");

  // Fetch full submission + files
  const detailRes = await worker.fetch(
    new Request(`https://api.example.com/v1/admin/submissions/${sub1Json.id}`, {
      headers: { Authorization: `Bearer ${env.ADMIN_TOKEN}` },
    }),
    env,
  );
  assert.equal(detailRes.status, 200);
  const detail = await detailRes.json();
  assert.equal(detail.submission.id, sub1Json.id);
  assert.equal(detail.files.length, 5);
  assert.equal(detail.files.filter((f) => f.kind === "frame").length, 4);
  assert.equal(detail.files.filter((f) => f.kind === "map").length, 1);

  // Delete submission to reclaim D1 storage
  const delRes = await worker.fetch(
    new Request(`https://api.example.com/v1/admin/submissions/${sub1Json.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${env.ADMIN_TOKEN}` },
    }),
    env,
  );
  assert.equal(delRes.status, 200);
  assert.equal(db.submissions.has(sub1Json.id), false);
  assert.equal(db.files.filter((f) => f.submission_id === sub1Json.id).length, 0);
});

test("spot feedback submission, dedupe rate limit, ranking aggregation, and admin clear", async () => {
  const db = new MockD1();
  const env = {
    DB: db,
    ADMIN_TOKEN: "super-secret-admin-token-123456",
    IP_SALT: "random-salt-xyz",
    ALLOWED_ORIGINS: "https://tuxun.example.com",
  };

  const postFb = (ip, body) =>
    worker.fetch(
      new Request("https://api.example.com/v1/feedback", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://tuxun.example.com",
          "CF-Connecting-IP": ip,
        },
        body: JSON.stringify(body),
      }),
      env,
    );

  // Two players report spot_bad_01, one reports spot_ok_02
  assert.equal((await postFb("198.51.100.1", { spotId: "spot_bad_01", category: "coord_wrong", comment: "偏移了半条街" })).status, 201);
  // Same IP repeating same spot within 10 min is rate-limited
  assert.equal((await postFb("198.51.100.1", { spotId: "spot_bad_01", category: "coord_wrong", comment: "重复点" })).status, 429);
  assert.equal((await postFb("198.51.100.2", { spotId: "spot_bad_01", category: "pano_glitch", comment: "有接缝" })).status, 201);
  assert.equal((await postFb("198.51.100.3", { spotId: "spot_ok_02", category: "diff_wrong", comment: "太简单了" })).status, 201);

  // Admin summary ranked by count desc
  const listRes = await worker.fetch(
    new Request("https://api.example.com/v1/admin/feedback", {
      headers: { Authorization: `Bearer ${env.ADMIN_TOKEN}` },
    }),
    env,
  );
  assert.equal(listRes.status, 200);
  const data = await listRes.json();
  assert.equal(data.totalFeedback, 3);
  assert.equal(data.summary[0].spotId, "spot_bad_01");
  assert.equal(data.summary[0].totalCount, 2);
  assert.equal(data.summary[0].byCategory.coord_wrong, 1);
  assert.equal(data.summary[0].byCategory.pano_glitch, 1);
  assert.equal(data.summary[1].spotId, "spot_ok_02");

  // Clear feedback for spot_bad_01 after fixing it
  const clearRes = await worker.fetch(
    new Request("https://api.example.com/v1/admin/feedback/spot_bad_01", {
      method: "DELETE",
      headers: { Authorization: `Bearer ${env.ADMIN_TOKEN}` },
    }),
    env,
  );
  assert.equal(clearRes.status, 200);
  assert.equal(db.feedback.filter((f) => f.spot_id === "spot_bad_01").length, 0);
});

test("daily challenge scores lock first run per IP and compute average and beatPercent", async () => {
  const db = new MockD1();
  const env = {
    DB: db,
    ADMIN_TOKEN: "super-secret-admin-token-123456",
    IP_SALT: "random-salt-xyz",
    ALLOWED_ORIGINS: "https://tuxun.example.com",
  };
  const nowUtc8 = new Date(Date.now() + 8 * 3600 * 1000);
  const todayKey = nowUtc8.toISOString().slice(0, 10);

  const postScore = (ip, body) =>
    worker.fetch(
      new Request("https://api.example.com/v1/daily/score", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://tuxun.example.com",
          "CF-Connecting-IP": ip,
        },
        body: JSON.stringify(body),
      }),
      env,
    );

  // Reject out-of-range score and far-future date
  assert.equal((await postScore("203.0.113.1", { dateKey: todayKey, score: 30000, maxScore: 25000 })).status, 400);
  assert.equal((await postScore("203.0.113.1", { dateKey: "2099-01-01", score: 15000, maxScore: 25000 })).status, 400);

  // Player 1 first run: 10000 -> sole player => 100%
  const r1 = await postScore("203.0.113.1", { dateKey: todayKey, score: 10000, maxScore: 25000 });
  assert.equal(r1.status, 201);
  const d1 = await r1.json();
  assert.equal(d1.totalPlayers, 1);
  assert.equal(d1.avgScore, 10000);
  assert.equal(d1.beatPercent, 100);
  assert.equal(d1.alreadyRecorded, false);

  // Player 2 first run: 20000 -> beats 1/1 other => 100%, avg 15000
  const r2 = await postScore("203.0.113.2", { dateKey: todayKey, score: 20000, maxScore: 25000 });
  assert.equal(r2.status, 201);
  const d2 = await r2.json();
  assert.equal(d2.totalPlayers, 2);
  assert.equal(d2.avgScore, 15000);
  assert.equal(d2.beatPercent, 100);

  // Player 3 first run: 15000 -> beats 1/2 others => 50%, avg 15000
  const r3 = await postScore("203.0.113.3", { dateKey: todayKey, score: 15000, maxScore: 25000 });
  assert.equal(r3.status, 201);
  const d3 = await r3.json();
  assert.equal(d3.totalPlayers, 3);
  assert.equal(d3.avgScore, 15000);
  assert.equal(d3.beatPercent, 50);

  // Player 1 replays with 25000 -> must NOT overwrite official first run (10000)
  const r1Replay = await postScore("203.0.113.1", { dateKey: todayKey, score: 25000, maxScore: 25000 });
  assert.equal(r1Replay.status, 200);
  const d1Replay = await r1Replay.json();
  assert.equal(d1Replay.alreadyRecorded, true);
  assert.equal(d1Replay.officialScore, 10000);
  assert.equal(d1Replay.totalPlayers, 3);
  assert.equal(d1Replay.beatPercent, 0);

  // Public GET /v1/daily/stats
  const statsRes = await worker.fetch(
    new Request(`https://api.example.com/v1/daily/stats?date=${todayKey}&score=18000`),
    env,
  );
  assert.equal(statsRes.status, 200);
  const stats = await statsRes.json();
  assert.equal(stats.totalPlayers, 3);
  assert.equal(stats.avgScore, 15000);
  assert.equal(stats.beatPercent, 66.7);

  // Protected reset-beta requires both ADMIN_TOKEN and exact confirm phrase
  const resetNoConfirm = await worker.fetch(
    new Request("https://api.example.com/v1/admin/reset-beta", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.ADMIN_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ confirm: "NOPE" }),
    }),
    env,
  );
  assert.equal(resetNoConfirm.status, 400);

  const resetOk = await worker.fetch(
    new Request("https://api.example.com/v1/admin/reset-beta", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.ADMIN_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ confirm: "RESET_ALL_BETA_DATA", scopes: ["daily_scores"] }),
    }),
    env,
  );
  assert.equal(resetOk.status, 200);
  assert.equal(db.dailyScores.length, 0);
});
