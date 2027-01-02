-- NTE Tuxun Cloud Submission Schema (Pure Cloudflare D1, Zero R2 / No Credit Card)
-- Each panorama frame and map screenshot is stored in its own row in submission_files
-- so every row stays safely under Cloudflare D1's 1 MB row limit.

CREATE TABLE IF NOT EXISTS submissions (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  created_ts INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  mode TEXT NOT NULL,
  remake_spot_id TEXT,
  author TEXT NOT NULL,
  author_url TEXT,
  difficulty TEXT NOT NULL,
  quality_tier TEXT NOT NULL,
  source_type TEXT NOT NULL,
  uid_masked INTEGER NOT NULL DEFAULT 1,
  blind_review INTEGER NOT NULL DEFAULT 1,
  spot_title TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  frame_count INTEGER NOT NULL,
  has_map_shot INTEGER NOT NULL DEFAULT 0,
  total_kb REAL NOT NULL,
  ip_hash TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_submissions_status_created
  ON submissions(status, created_ts DESC);

CREATE TABLE IF NOT EXISTS submission_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  submission_id TEXT NOT NULL,
  kind TEXT NOT NULL,       -- 'frame' | 'map'
  seq INTEGER NOT NULL,     -- 1..N for frames, 0 for map
  ext TEXT NOT NULL,        -- 'jpg' | 'png' | 'webp'
  data_url TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  FOREIGN KEY (submission_id) REFERENCES submissions(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_submission_files_sub
  ON submission_files(submission_id, kind, seq);

CREATE TABLE IF NOT EXISTS rate_limits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ip_hash TEXT NOT NULL,
  created_ts INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rate_limits_ip_ts
  ON rate_limits(ip_hash, created_ts DESC);

-- 单题玩家反馈 / 吐槽聚合表（按吐槽数自动定位劣质题 / 歪坐标 / 难度标错）
CREATE TABLE IF NOT EXISTS spot_feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  spot_id TEXT NOT NULL,
  category TEXT NOT NULL,   -- 'coord_wrong' | 'pano_glitch' | 'diff_wrong' | 'hint_issue' | 'other'
  comment TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  created_ts INTEGER NOT NULL,
  ip_hash TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_feedback_spot_ts
  ON spot_feedback(spot_id, created_ts DESC);

CREATE INDEX IF NOT EXISTS idx_feedback_ip_ts
  ON spot_feedback(ip_hash, created_ts DESC);

-- 每日一考全网匿名首通成绩分布表（按 date_key + ip_hash 每日仅计首通分，防刷榜）
CREATE TABLE IF NOT EXISTS daily_scores (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date_key TEXT NOT NULL,
  ip_hash TEXT NOT NULL,
  score INTEGER NOT NULL,
  max_score INTEGER NOT NULL DEFAULT 25000,
  created_at TEXT NOT NULL,
  created_ts INTEGER NOT NULL,
  UNIQUE(date_key, ip_hash)
);

CREATE INDEX IF NOT EXISTS idx_daily_scores_date_score
  ON daily_scores(date_key, score);
