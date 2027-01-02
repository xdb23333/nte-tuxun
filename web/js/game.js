/**
 * 异环街溜子之战·海特洛市 单人经典 5 轮正式游玩页主控逻辑。
 * 纯静态运行：仅读取 ./assets/map/map_meta.json 与 ./data/spots.json，零后端依赖。
 */

import { PanoViewer } from './pano-viewer.js';
import { HethereauMapCanvas } from './map-canvas.js';
import { downloadShareCardPng, renderShareCardCanvas } from './share-card.js';
import { initSubmitModal } from './submit-modal.js';
import {
  DIFFICULTY_META,
  MAX_ROUND_SCORE,
  aggregateContributorLeaderboard,
  buildBilibiliEmojiShareText,
  buildChallengeUrl,
  buildShareText,
  computeExplorationStats,
  computeGrade,
  computeNormalizedDistance,
  computeRoundScore,
  decodeChallengeToken,
  filterSpotsByCity,
  filterSpotsByDifficulty,
  formatDistanceMeters,
  formatHeadingDeg,
  formatSpotCredits,
  getChinaDateKey,
  getDailyInitialHeadingDeg,
  getDifficultyLabel,
  getSpotAssistantHints,
  sampleDailySpots,
  sampleRoundSpots,
} from './scoring.js';

const BEST_STORAGE_KEY = 'nte_tuxun_best_v1';
const PROGRESS_STORAGE_KEY = 'nte_tuxun_progress_v1';
const DAILY_STORAGE_KEY = 'nte_tuxun_daily_v1';
const TIPS_STORAGE_KEY = 'nte_tuxun_tips_seen_v1';
const RESUME_STORAGE_KEY = 'nte_tuxun_resume_v1';
const RESUME_TTL_MS = 6 * 3600 * 1000;
const DEFAULT_CITY_ID = 'hethereau';
const DESIRED_ROUNDS = 5;
const TIMED_SECONDS = 60;

const COMPASS_MARKS = [
  { deg: 0, label: 'N', cls: 'cardinal north' },
  { deg: 45, label: 'NE', cls: '' },
  { deg: 90, label: 'E', cls: 'cardinal' },
  { deg: 135, label: 'SE', cls: '' },
  { deg: 180, label: 'S', cls: 'cardinal' },
  { deg: 225, label: 'SW', cls: '' },
  { deg: 270, label: 'W', cls: 'cardinal' },
  { deg: 315, label: 'NW', cls: '' },
];

const dom = {
  panoCanvas: document.getElementById('panoCanvas'),
  panoLoading: document.getElementById('panoLoading'),
  panoSpinner: document.getElementById('panoSpinner'),
  panoLoadingText: document.getElementById('panoLoadingText'),
  btnRetryPano: document.getElementById('btnRetryPano'),
  firstRunTipsBanner: document.getElementById('firstRunTipsBanner'),
  btnCloseFirstTips: document.getElementById('btnCloseFirstTips'),
  compassWrap: document.getElementById('compassWrap'),
  compassTrack: document.getElementById('compassTrack'),
  compassDeg: document.getElementById('compassDeg'),
  playingHud: document.getElementById('playingHud'),
  hudModeBadge: document.getElementById('hudModeBadge'),
  hudRound: document.getElementById('hudRound'),
  hudScore: document.getElementById('hudScore'),
  hudTimerDivider: document.getElementById('hudTimerDivider'),
  hudTimerWrap: document.getElementById('hudTimerWrap'),
  hudTimer: document.getElementById('hudTimer'),
  btnResetPano: document.getElementById('btnResetPano'),
  btnBackMenu: document.getElementById('btnBackMenu'),
  yermuAssistant: document.getElementById('yermuAssistant'),
  yermuBubble: document.getElementById('yermuBubble'),
  yermuBubbleBody: document.getElementById('yermuBubbleBody'),
  yermuProgress: document.getElementById('yermuProgress'),
  btnYermuClose: document.getElementById('btnYermuClose'),
  btnYermuMore: document.getElementById('btnYermuMore'),
  btnYermuHint: document.getElementById('btnYermuHint'),
  yermuPill: document.getElementById('yermuPill'),
  mobileMapFab: document.getElementById('mobileMapFab'),
  btnMobileMapOpen: document.getElementById('btnMobileMapOpen'),
  btnMobileQuickSubmit: document.getElementById('btnMobileQuickSubmit'),
  btnMobileMapClose: document.getElementById('btnMobileMapClose'),
  minimapDock: document.getElementById('minimapDock'),
  playMapCanvas: document.getElementById('playMapCanvas'),
  btnFocusCity: document.getElementById('btnFocusCity'),
  btnPinMap: document.getElementById('btnPinMap'),
  pinStatus: document.getElementById('pinStatus'),
  btnSubmitGuess: document.getElementById('btnSubmitGuess'),
  startOverlay: document.getElementById('startOverlay'),
  statSpotCount: document.getElementById('statSpotCount'),
  statExploration: document.getElementById('statExploration'),
  statRoundCount: document.getElementById('statRoundCount'),
  statBestScore: document.getElementById('statBestScore'),
  btnResetProgress: document.getElementById('btnResetProgress'),
  diffPills: document.getElementById('diffPills'),
  modeRelax: document.getElementById('modeRelax'),
  modeTimed: document.getElementById('modeTimed'),
  challengeBanner: document.getElementById('challengeBanner'),
  challengeBannerText: document.getElementById('challengeBannerText'),
  btnExitChallenge: document.getElementById('btnExitChallenge'),
  poolNotice: document.getElementById('poolNotice'),
  btnStartGame: document.getElementById('btnStartGame'),
  btnStartDaily: document.getElementById('btnStartDaily'),
  dailyDateSubtitle: document.getElementById('dailyDateSubtitle'),
  dailyStatusBadge: document.getElementById('dailyStatusBadge'),
  linkLocalEditor: document.getElementById('linkLocalEditor'),
  btnOpenGuide: document.getElementById('btnOpenGuide'),
  btnOpenGuideFooter: document.getElementById('btnOpenGuideFooter'),
  guideOverlay: document.getElementById('guideOverlay'),
  btnCloseGuide: document.getElementById('btnCloseGuide'),
  btnGuideStartNow: document.getElementById('btnGuideStartNow'),
  resumeBanner: document.getElementById('resumeBanner'),
  resumeBannerText: document.getElementById('resumeBannerText'),
  btnResumeSession: document.getElementById('btnResumeSession'),
  btnDiscardSession: document.getElementById('btnDiscardSession'),
  linkAuthorBilibili: document.getElementById('linkAuthorBilibili'),
  linkTutorialVideo: document.getElementById('linkTutorialVideo'),
  btnOpenCredits: document.getElementById('btnOpenCredits'),
  icpFooterBar: document.getElementById('icpFooterBar'),
  btnOpenPackBuilder: document.getElementById('btnOpenPackBuilder'),
  btnOpenContribute: document.getElementById('btnOpenContribute'),
  contribCreditsSummary: document.getElementById('contribCreditsSummary'),
  btnOpenCreditsFromSubmit: document.getElementById('btnOpenCreditsFromSubmit'),
  creditsOverlay: document.getElementById('creditsOverlay'),
  btnCloseCredits: document.getElementById('btnCloseCredits'),
  creditsFounderCard: document.getElementById('creditsFounderCard'),
  creditsList: document.getElementById('creditsList'),
  btnCreditsToSubmit: document.getElementById('btnCreditsToSubmit'),
  roundResultOverlay: document.getElementById('roundResultOverlay'),
  resultMapCanvas: document.getElementById('resultMapCanvas'),
  resRoundBadge: document.getElementById('resRoundBadge'),
  resScore: document.getElementById('resScore'),
  resScoreBar: document.getElementById('resScoreBar'),
  resDistanceText: document.getElementById('resDistanceText'),
  resSpotTitle: document.getElementById('resSpotTitle'),
  resSpotDistrict: document.getElementById('resSpotDistrict'),
  resSpotCredit: document.getElementById('resSpotCredit'),
  resSpotHint: document.getElementById('resSpotHint'),
  resSpotTags: document.getElementById('resSpotTags'),
  btnClaimRemake: document.getElementById('btnClaimRemake'),
  btnOpenSpotFeedback: document.getElementById('btnOpenSpotFeedback'),
  btnNextRound: document.getElementById('btnNextRound'),
  summaryOverlay: document.getElementById('summaryOverlay'),
  summaryMapCanvas: document.getElementById('summaryMapCanvas'),
  sumHeaderBadge: document.getElementById('sumHeaderBadge'),
  sumGrade: document.getElementById('sumGrade'),
  sumGradeLabel: document.getElementById('sumGradeLabel'),
  sumScoreLine: document.getElementById('sumScoreLine'),
  sumBestNotice: document.getElementById('sumBestNotice'),
  sumDailyGlobalNotice: document.getElementById('sumDailyGlobalNotice'),
  sumChallengeResult: document.getElementById('sumChallengeResult'),
  sumRoundList: document.getElementById('sumRoundList'),
  btnCopyShare: document.getElementById('btnCopyShare'),
  btnCopyChallenge: document.getElementById('btnCopyChallenge'),
  btnSaveCard: document.getElementById('btnSaveCard'),
  shareCardOverlay: document.getElementById('shareCardOverlay'),
  shareCardPreviewImg: document.getElementById('shareCardPreviewImg'),
  btnCloseShareCard: document.getElementById('btnCloseShareCard'),
  btnDownloadShareCard: document.getElementById('btnDownloadShareCard'),
  btnCopyShareFromModal: document.getElementById('btnCopyShareFromModal'),
  btnPlayAgain: document.getElementById('btnPlayAgain'),
  btnSummaryMenu: document.getElementById('btnSummaryMenu'),
  packOverlay: document.getElementById('packOverlay'),
  btnClosePack: document.getElementById('btnClosePack'),
  packSearchInput: document.getElementById('packSearchInput'),
  packDiffFilter: document.getElementById('packDiffFilter'),
  packAuthorInput: document.getElementById('packAuthorInput'),
  packSpotList: document.getElementById('packSpotList'),
  packSelectedInfo: document.getElementById('packSelectedInfo'),
  btnPackClear: document.getElementById('btnPackClear'),
  btnPackCopyLink: document.getElementById('btnPackCopyLink'),
  contributeOverlay: document.getElementById('contributeOverlay'),
  btnCloseContribute: document.getElementById('btnCloseContribute'),
  contribTargetBanner: document.getElementById('contribTargetBanner'),
  contribTargetText: document.getElementById('contribTargetText'),
  btnClearContribTarget: document.getElementById('btnClearContribTarget'),
  btnCopyContribTpl: document.getElementById('btnCopyContribTpl'),
  feedbackOverlay: document.getElementById('feedbackOverlay'),
  feedbackSpotInfo: document.getElementById('feedbackSpotInfo'),
  feedbackCatPills: document.getElementById('feedbackCatPills'),
  feedbackCommentInput: document.getElementById('feedbackCommentInput'),
  feedbackError: document.getElementById('feedbackError'),
  feedbackChannelHint: document.getElementById('feedbackChannelHint'),
  btnCloseFeedback: document.getElementById('btnCloseFeedback'),
  btnSubmitFeedback: document.getElementById('btnSubmitFeedback'),
  toast: document.getElementById('toast'),
};

const app = {
  phase: 'start', // 'start' | 'playing' | 'round-result' | 'summary'
  cities: [],
  activeCity: null,
  mapMeta: null,
  allSpots: [],
  siteConfig: {},
  pendingResume: null,
  dailyTodayStats: null,
  lastDailyGlobalStats: null,
  firstTipsTimer: null,
  currentRoundHeadingDeg: 0,
  playedIds: new Set(),
  difficulty: 'regular',
  timedMode: false,
  incomingChallenge: null, // decoded from ?challenge=...
  activeChallenge: null,   // challenge used in current run
  activeDailyDateKey: null, // YYYY-MM-DD when playing Daily Challenge
  activeDailyAttemptNo: 1,  // 1 = 当日首通, >=2 = 复盘重刷
  lastShareCardCanvas: null,
  lastShareCardFilename: 'nte-tuxun-score.png',
  feedbackTargetSpot: null,
  feedbackCategory: 'other',
  feedbackBusy: false,
  preloadedImageUrls: new Set(),
  packSelectedIds: [],
  contribTargetSpot: null, // optional spot targeted for 4K remake
  rounds: [],
  currentIndex: 0,
  roundToken: 0,
  results: [],
  currentPin: null,
  currentHints: [],
  revealedHintCount: 0,
  yermuBubbleOpen: false,
  timerLeft: TIMED_SECONDS,
  timerHandle: null,
  panoViewer: null,
  playMap: null,
  resultMap: null,
  summaryMap: null,
  compassEls: [],
  toastHandle: null,
};

function showToast(msg) {
  dom.toast.textContent = msg;
  dom.toast.classList.remove('hidden');
  clearTimeout(app.toastHandle);
  app.toastHandle = setTimeout(() => dom.toast.classList.add('hidden'), 2400);
}

function readBestScore(maxScore, difficulty = 'all') {
  try {
    const raw = localStorage.getItem(BEST_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.byDiffMax === 'object' && parsed.byDiffMax !== null) {
      const val = parsed.byDiffMax[`${difficulty}_${maxScore}`];
      if (Number.isFinite(val)) return { score: val, maxScore };
    }
    if (difficulty === 'all' && parsed && typeof parsed.byMax === 'object' && parsed.byMax !== null) {
      const val = parsed.byMax[String(maxScore)];
      return Number.isFinite(val) ? { score: val, maxScore } : null;
    }
    if (
      difficulty === 'all' &&
      parsed &&
      Number.isFinite(parsed.score) &&
      Number.isFinite(parsed.maxScore) &&
      parsed.maxScore === maxScore
    ) {
      return { score: parsed.score, maxScore: parsed.maxScore };
    }
    return null;
  } catch (_) {
    return null;
  }
}

function writeBestScore(score, maxScore, difficulty = 'all') {
  try {
    let store = { byMax: {}, byDiffMax: {} };
    const raw = localStorage.getItem(BEST_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        store = {
          ...parsed,
          byMax: parsed.byMax && typeof parsed.byMax === 'object' ? parsed.byMax : {},
          byDiffMax: parsed.byDiffMax && typeof parsed.byDiffMax === 'object' ? parsed.byDiffMax : {},
        };
      }
    }
    store.byDiffMax[`${difficulty}_${maxScore}`] = score;
    if (difficulty === 'all') {
      store.byMax[String(maxScore)] = score;
    }
    store.updatedAt = Date.now();
    localStorage.setItem(BEST_STORAGE_KEY, JSON.stringify(store));
  } catch (_) {
    // ignore private browsing quota errors
  }
}

function readDailyRecord(dateKey) {
  try {
    const raw = localStorage.getItem(DAILY_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || parsed.dateKey !== dateKey) return null;
    const firstScore = Number.isFinite(parsed.firstScore)
      ? parsed.firstScore
      : Number.isFinite(parsed.score)
        ? parsed.score
        : null;
    if (firstScore === null) return null;
    return {
      dateKey,
      firstScore,
      firstGrade: parsed.firstGrade || parsed.grade || 'A',
      firstLabel: parsed.firstLabel || parsed.label || '',
      bestPracticeScore: Number.isFinite(parsed.bestPracticeScore)
        ? parsed.bestPracticeScore
        : firstScore,
      maxScore: Number.isFinite(parsed.maxScore) ? parsed.maxScore : 25000,
      attempts: Number.isFinite(parsed.attempts) && parsed.attempts >= 1 ? parsed.attempts : 1,
    };
  } catch (_) {
    return null;
  }
}

function writeDailyRecord(dateKey, score, maxScore, gradeInfo) {
  try {
    const prev = readDailyRecord(dateKey);
    const isFirstRun = !prev;
    const nextRecord = isFirstRun
      ? {
          dateKey,
          firstScore: score,
          firstGrade: gradeInfo.grade,
          firstLabel: gradeInfo.label,
          bestPracticeScore: score,
          score,
          grade: gradeInfo.grade,
          label: gradeInfo.label,
          maxScore,
          attempts: 1,
          updatedAt: Date.now(),
        }
      : {
          dateKey,
          firstScore: prev.firstScore,
          firstGrade: prev.firstGrade,
          firstLabel: prev.firstLabel,
          bestPracticeScore: Math.max(prev.bestPracticeScore, score),
          score: prev.firstScore,
          grade: prev.firstGrade,
          label: prev.firstLabel,
          maxScore,
          attempts: prev.attempts + 1,
          updatedAt: Date.now(),
        };
    localStorage.setItem(DAILY_STORAGE_KEY, JSON.stringify(nextRecord));
    return { isFirstRun, record: nextRecord };
  } catch (_) {
    return { isFirstRun: true, record: null };
  }
}

function setPanoLoading(visible, text = '正在前往海特洛街区…', options = {}) {
  if (!dom.panoLoading) return;
  const isError = Boolean(options && options.isError);
  if (visible) {
    if (dom.panoLoadingText) dom.panoLoadingText.textContent = text;
    if (dom.panoSpinner) dom.panoSpinner.classList.toggle('hidden', isError);
    if (dom.btnRetryPano) dom.btnRetryPano.classList.toggle('hidden', !isError);
    dom.panoLoading.classList.toggle('is-error', isError);
    dom.panoLoading.classList.remove('hidden');
  } else {
    dom.panoLoading.classList.remove('is-error');
    if (dom.panoSpinner) dom.panoSpinner.classList.remove('hidden');
    if (dom.btnRetryPano) dom.btnRetryPano.classList.add('hidden');
    dom.panoLoading.classList.add('hidden');
  }
}

function hideFirstRunTips() {
  clearTimeout(app.firstTipsTimer);
  if (dom.firstRunTipsBanner) dom.firstRunTipsBanner.classList.add('hidden');
}

function maybeShowFirstRunTips() {
  if (!dom.firstRunTipsBanner) return;
  try {
    if (localStorage.getItem(TIPS_STORAGE_KEY) === '1') return;
    localStorage.setItem(TIPS_STORAGE_KEY, '1');
  } catch (_) {
    // ignore storage errors
  }
  dom.firstRunTipsBanner.classList.remove('hidden');
  clearTimeout(app.firstTipsTimer);
  app.firstTipsTimer = setTimeout(() => {
    hideFirstRunTips();
  }, 7500);
}

function getApiBase() {
  const fromSite = String((app.siteConfig && app.siteConfig.submitApiBase) || '').trim();
  if (fromSite) return fromSite.replace(/\/+$/, '');
  const cfg = submitModal && typeof submitModal.getConfig === 'function' ? submitModal.getConfig() : {};
  return String(cfg.submitApiBase || '').trim().replace(/\/+$/, '');
}

function renderIcpFooter() {
  if (!dom.icpFooterBar) return;
  const cfg = app.siteConfig || {};
  const icp = String(cfg.icpNumber || '').trim();
  const icpUrl = String(cfg.icpUrl || 'https://beian.miit.gov.cn/').trim();
  const police = String(cfg.policeIcp || '').trim();
  const policeUrl = String(cfg.policeIcpUrl || '').trim();

  if (!icp && !police) {
    dom.icpFooterBar.classList.add('hidden');
    dom.icpFooterBar.innerHTML = '';
    return;
  }

  const parts = [];
  if (icp) {
    const safeUrl = icpUrl.startsWith('https://') ? icpUrl : 'https://beian.miit.gov.cn/';
    parts.push(
      `<a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(icp)}</a>`,
    );
  }
  if (police) {
    if (policeUrl && policeUrl.startsWith('https://')) {
      parts.push(
        `<a href="${escapeHtml(policeUrl)}" target="_blank" rel="noopener noreferrer">🛡️ ${escapeHtml(police)}</a>`,
      );
    } else {
      parts.push(`<span>🛡️ ${escapeHtml(police)}</span>`);
    }
  }
  dom.icpFooterBar.innerHTML = parts.join('');
  dom.icpFooterBar.classList.remove('hidden');
}

function applyExternalConfigLinks() {
  const cfg = app.siteConfig || {};
  const authorUrl = String(cfg.authorBilibiliUrl || '').trim();
  if (dom.linkAuthorBilibili) {
    if (authorUrl && authorUrl.startsWith('https://')) {
      dom.linkAuthorBilibili.href = authorUrl;
      dom.linkAuthorBilibili.classList.remove('hidden');
    } else {
      dom.linkAuthorBilibili.classList.add('hidden');
    }
  }
  const tutorialUrl = String(cfg.tutorialVideoUrl || '').trim();
  if (dom.linkTutorialVideo) {
    if (tutorialUrl && tutorialUrl.startsWith('https://')) {
      dom.linkTutorialVideo.href = tutorialUrl;
      dom.linkTutorialVideo.classList.remove('hidden');
    } else {
      dom.linkTutorialVideo.classList.add('hidden');
    }
  }
}

function openGuideModal() {
  if (dom.guideOverlay) dom.guideOverlay.classList.remove('hidden');
}

function closeGuideModal() {
  if (dom.guideOverlay) dom.guideOverlay.classList.add('hidden');
}

function clearActiveSession() {
  app.pendingResume = null;
  try {
    localStorage.removeItem(RESUME_STORAGE_KEY);
  } catch (_) {
    // ignore storage errors
  }
  if (dom.resumeBanner) dom.resumeBanner.classList.add('hidden');
}

function saveActiveSession(nextIndex = app.currentIndex) {
  if (!Array.isArray(app.rounds) || app.rounds.length === 0) return;
  if (app.results.length >= app.rounds.length) {
    clearActiveSession();
    return;
  }
  try {
    const payload = {
      version: 1,
      savedAt: Date.now(),
      difficulty: app.difficulty,
      timedMode: app.timedMode,
      activeDailyDateKey: app.activeDailyDateKey,
      activeDailyAttemptNo: app.activeDailyAttemptNo,
      activeChallenge: app.activeChallenge
        ? {
            spotIds: app.activeChallenge.spots.map((s) => s.id),
            timedMode: Boolean(app.activeChallenge.timedMode),
            challengerScore: app.activeChallenge.challengerScore,
            challengerName: app.activeChallenge.challengerName || '',
          }
        : null,
      roundIds: app.rounds.map((s) => s.id),
      currentIndex: Math.min(nextIndex, app.rounds.length - 1),
      results: app.results.map((r) => ({
        roundIndex: r.roundIndex,
        spotId: r.spot.id,
        guess: r.guess,
        truth: r.truth,
        distance: r.distance,
        distanceText: r.distanceText,
        score: r.score,
        timedOut: Boolean(r.timedOut),
      })),
    };
    localStorage.setItem(RESUME_STORAGE_KEY, JSON.stringify(payload));
  } catch (_) {
    // ignore quota errors
  }
}

function loadPendingResumeSession() {
  try {
    const raw = localStorage.getItem(RESUME_STORAGE_KEY);
    if (!raw) return null;
    const saved = JSON.parse(raw);
    if (!saved || saved.version !== 1 || !Array.isArray(saved.roundIds) || saved.roundIds.length === 0) {
      return null;
    }
    if (!Number.isFinite(saved.savedAt) || Date.now() - saved.savedAt > RESUME_TTL_MS) {
      localStorage.removeItem(RESUME_STORAGE_KEY);
      return null;
    }
    if (saved.activeDailyDateKey && saved.activeDailyDateKey !== getChinaDateKey()) {
      localStorage.removeItem(RESUME_STORAGE_KEY);
      return null;
    }
    const spotMap = new Map(app.allSpots.map((s) => [s.id, s]));
    const rounds = saved.roundIds.map((id) => spotMap.get(id)).filter(Boolean);
    if (rounds.length !== saved.roundIds.length) {
      localStorage.removeItem(RESUME_STORAGE_KEY);
      return null;
    }
    const results = [];
    for (const r of Array.isArray(saved.results) ? saved.results : []) {
      const sp = spotMap.get(r.spotId);
      if (!sp) return null;
      results.push({
        roundIndex: Number(r.roundIndex) || results.length + 1,
        spot: sp,
        guess: r.guess || null,
        truth: r.truth || { x: sp.x, y: sp.y },
        distance: r.distance ?? null,
        distanceText: String(r.distanceText || ''),
        score: Number(r.score) || 0,
        timedOut: Boolean(r.timedOut),
      });
    }
    if (results.length >= rounds.length) {
      localStorage.removeItem(RESUME_STORAGE_KEY);
      return null;
    }
    const nextIdx = Math.min(Math.max(results.length, Number(saved.currentIndex) || 0), rounds.length - 1);
    return {
      difficulty: saved.difficulty || 'regular',
      timedMode: Boolean(saved.timedMode),
      activeDailyDateKey: saved.activeDailyDateKey || null,
      activeDailyAttemptNo: Number(saved.activeDailyAttemptNo) || 1,
      activeChallenge: saved.activeChallenge
        ? {
            spots: rounds,
            timedMode: Boolean(saved.activeChallenge.timedMode),
            challengerScore: saved.activeChallenge.challengerScore,
            challengerName: saved.activeChallenge.challengerName || '',
          }
        : null,
      rounds,
      results,
      nextIndex: nextIdx,
    };
  } catch (_) {
    return null;
  }
}

function renderResumeBanner() {
  if (!dom.resumeBanner || !dom.resumeBannerText) return;
  if (!app.pendingResume || app.incomingChallenge) {
    dom.resumeBanner.classList.add('hidden');
    return;
  }
  const pr = app.pendingResume;
  const curScore = pr.results.reduce((acc, r) => acc + r.score, 0);
  const modeTag = pr.activeDailyDateKey
    ? `每日一考 ${pr.activeDailyDateKey}`
    : pr.activeChallenge
      ? '同题 PK 挑战'
      : (DIFFICULTY_META[pr.difficulty] || DIFFICULTY_META.regular).label;
  dom.resumeBannerText.textContent = `💾 检测到上次未完成的「${modeTag}」（进度 ${pr.results.length + 1} / ${pr.rounds.length} 轮 · 当前 ${curScore} 分）`;
  dom.resumeBanner.classList.remove('hidden');
}

async function resumeSavedSession() {
  const pr = app.pendingResume;
  if (!pr) return;
  app.pendingResume = null;
  if (dom.resumeBanner) dom.resumeBanner.classList.add('hidden');
  app.difficulty = pr.difficulty;
  app.timedMode = pr.timedMode;
  dom.modeTimed.classList.toggle('active', app.timedMode);
  dom.modeRelax.classList.toggle('active', !app.timedMode);
  app.activeDailyDateKey = pr.activeDailyDateKey;
  app.activeDailyAttemptNo = pr.activeDailyAttemptNo;
  app.activeChallenge = pr.activeChallenge;
  app.rounds = pr.rounds;
  app.results = pr.results;
  app.currentIndex = pr.nextIndex;
  await beginRound(pr.nextIndex);
}

function renderCreditsBoard() {
  const board = aggregateContributorLeaderboard(app.allSpots);

  if (dom.contribCreditsSummary) {
    if (board.contributors.length > 0) {
      dom.contribCreditsSummary.textContent = `🏆 已有 ${board.contributors.length} 位海特洛街景摄影师上榜（共贡献 ${board.communitySpotCount} 题）！投稿录用即自动署名上榜并挂出你的 B站 主页`;
    } else {
      dom.contribCreditsSummary.textContent =
        '🏆 社区摄影师 1 号沙发虚位以待！投稿录用后每道题都会署名，还会自动登上鸣谢榜并挂出你的 B站 主页！';
    }
  }

  if (dom.creditsFounderCard) {
    dom.creditsFounderCard.innerHTML = `
      <div>
        <div class="credits-founder-title">🎬 创世街溜子 · 项目发起人</div>
        <div class="credits-founder-sub">全程实拍采集海特洛市初始 360° 全景题库与地图校准</div>
      </div>
      <span class="credits-founder-count">已手拍 ${board.founderSpotCount} 处街景</span>
    `;
  }

  if (!dom.creditsList) return;
  dom.creditsList.innerHTML = '';

  if (board.contributors.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'credits-empty';
    empty.innerHTML = `
      <strong>✨ 社区摄影师 1 号席位虚位以待！</strong>
      成为第一位投稿录用的高配画质大佬，永久锁定「社区 1 号摄影师」席位，
      支持挂载你的 B站 / GitHub 主页给全网异环玩家引流～
    `;
    dom.creditsList.appendChild(empty);
    return;
  }

  for (const c of board.contributors) {
    const row = document.createElement('div');
    row.className = 'credits-row';
    const rankCls = c.rank === 1 ? 'top1' : c.rank === 2 ? 'top2' : c.rank === 3 ? 'top3' : '';
    const rankTxt = c.rank === 1 ? '🥇' : c.rank === 2 ? '🥈' : c.rank === 3 ? '🥉' : `#${c.rank}`;
    const detailParts = [];
    if (c.originalCount > 0) detailParts.push(`原创 ${c.originalCount} 题`);
    if (c.remakeCount > 0) detailParts.push(`画质重拍 ${c.remakeCount} 题`);
    if (c.qualityBadge) detailParts.push(c.qualityBadge);
    const linkHtml = c.authorUrl
      ? `<a class="credits-link" href="${escapeHtml(c.authorUrl)}" target="_blank" rel="noopener noreferrer">主页 ↗</a>`
      : '';
    row.innerHTML = `
      <div class="credits-row-left">
        <div class="credits-rank ${rankCls}">${rankTxt}</div>
        <div>
          <div class="credits-name-line">
            <span class="credits-name">${escapeHtml(c.name)}</span>
            ${linkHtml}
          </div>
          <div class="credits-meta">${escapeHtml(c.titleBadge)} · ${escapeHtml(detailParts.join(' · '))}</div>
        </div>
      </div>
      <span class="credits-count-pill">共 ${c.totalCount} 题</span>
    `;
    dom.creditsList.appendChild(row);
  }
}

function openCreditsModal() {
  renderCreditsBoard();
  if (dom.creditsOverlay) dom.creditsOverlay.classList.remove('hidden');
}

function closeCreditsModal() {
  if (dom.creditsOverlay) dom.creditsOverlay.classList.add('hidden');
}

async function fetchTodayDailyStatsPreview() {
  const apiBase = getApiBase();
  if (!apiBase) return;
  const todayKey = getChinaDateKey();
  try {
    const res = await fetch(`${apiBase}/v1/daily/stats?date=${encodeURIComponent(todayKey)}`);
    if (!res.ok) return;
    const data = await res.json();
    if (data && data.ok && Number(data.totalPlayers) > 0) {
      app.dailyTodayStats = data;
      refreshStartStats();
    }
  } catch (_) {
    // non-fatal background stats fetch
  }
}

function renderDailyGlobalNotice(stats, isReplay = false) {
  if (!dom.sumDailyGlobalNotice) return;
  if (!stats || !Number.isFinite(Number(stats.totalPlayers)) || Number(stats.totalPlayers) <= 0) {
    dom.sumDailyGlobalNotice.classList.add('hidden');
    return;
  }
  const total = Number(stats.totalPlayers);
  const avg = Number(stats.avgScore) || 0;
  const beat = Number(stats.beatPercent);
  let msg = '';
  if (total <= 1) {
    msg = '🏆 你是今天全网第 1 位完成每日一考交卷的先锋街溜子！快把战绩甩去 B站 评论区等人来挑战～';
  } else {
    const prefix = isReplay ? '📊 按你的今日官方首通分计：' : '🔥 ';
    msg = `${prefix}今日全网已有 ${total} 位街溜子交卷（均分 ${avg}），你击败了 ${beat}% 的玩家！`;
  }
  dom.sumDailyGlobalNotice.textContent = msg;
  dom.sumDailyGlobalNotice.classList.remove('hidden');
}

async function submitAndShowDailyGlobalStats(dateKey, score, maxScore, isReplay) {
  const apiBase = getApiBase();
  if (!apiBase || !dom.sumDailyGlobalNotice) return;
  try {
    const res = await fetch(`${apiBase}/v1/daily/score`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dateKey, score, maxScore }),
    });
    if (!res.ok) return;
    const data = await res.json();
    if (!data || !data.ok) return;
    app.lastDailyGlobalStats = data;
    app.dailyTodayStats = data;
    if (app.phase === 'summary' && app.activeDailyDateKey === dateKey) {
      renderDailyGlobalNotice(data, Boolean(isReplay || data.alreadyRecorded));
    }
  } catch (_) {
    // graceful offline fallback
  }
}

function preloadSpotPanorama(spot) {
  if (!spot || typeof spot.image !== 'string' || !spot.image) return;
  const url = `./${spot.image}`;
  app.preloadedImageUrls.add(url);
  if (app.panoViewer && typeof app.panoViewer.preloadPanorama === 'function') {
    app.panoViewer.preloadPanorama(url);
    return;
  }
  try {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
  } catch (_) {
    // non-fatal background prefetch
  }
}

function updateHudModeBadge() {
  if (!dom.hudModeBadge) return;
  if (app.activeDailyDateKey) {
    dom.hudModeBadge.className = 'hud-mode-badge';
    dom.hudModeBadge.textContent = `📅 今日每日一考 · ${app.activeDailyDateKey}`;
  } else if (app.activeChallenge) {
    dom.hudModeBadge.className = 'hud-mode-badge pk';
    const who = app.activeChallenge.challengerName ? ` @${app.activeChallenge.challengerName}` : '';
    dom.hudModeBadge.textContent = `⚔️ 同题 PK 挑战${who}`;
  } else {
    dom.hudModeBadge.className = 'hud-mode-badge hidden';
    dom.hudModeBadge.textContent = '';
  }
}

function readPlayedIds() {
  try {
    const raw = localStorage.getItem(PROGRESS_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.playedIds)) {
      return new Set(parsed.playedIds.filter((id) => typeof id === 'string' && id.trim()));
    }
    return new Set();
  } catch (_) {
    return new Set();
  }
}

function savePlayedIds(playedSet) {
  try {
    localStorage.setItem(
      PROGRESS_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        playedIds: Array.from(playedSet),
        updatedAt: Date.now(),
      }),
    );
  } catch (_) {
    // ignore private browsing quota errors
  }
}

function markSpotPlayed(spotId) {
  if (!spotId || typeof spotId !== 'string') return;
  if (!app.playedIds.has(spotId)) {
    app.playedIds.add(spotId);
    savePlayedIds(app.playedIds);
  }
}

function resetPlayedProgress() {
  app.playedIds.clear();
  savePlayedIds(app.playedIds);
  refreshStartStats();
  showToast('已重置海特洛探索记录，将重新优先抽取全部点位');
}

function initCompass() {
  app.compassEls = COMPASS_MARKS.map((m) => {
    const el = document.createElement('div');
    el.className = `compass-tick ${m.cls}`.trim();
    el.textContent = m.label;
    dom.compassTrack.appendChild(el);
    return { ...m, el };
  });
}

function updateCompass(headingDeg) {
  dom.compassDeg.textContent = formatHeadingDeg(headingDeg);
  for (const m of app.compassEls) {
    let diff = m.deg - headingDeg;
    if (diff > 180) diff -= 360;
    if (diff < -180) diff += 360;
    const pct = 50 + (diff / 90) * 50;
    m.el.style.left = `${pct}%`;
    m.el.style.opacity = Math.abs(diff) > 95 ? 0 : Math.max(0.24, 1 - Math.abs(diff) / 95);
  }
}

function stopTimer() {
  if (app.timerHandle) {
    clearInterval(app.timerHandle);
    app.timerHandle = null;
  }
}

function startTimer() {
  stopTimer();
  if (!app.timedMode) {
    dom.hudTimerDivider.classList.add('hidden');
    dom.hudTimerWrap.classList.add('hidden');
    return;
  }
  app.timerLeft = TIMED_SECONDS;
  dom.hudTimerDivider.classList.remove('hidden');
  dom.hudTimerWrap.classList.remove('hidden');
  dom.hudTimer.textContent = `${app.timerLeft}s`;
  dom.hudTimer.classList.remove('warn');

  app.timerHandle = setInterval(() => {
    app.timerLeft -= 1;
    dom.hudTimer.textContent = `${Math.max(0, app.timerLeft)}s`;
    dom.hudTimer.classList.toggle('warn', app.timerLeft <= 10);
    if (app.timerLeft <= 0) {
      stopTimer();
      submitCurrentRound(true);
    }
  }, 1000);
}

function setMobileMapOpen(open) {
  if (!dom.minimapDock) return;
  dom.minimapDock.classList.toggle('mobile-open', Boolean(open));
  if (dom.mobileMapFab) {
    dom.mobileMapFab.classList.toggle('hidden', app.phase !== 'playing' || Boolean(open));
  }
  if (open && app.playMap) {
    setTimeout(() => app.playMap.resize(true), 260);
  }
}

function setPhase(phase) {
  app.phase = phase;
  if (phase !== 'playing') {
    setPanoLoading(false);
  }
  dom.startOverlay.classList.toggle('hidden', phase !== 'start');
  dom.roundResultOverlay.classList.toggle('hidden', phase !== 'round-result');
  dom.summaryOverlay.classList.toggle('hidden', phase !== 'summary');
  if (phase !== 'playing') {
    hideFirstRunTips();
  }
  const inPlay = phase === 'playing';
  dom.compassWrap.classList.toggle('hidden', !inPlay);
  dom.playingHud.classList.toggle('hidden', !inPlay);
  dom.minimapDock.classList.toggle('hidden', !inPlay);
  if (dom.yermuAssistant) dom.yermuAssistant.classList.toggle('hidden', !inPlay);
  if (dom.minimapDock) dom.minimapDock.classList.remove('mobile-open');
  if (dom.mobileMapFab) dom.mobileMapFab.classList.toggle('hidden', !inPlay);
}

function triggerYermuAnim(cls) {
  if (!dom.btnYermuHint) return;
  dom.btnYermuHint.classList.remove('pop', 'troll-shake');
  void dom.btnYermuHint.offsetWidth;
  dom.btnYermuHint.classList.add(cls);
}

function renderYermuAssistant() {
  if (!dom.yermuAssistant) return;
  const spot = app.rounds[app.currentIndex];
  const isTroll = Boolean(spot && spot.difficulty === 'troll');
  const total = app.currentHints.length;
  const revealed = Math.min(app.revealedHintCount, total);

  if (dom.yermuPill) {
    dom.yermuPill.classList.toggle('troll', isTroll);
    if (isTroll) {
      dom.yermuPill.textContent = revealed > 0 ? '😈 别点啦没有提示' : '😈 点我试试？';
    } else if (revealed === 0) {
      dom.yermuPill.textContent = `💡 点我拿提示 0/${total}`;
    } else if (revealed < total) {
      dom.yermuPill.textContent = `💡 线索 ${revealed}/${total} · 再点加码`;
    } else {
      dom.yermuPill.textContent = app.yermuBubbleOpen ? `💡 线索 ${total}/${total} (收起)` : `💡 查看线索 ${total}/${total}`;
    }
  }

  if (!dom.yermuBubble || !dom.yermuBubbleBody) return;
  dom.yermuBubble.classList.toggle('troll', isTroll);
  dom.yermuBubble.classList.toggle('hidden', !app.yermuBubbleOpen || revealed === 0);
  if (!app.yermuBubbleOpen || revealed === 0) return;

  dom.yermuBubbleBody.innerHTML = '';
  if (isTroll) {
    const line = document.createElement('div');
    line.className = 'yermu-hint-line troll';
    line.textContent = app.currentHints[0] || '我在整你还想要提示？';
    dom.yermuBubbleBody.appendChild(line);
    if (dom.yermuProgress) dom.yermuProgress.textContent = '整人难度 · 拒绝剧透';
    if (dom.btnYermuMore) dom.btnYermuMore.classList.add('hidden');
    return;
  }

  for (let i = 0; i < revealed; i += 1) {
    const line = document.createElement('div');
    line.className = `yermu-hint-line${i === 1 ? ' second' : ''}`;
    const tag = document.createElement('span');
    tag.className = 'yermu-hint-tag';
    tag.textContent = i === 0 ? '线索 1' : '进阶线索 2';
    line.appendChild(tag);
    line.appendChild(document.createTextNode(app.currentHints[i]));
    dom.yermuBubbleBody.appendChild(line);
  }

  if (dom.yermuProgress) {
    dom.yermuProgress.textContent = `已解锁线索 ${revealed} / ${total}`;
  }
  if (dom.btnYermuMore) {
    dom.btnYermuMore.classList.toggle('hidden', revealed >= total);
  }
}

function handleYermuClick(forceNext = false) {
  const spot = app.rounds[app.currentIndex];
  if (!spot) return;
  const isTroll = spot.difficulty === 'troll';
  const total = app.currentHints.length;

  if (isTroll) {
    app.revealedHintCount = 1;
    app.yermuBubbleOpen = true;
    triggerYermuAnim('troll-shake');
    renderYermuAssistant();
    return;
  }

  if (!app.yermuBubbleOpen && app.revealedHintCount > 0 && !forceNext) {
    app.yermuBubbleOpen = true;
    triggerYermuAnim('pop');
    renderYermuAssistant();
    return;
  }

  if (app.revealedHintCount < total) {
    app.revealedHintCount += 1;
    app.yermuBubbleOpen = true;
    triggerYermuAnim('pop');
  } else if (!forceNext) {
    app.yermuBubbleOpen = !app.yermuBubbleOpen;
  }
  renderYermuAssistant();
}

function refreshDifficultyPills() {
  if (!dom.diffPills) return;
  const buttons = dom.diffPills.querySelectorAll('.diff-pill');
  for (const btn of buttons) {
    const diff = btn.dataset.diff || 'all';
    const count = filterSpotsByDifficulty(app.allSpots, diff).length;
    const countEl = btn.querySelector('[data-diff-count]');
    if (countEl) countEl.textContent = `${count} 题`;
    btn.classList.toggle('active', diff === app.difficulty);
    btn.classList.toggle('empty', count === 0);
  }
}

function refreshStartStats() {
  refreshDifficultyPills();
  const pool = filterSpotsByDifficulty(app.allSpots, app.difficulty);
  const regularPool = filterSpotsByDifficulty(app.allSpots, 'regular');
  const totalN = app.allSpots.length;
  const n = pool.length;
  const rounds = Math.min(DESIRED_ROUNDS, n);
  const diffInfo = DIFFICULTY_META[app.difficulty] || DIFFICULTY_META.regular;

  dom.statSpotCount.textContent = app.difficulty === 'all' ? `${n}` : `${n} / ${totalN}`;
  dom.statRoundCount.textContent = n > 0 ? `${rounds} 轮` : '0 轮';

  const exp = computeExplorationStats(pool, app.playedIds);
  const overallExp = computeExplorationStats(app.allSpots, app.playedIds);
  if (dom.statExploration) {
    dom.statExploration.textContent =
      exp.totalCount > 0 ? `${exp.playedCount} / ${exp.totalCount}` : '0 / 0';
  }
  if (dom.btnResetProgress) {
    dom.btnResetProgress.classList.toggle('hidden', overallExp.playedCount === 0);
  }

  const maxScore = rounds * MAX_ROUND_SCORE;
  const best = rounds > 0 ? readBestScore(maxScore, app.difficulty) : null;
  dom.statBestScore.textContent = best ? `${best.score} / ${best.maxScore}` : '暂无记录';
  if (dom.btnOpenPackBuilder) {
    dom.btnOpenPackBuilder.disabled = totalN === 0;
  }

  if (dom.btnStartDaily) {
    const todayKey = getChinaDateKey();
    const dailyPoolLen = regularPool.length > 0 ? regularPool.length : totalN;
    const dailyRounds = Math.min(DESIRED_ROUNDS, dailyPoolLen);
    dom.btnStartDaily.disabled = dailyPoolLen === 0;
    if (dom.dailyDateSubtitle) {
      const todayCount =
        app.dailyTodayStats &&
        app.dailyTodayStats.dateKey === todayKey &&
        Number(app.dailyTodayStats.totalPlayers) > 0
          ? ` · 今日已有 ${app.dailyTodayStats.totalPlayers} 人交卷`
          : '';
      dom.dailyDateSubtitle.textContent =
        dailyPoolLen > 0
          ? `${todayKey} · 全网同卷 ${dailyRounds} 题（不含整人${todayCount}）`
          : '题库加载中...';
    }
    if (dom.dailyStatusBadge) {
      const rec = readDailyRecord(todayKey);
      if (rec) {
        dom.dailyStatusBadge.textContent = `今日首通 ${rec.firstScore} · ${rec.firstGrade}`;
        dom.dailyStatusBadge.classList.add('done');
      } else {
        dom.dailyStatusBadge.textContent = '今日未挑战';
        dom.dailyStatusBadge.classList.remove('done');
      }
    }
  }

  if (app.incomingChallenge && dom.challengeBanner && dom.challengeBannerText) {
    const ch = app.incomingChallenge;
    const who = ch.challengerName ? `来自 @${ch.challengerName} 的 ` : '';
    const scorePart = Number.isFinite(ch.challengerScore)
      ? `（对方得分 ${ch.challengerScore} 分）`
      : '';
    const modePart = ch.timedMode ? ' · 60秒限时' : '';
    dom.challengeBannerText.textContent = `⚔️ ${who}${ch.spots.length} 题同题挑战${scorePart}${modePart}`;
    dom.challengeBanner.classList.remove('hidden');
    dom.poolNotice.classList.add('hidden');
    dom.btnStartGame.disabled = false;
    dom.btnStartGame.textContent = `⚔️ 接受同题挑战 (${ch.spots.length} 轮)`;
    return;
  }
  if (dom.challengeBanner) {
    dom.challengeBanner.classList.add('hidden');
  }

  if (totalN === 0) {
    dom.poolNotice.className = 'notice-banner error';
    dom.poolNotice.textContent = '当前题库还没有已录入的点位。请先进入「本地录题工作台」添加至少 1 个 360° 点位即可开玩！';
    dom.poolNotice.classList.remove('hidden');
    dom.btnStartGame.disabled = true;
    dom.btnStartGame.textContent = '请先录入题库点位';
  } else if (n === 0) {
    dom.poolNotice.className = 'notice-banner error';
    dom.poolNotice.textContent = `「${diffInfo.label}」题池目前还没有题目，请切换其他难度或在本地录题工作台分配难度。`;
    dom.poolNotice.classList.remove('hidden');
    dom.btnStartGame.disabled = true;
    dom.btnStartGame.textContent = `「${diffInfo.shortLabel}」暂无题目`;
  } else if (n < DESIRED_ROUNDS) {
    dom.poolNotice.className = 'notice-banner';
    dom.poolNotice.textContent = `「${diffInfo.label}」题池目前共 ${n} 题，本局将按 ${n} 轮进行；录满 5 题后自动升级为完整 5 轮挑战。`;
    dom.poolNotice.classList.remove('hidden');
    dom.btnStartGame.disabled = false;
    dom.btnStartGame.textContent = `开始 ${n} 轮 · ${diffInfo.label}`;
  } else if (exp.remainingCount === 0) {
    dom.poolNotice.className = 'notice-banner success';
    dom.poolNotice.textContent = `🎉 「${diffInfo.label}」全部 ${n} 个点位你都探索过一遍啦！继续开局将开启新一轮随机挑战。`;
    dom.poolNotice.classList.remove('hidden');
    dom.btnStartGame.disabled = false;
    dom.btnStartGame.textContent =
      app.difficulty === 'regular' ? '开始 5 轮街溜子之战' : `开始 5 轮 · ${diffInfo.label}`;
  } else {
    dom.poolNotice.classList.add('hidden');
    dom.btnStartGame.disabled = false;
    dom.btnStartGame.textContent =
      app.difficulty === 'regular' ? '开始 5 轮街溜子之战' : `开始 5 轮 · ${diffInfo.label}`;
  }
}

async function startGame() {
  clearActiveSession();
  app.activeDailyDateKey = null;
  if (app.incomingChallenge && app.incomingChallenge.spots.length > 0) {
    app.activeChallenge = app.incomingChallenge;
    app.timedMode = Boolean(app.incomingChallenge.timedMode);
    dom.modeTimed.classList.toggle('active', app.timedMode);
    dom.modeRelax.classList.toggle('active', !app.timedMode);
    app.rounds = app.incomingChallenge.spots.slice();
    app.currentIndex = 0;
    app.results = [];
    await beginRound(0);
    return;
  }

  app.activeChallenge = null;
  const pool = filterSpotsByDifficulty(app.allSpots, app.difficulty);
  const picked = sampleRoundSpots(pool, DESIRED_ROUNDS, Math.random, {
    playedIds: app.playedIds,
  });
  if (picked.length === 0) return;

  app.rounds = picked;
  app.currentIndex = 0;
  app.results = [];
  await beginRound(0);
}

async function startDailyChallenge() {
  clearActiveSession();
  const dateKey = getChinaDateKey();
  const picked = sampleDailySpots(app.allSpots, dateKey, DESIRED_ROUNDS);
  if (picked.length === 0) return;

  const prev = readDailyRecord(dateKey);
  app.activeChallenge = null;
  app.activeDailyDateKey = dateKey;
  app.activeDailyAttemptNo = prev ? prev.attempts + 1 : 1;
  app.rounds = picked;
  app.currentIndex = 0;
  app.results = [];
  await beginRound(0);
}

async function loadCurrentRoundPanorama(index, token, { forceReload = false } = {}) {
  const spot = app.rounds[index];
  if (!spot) return;
  setPanoLoading(true, `正在前往海特洛第 ${index + 1} / ${app.rounds.length} 街区…`);
  try {
    const loadRes = await app.panoViewer.loadPanorama(`./${spot.image}`, {
      northOffsetDeg: Number(spot.northOffsetDeg) || 0,
      minPitchDeg: Number.isFinite(spot.minPitchDeg) ? spot.minPitchDeg : -21,
      maxPitchDeg: Number.isFinite(spot.maxPitchDeg) ? spot.maxPitchDeg : 21,
      initialHeadingDeg: app.currentRoundHeadingDeg,
      retries: 2,
      forceReload,
      onRetry: (attempt, maxRetries) => {
        if (token === app.roundToken && app.phase === 'playing') {
          setPanoLoading(true, `网络偶发抖动，正在自动重试 (${attempt}/${maxRetries})…`);
        }
      },
    });
    if (loadRes && loadRes.superseded) return;
  } catch (_) {
    if (token !== app.roundToken || app.phase !== 'playing') return;
    setPanoLoading(true, '全景图加载超时或网络波动，进度已保留', { isError: true });
    showToast('网络开小差了，点击中间的「重试」按钮即可重新加载');
    return;
  }

  if (token !== app.roundToken || app.phase !== 'playing') return;
  setPanoLoading(false);
  if (index === 0) maybeShowFirstRunTips();
  preloadSpotPanorama(app.rounds[index + 1]);
  if (app.rounds[index + 2]) {
    setTimeout(() => {
      if (token === app.roundToken && app.phase === 'playing') {
        preloadSpotPanorama(app.rounds[index + 2]);
      }
    }, 350);
  }
  startTimer();
}

async function beginRound(index) {
  const token = ++app.roundToken;
  app.currentIndex = index;
  app.currentPin = null;
  stopTimer();
  app.panoViewer.setAutoSpin(false);
  const spot = app.rounds[index];

  setPhase('playing');
  updateHudModeBadge();
  dom.hudRound.textContent = `${index + 1} / ${app.rounds.length}`;
  const cumScore = app.results.reduce((acc, r) => acc + r.score, 0);
  dom.hudScore.textContent = String(cumScore);

  dom.pinStatus.textContent = '请在地图上点击选点';
  dom.btnSubmitGuess.disabled = true;
  if (dom.btnMobileMapOpen) dom.btnMobileMapOpen.textContent = '🗺️ 打开海特洛地图插旗';
  if (dom.btnMobileQuickSubmit) dom.btnMobileQuickSubmit.classList.add('hidden');
  app.currentHints = getSpotAssistantHints(spot);
  app.revealedHintCount = 0;
  app.yermuBubbleOpen = false;
  renderYermuAssistant();

  app.playMap.clearOverlays();
  app.playMap.setInteractive(true);
  app.playMap.resize(false);
  app.playMap.resetFocus();

  app.currentRoundHeadingDeg = app.activeDailyDateKey
    ? getDailyInitialHeadingDeg(app.activeDailyDateKey, spot.id)
    : Math.random() * 360;

  saveActiveSession(index);
  await loadCurrentRoundPanorama(index, token, { forceReload: false });
}

function submitCurrentRound(fromTimeout = false) {
  if (app.phase !== 'playing') return;
  stopTimer();

  const spot = app.rounds[app.currentIndex];
  const hasPin = Boolean(app.currentPin);
  const timedOutWithoutPin = fromTimeout && !hasPin;

  const dist = hasPin
    ? computeNormalizedDistance(
        app.currentPin.x,
        app.currentPin.y,
        spot.x,
        spot.y,
        app.mapMeta.width,
        app.mapMeta.height,
      )
    : null;
  const score = computeRoundScore(dist, timedOutWithoutPin);
  const distanceText = formatDistanceMeters(dist, app.mapMeta.metersPerMapWidth || 6590);

  const record = {
    roundIndex: app.currentIndex + 1,
    spot,
    guess: hasPin ? { ...app.currentPin } : null,
    truth: { x: spot.x, y: spot.y },
    distance: dist,
    distanceText,
    score,
    timedOut: timedOutWithoutPin,
  };
  app.results.push(record);
  markSpotPlayed(spot.id);
  saveActiveSession(app.currentIndex + 1);

  showRoundResult(record);
}

function showRoundResult(record) {
  setPhase('round-result');
  preloadSpotPanorama(app.rounds[app.currentIndex + 1]);
  const diffLabel = getDifficultyLabel(record.spot.difficulty);
  const dailyPrefix = app.activeDailyDateKey ? `每日一考 · ` : '';
  dom.resRoundBadge.textContent = `${dailyPrefix}第 ${record.roundIndex} / ${app.rounds.length} 轮结算 · ${diffLabel}`;
  dom.resScore.textContent = String(record.score);
  dom.resScoreBar.style.width = '0%';
  requestAnimationFrame(() => {
    dom.resScoreBar.style.width = `${Math.round((record.score / MAX_ROUND_SCORE) * 100)}%`;
  });

  if (record.timedOut) {
    dom.resDistanceText.textContent = '⏱ 倒计时结束未标点（本轮记 0 分）';
  } else if (record.score === MAX_ROUND_SCORE) {
    dom.resDistanceText.textContent = `🎯 完美命中！误差仅 ${record.distanceText}`;
  } else {
    dom.resDistanceText.textContent = `距真实拍摄点约 ${record.distanceText}`;
  }

  dom.resSpotTitle.textContent = record.spot.title;
  dom.resSpotDistrict.textContent = record.spot.district ? `所属区域：${record.spot.district}` : '';
  if (dom.resSpotCredit) {
    const credit = formatSpotCredits(record.spot);
    dom.resSpotCredit.innerHTML = '';
    if (credit.text || credit.badge) {
      if (credit.badge) {
        const badgeEl = document.createElement('span');
        badgeEl.className = `credit-badge${credit.qualityTier === '4k' ? ' tier-4k' : ''}`;
        badgeEl.textContent = credit.badge;
        dom.resSpotCredit.appendChild(badgeEl);
      }
      if (credit.text) {
        if (credit.authorUrl) {
          const a = document.createElement('a');
          a.href = credit.authorUrl;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          a.textContent = `📸 ${credit.text}`;
          dom.resSpotCredit.appendChild(a);
        } else {
          const span = document.createElement('span');
          span.textContent = `📸 ${credit.text}`;
          dom.resSpotCredit.appendChild(span);
        }
      }
      dom.resSpotCredit.classList.remove('hidden');
    } else {
      dom.resSpotCredit.classList.add('hidden');
    }
  }
  dom.resSpotHint.textContent = record.spot.hint || '';
  dom.resSpotTags.innerHTML = '';
  for (const t of record.spot.tags || []) {
    const span = document.createElement('span');
    span.className = 'tag';
    span.textContent = t;
    dom.resSpotTags.appendChild(span);
  }

  const isLast = app.currentIndex >= app.rounds.length - 1;
  dom.btnNextRound.textContent = isLast ? '查看终局总成绩 (Space)' : '下一轮 (Space)';

  app.resultMap.clearOverlays();
  app.resultMap.setInteractive(false);
  app.resultMap.setTruthPin({ x: record.truth.x, y: record.truth.y, label: record.spot.title });
  if (record.guess) {
    app.resultMap.setGuessPin(record.guess);
    app.resultMap.setResultLine(record.guess, record.truth, record.distanceText);
  }
  requestAnimationFrame(() => {
    app.resultMap.resize(false);
    const pts = record.guess ? [record.guess, record.truth] : [record.truth];
    app.resultMap.fitPoints(pts, 0.24);
  });
}

function showFinalSummary() {
  clearActiveSession();
  setPhase('summary');
  const totalScore = app.results.reduce((acc, r) => acc + r.score, 0);
  const maxTotal = app.rounds.length * MAX_ROUND_SCORE;
  const gradeInfo = computeGrade(totalScore, maxTotal);

  const diffInfo = DIFFICULTY_META[app.difficulty] || DIFFICULTY_META.regular;
  const dailyAttemptTag = app.activeDailyAttemptNo === 1 ? '首通' : `第 ${app.activeDailyAttemptNo} 次复盘`;
  const runLabel = app.activeDailyDateKey
    ? `每日一考 ${app.activeDailyDateKey} · ${dailyAttemptTag}`
    : app.activeChallenge
      ? '同题挑战 PK'
      : diffInfo.label;
  if (dom.sumHeaderBadge) {
    dom.sumHeaderBadge.textContent = app.activeDailyDateKey
      ? `📅 今日海特洛每日一考 · ${app.activeDailyDateKey}（${dailyAttemptTag}）`
      : app.activeChallenge
        ? '⚔️ 同题 PK 挑战完结'
        : '本局探索完结';
  }
  dom.btnPlayAgain.textContent = app.activeDailyDateKey ? '复盘重刷今日卷' : '再来一局';
  dom.sumGrade.textContent = gradeInfo.grade;
  dom.sumGradeLabel.textContent = gradeInfo.label;
  dom.sumScoreLine.textContent = `总分 ${totalScore} / ${maxTotal}（${runLabel} · ${app.rounds.length} 轮）`;

  app.lastDailyGlobalStats = null;
  if (dom.sumDailyGlobalNotice) {
    dom.sumDailyGlobalNotice.classList.add('hidden');
    dom.sumDailyGlobalNotice.textContent = '';
  }

  if (app.activeDailyDateKey) {
    const { isFirstRun, record } = writeDailyRecord(app.activeDailyDateKey, totalScore, maxTotal, gradeInfo);
    if (isFirstRun) {
      dom.sumBestNotice.className = 'notice-banner success';
      dom.sumBestNotice.textContent = `📅 已锁定 ${app.activeDailyDateKey} 每日一考首通成绩（${totalScore} 分 · ${gradeInfo.grade}）！快复制无剧透战绩发 B 站评论区打卡吧～`;
      dom.sumBestNotice.classList.remove('hidden');
    } else if (record) {
      dom.sumBestNotice.className = 'notice-banner';
      dom.sumBestNotice.textContent = `🔁 本局为第 ${record.attempts} 次复盘练习（不覆盖今日官方首通分：${record.firstScore} 分 · ${record.firstGrade}）`;
      dom.sumBestNotice.classList.remove('hidden');
    } else {
      dom.sumBestNotice.classList.add('hidden');
    }
    submitAndShowDailyGlobalStats(app.activeDailyDateKey, totalScore, maxTotal, !isFirstRun);
  } else {
    const prevBest = !app.activeChallenge ? readBestScore(maxTotal, app.difficulty) : null;
    const isNewBest = !app.activeChallenge && (!prevBest || totalScore > prevBest.score);
    if (isNewBest && totalScore > 0) {
      writeBestScore(totalScore, maxTotal, app.difficulty);
      dom.sumBestNotice.className = 'notice-banner success';
      dom.sumBestNotice.textContent = '🎉 刷新个人历史最高分纪录！';
      dom.sumBestNotice.classList.remove('hidden');
    } else {
      dom.sumBestNotice.classList.add('hidden');
    }
  }

  if (dom.sumChallengeResult) {
    if (app.activeChallenge && Number.isFinite(app.activeChallenge.challengerScore)) {
      const diff = totalScore - app.activeChallenge.challengerScore;
      const who = app.activeChallenge.challengerName ? `@${app.activeChallenge.challengerName}` : '发起人';
      if (diff > 0) {
        dom.sumChallengeResult.className = 'notice-banner success';
        dom.sumChallengeResult.textContent = `🏆 挑战成功！你以 ${totalScore} 分反杀 ${who}（${app.activeChallenge.challengerScore} 分），领先 +${diff} 分！`;
      } else if (diff === 0) {
        dom.sumChallengeResult.className = 'notice-banner challenge-banner';
        dom.sumChallengeResult.textContent = `🤝 势均力敌！你和 ${who} 打成平手（同为 ${totalScore} 分）！`;
      } else {
        dom.sumChallengeResult.className = 'notice-banner';
        dom.sumChallengeResult.textContent = `🔥 惜败！距 ${who}（${app.activeChallenge.challengerScore} 分）仅差 ${Math.abs(diff)} 分，再来一局复仇？`;
      }
      dom.sumChallengeResult.classList.remove('hidden');
    } else {
      dom.sumChallengeResult.classList.add('hidden');
    }
  }

  dom.sumRoundList.innerHTML = '';
  for (const r of app.results) {
    const row = document.createElement('div');
    row.className = 'round-item';
    row.innerHTML = `
      <div>
        <div class="r-name">R${r.roundIndex} · ${escapeHtml(r.spot.title)}</div>
        <div class="r-sub">${r.timedOut ? '⏱ 超时未标点' : `误差 ${escapeHtml(r.distanceText)}`}</div>
      </div>
      <div class="round-item-right">
        <div class="r-score">${r.score}</div>
        <button class="btn-round-fb" type="button" title="吐槽或反馈这道题的问题">💬</button>
      </div>
    `;
    const fbBtn = row.querySelector('.btn-round-fb');
    if (fbBtn) {
      fbBtn.addEventListener('click', () => openFeedbackModal(r.spot));
    }
    dom.sumRoundList.appendChild(row);
  }

  app.summaryMap.clearOverlays();
  app.summaryMap.setInteractive(false);
  app.summaryMap.setSummaryRounds(app.results);
  requestAnimationFrame(() => {
    app.summaryMap.resize(false);
    const pts = [];
    for (const r of app.results) {
      pts.push(r.truth);
      if (r.guess) pts.push(r.guess);
    }
    app.summaryMap.fitPoints(pts, 0.18);
  });

  refreshStartStats();
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function copyToClipboard(text, successMsg) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(successMsg);
  } catch (_) {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    showToast(successMsg);
  }
}

function getCurrentRunChallengeUrl() {
  const totalScore = app.results.reduce((acc, r) => acc + r.score, 0);
  return buildChallengeUrl(window.location.href, {
    spotIds: app.results.map((r) => r.spot.id),
    timedMode: app.timedMode,
    challengerScore: totalScore,
  });
}

async function copyShareSummary() {
  const totalScore = app.results.reduce((acc, r) => acc + r.score, 0);
  const maxTotal = app.rounds.length * MAX_ROUND_SCORE;
  const gradeInfo = computeGrade(totalScore, maxTotal);
  const diffInfo = DIFFICULTY_META[app.difficulty] || DIFFICULTY_META.regular;
  const modeLabel = app.activeChallenge ? '同题挑战' : diffInfo.label;
  const dailyLabel = app.activeDailyDateKey
    ? `${app.activeDailyDateKey}${app.activeDailyAttemptNo === 1 ? '' : ` 第${app.activeDailyAttemptNo}次复盘`}`
    : '';
  const cleanOrigin =
    window.location.protocol.startsWith('http') &&
    window.location.hostname !== '127.0.0.1' &&
    window.location.hostname !== 'localhost'
      ? `${window.location.origin}${window.location.pathname.replace(/index\.html$/, '')}`.replace(/\/$/, '')
      : 'https://tuxun.ntetools.top';
  const text = buildBilibiliEmojiShareText(app.results, totalScore, maxTotal, gradeInfo, modeLabel, {
    dailyDateKey: dailyLabel,
    dailyStats: app.activeDailyDateKey ? app.lastDailyGlobalStats : null,
    siteUrl: cleanOrigin,
  });
  await copyToClipboard(text, '无剧透 B 站 Emoji 战绩已复制！快去评论区发战绩打卡吧～');
}

async function copyCurrentChallengeLink() {
  const url = getCurrentRunChallengeUrl();
  if (!url) return;
  await copyToClipboard(url, '同题 PK 挑战链接已复制！别人点开将打完全相同的 5 道题');
}

function closeShareCardModal() {
  if (dom.shareCardOverlay) dom.shareCardOverlay.classList.add('hidden');
}

async function saveShareCardImage() {
  const totalScore = app.results.reduce((acc, r) => acc + r.score, 0);
  const maxTotal = app.rounds.length * MAX_ROUND_SCORE;
  const gradeInfo = computeGrade(totalScore, maxTotal);
  const diffInfo = DIFFICULTY_META[app.difficulty] || DIFFICULTY_META.regular;
  const dailyTag = app.activeDailyAttemptNo === 1 ? '首通' : `第${app.activeDailyAttemptNo}次复盘`;
  const modeLabel = app.activeDailyDateKey
    ? `每日一考 ${app.activeDailyDateKey} · ${dailyTag}`
    : app.activeChallenge
      ? '同题 PK 挑战'
      : diffInfo.label;
  try {
    const cardCanvas = renderShareCardCanvas({
      results: app.results,
      totalScore,
      maxTotalScore: maxTotal,
      gradeInfo,
      modeLabel,
      timedMode: app.timedMode,
      mapCanvas: dom.summaryMapCanvas,
      challengeInfo: app.activeChallenge,
      siteHost: window.location.host || '异环街溜子之战',
    });
    const prefix = app.activeDailyDateKey ? `nte-tuxun-daily-${app.activeDailyDateKey}` : 'nte-tuxun';
    app.lastShareCardCanvas = cardCanvas;
    app.lastShareCardFilename = `${prefix}-${totalScore}.png`;

    if (dom.shareCardOverlay && dom.shareCardPreviewImg) {
      dom.shareCardPreviewImg.src = cardCanvas.toDataURL('image/png');
      dom.shareCardOverlay.classList.remove('hidden');
      showToast('长图已生成！手机端长按图片保存，PC 端可点击下载');
    } else {
      await downloadShareCardPng(cardCanvas, app.lastShareCardFilename);
      showToast('战绩分享长图已保存！');
    }
  } catch (err) {
    showToast(err.message || '导出战绩图失败');
  }
}

function renderPackSpotList() {
  if (!dom.packSpotList) return;
  const kw = (dom.packSearchInput ? dom.packSearchInput.value : '').trim().toLowerCase();
  const diff = dom.packDiffFilter ? dom.packDiffFilter.value : 'all';
  const filtered = filterSpotsByDifficulty(app.allSpots, diff).filter((s) => {
    if (!kw) return true;
    const hay = `${s.title} ${s.district || ''} ${(s.tags || []).join(' ')}`.toLowerCase();
    return hay.includes(kw);
  });

  dom.packSpotList.innerHTML = '';
  for (const s of filtered) {
    const orderIdx = app.packSelectedIds.indexOf(s.id);
    const isSel = orderIdx >= 0;
    const item = document.createElement('div');
    item.className = `pack-item${isSel ? ' selected' : ''}`;
    item.innerHTML = `
      <div>
        <div class="pack-item-title">${escapeHtml(s.title)}</div>
        <div class="pack-item-meta">${escapeHtml(getDifficultyLabel(s.difficulty))} · ${escapeHtml(s.district || '海特洛市')}</div>
      </div>
      <span class="pack-order-badge">${isSel ? orderIdx + 1 : '+'}</span>
    `;
    item.addEventListener('click', () => {
      const idx = app.packSelectedIds.indexOf(s.id);
      if (idx >= 0) {
        app.packSelectedIds.splice(idx, 1);
      } else if (app.packSelectedIds.length >= 5) {
        showToast('最多挑选 5 道题哦，可以先取消一题再选');
        return;
      } else {
        app.packSelectedIds.push(s.id);
      }
      renderPackSpotList();
    });
    dom.packSpotList.appendChild(item);
  }

  if (dom.packSelectedInfo) {
    dom.packSelectedInfo.textContent = `已选 ${app.packSelectedIds.length} / 5 题（将沿用首页当前计时模式）`;
  }
  if (dom.btnPackCopyLink) {
    dom.btnPackCopyLink.disabled = app.packSelectedIds.length === 0;
  }
}

function openPackBuilder() {
  if (!dom.packOverlay) return;
  dom.packOverlay.classList.remove('hidden');
  renderPackSpotList();
}

function closePackBuilder() {
  if (!dom.packOverlay) return;
  dom.packOverlay.classList.add('hidden');
}

let submitModal = null;

function openContributeModal(targetSpot = null) {
  renderCreditsBoard();
  if (submitModal) {
    submitModal.open(targetSpot || null);
  }
}

function closeContributeModal() {
  if (submitModal) {
    submitModal.close();
  }
}

const FEEDBACK_CATEGORY_LABELS = {
  coord_wrong: '位置/罗盘标歪了',
  pano_glitch: '全景穿帮/太糊了',
  diff_wrong: '难度标得不对',
  hint_issue: '提示太明显/误导',
  other: '纯吐槽/其他建议',
};

function getFeedbackEndpoint() {
  const cfg = submitModal && typeof submitModal.getConfig === 'function' ? submitModal.getConfig() : {};
  const apiBase = String(cfg.submitApiBase || '').trim().replace(/\/+$/, '');
  if (apiBase) {
    return { mode: 'cloud', url: `${apiBase}/v1/feedback`, hint: '🌐 匿名直传云端反馈榜单，作者定期按吐槽数修题' };
  }
  const host = window.location.hostname;
  if (window.location.protocol.startsWith('http') && (host === '127.0.0.1' || host === 'localhost')) {
    return { mode: 'local', url: '/api/feedback', hint: '🖥️ 本地调试模式：反馈将写入 submissions/feedback.jsonl' };
  }
  return { mode: 'offline', url: '', hint: '📋 纯静态模式：点击将复制反馈文案，可直接发 B站评论区给作者' };
}

function openFeedbackModal(spot) {
  if (!spot || !dom.feedbackOverlay) return;
  app.feedbackTargetSpot = spot;
  app.feedbackCategory = 'other';
  if (dom.feedbackSpotInfo) {
    dom.feedbackSpotInfo.textContent = `${spot.title}（${getDifficultyLabel(spot.difficulty)}）`;
  }
  if (dom.feedbackCommentInput) dom.feedbackCommentInput.value = '';
  if (dom.feedbackError) {
    dom.feedbackError.textContent = '';
    dom.feedbackError.classList.add('hidden');
  }
  if (dom.feedbackCatPills) {
    for (const btn of dom.feedbackCatPills.querySelectorAll('.feedback-cat-pill')) {
      btn.classList.toggle('active', btn.dataset.cat === app.feedbackCategory);
    }
  }
  const ep = getFeedbackEndpoint();
  if (dom.feedbackChannelHint) dom.feedbackChannelHint.textContent = ep.hint;
  if (dom.btnSubmitFeedback) {
    dom.btnSubmitFeedback.textContent = ep.mode === 'offline' ? '📋 复制吐槽反馈' : '🚀 发送吐槽反馈';
  }
  dom.feedbackOverlay.classList.remove('hidden');
}

function closeFeedbackModal() {
  if (dom.feedbackOverlay) dom.feedbackOverlay.classList.add('hidden');
}

async function submitSpotFeedback() {
  if (app.feedbackBusy || !app.feedbackTargetSpot) return;
  const spot = app.feedbackTargetSpot;
  const category = app.feedbackCategory || 'other';
  const comment = (dom.feedbackCommentInput ? dom.feedbackCommentInput.value : '').trim();
  if (dom.feedbackError) {
    dom.feedbackError.textContent = '';
    dom.feedbackError.classList.add('hidden');
  }

  const ep = getFeedbackEndpoint();
  if (ep.mode === 'offline') {
    const label = FEEDBACK_CATEGORY_LABELS[category] || category;
    const text = `[海特洛图寻反馈] ${spot.id} (${spot.title}) | ${label}${comment ? ` | ${comment}` : ''}`;
    await copyToClipboard(text, '吐槽反馈文案已复制，发给作者或贴到 B 站评论区即可！');
    closeFeedbackModal();
    return;
  }

  app.feedbackBusy = true;
  const prevText = dom.btnSubmitFeedback ? dom.btnSubmitFeedback.textContent : '';
  if (dom.btnSubmitFeedback) {
    dom.btnSubmitFeedback.disabled = true;
    dom.btnSubmitFeedback.textContent = '⏳ 发送中...';
  }
  try {
    const res = await fetch(ep.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ spotId: spot.id, category, comment }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      const errMsg = data.error || (Array.isArray(data.errors) && data.errors.join('；')) || `发送失败（HTTP ${res.status}）`;
      throw new Error(errMsg);
    }
    showToast('收到你的吐槽反馈啦！作者会按反馈热度定期修题～');
    closeFeedbackModal();
  } catch (err) {
    if (dom.feedbackError) {
      dom.feedbackError.textContent = err.message || String(err);
      dom.feedbackError.classList.remove('hidden');
    }
  } finally {
    app.feedbackBusy = false;
    if (dom.btnSubmitFeedback) {
      dom.btnSubmitFeedback.disabled = false;
      dom.btnSubmitFeedback.textContent = prevText || '🚀 发送吐槽反馈';
    }
  }
}

async function copyContributeTemplate(targetSpot = null) {
  const s = targetSpot || (submitModal ? submitModal.getTargetSpot() : null);
  const lines = s
    ? [
        '【异环街溜子之战 · 高画质重拍投稿】',
        `认领原题：${s.title} (${s.id})`,
        'B站署名昵称：',
        'B站主页链接（可选）：',
        '录屏分辨率 / 显卡（如 4K / 4080）：',
        '附件：8~12 秒 360° 环拍原视频 + 大地图截图（或原图截图包）',
      ]
    : [
        '【异环街溜子之战 · 新点位投稿】',
        'B站署名昵称：',
        'B站主页链接（可选）：',
        '推荐难度（简单 / 中等 / 硬核 / 整人）：',
        '录屏分辨率 / 显卡（可选）：',
        '给玩家的一句话提示或整人吐槽（可选）：',
        '附件：8~12 秒 360° 环拍原视频 + 带黄箭头的大地图截图',
      ];
  await copyToClipboard(lines.join('\n'), '投稿信息模板已复制，附带录屏和地图截图发我就行！');
}

function clearIncomingChallenge() {
  app.incomingChallenge = null;
  app.activeChallenge = null;
  try {
    const u = new URL(window.location.href);
    u.searchParams.delete('challenge');
    window.history.replaceState({}, '', u.toString());
  } catch (_) {
    // ignore history errors on file://
  }
  refreshStartStats();
}

function bindUI() {
  if (dom.diffPills) {
    dom.diffPills.addEventListener('click', (e) => {
      const btn = e.target.closest('.diff-pill');
      if (!btn || !btn.dataset.diff) return;
      app.difficulty = btn.dataset.diff;
      refreshStartStats();
    });
  }

  dom.modeRelax.addEventListener('click', () => {
    app.timedMode = false;
    dom.modeRelax.classList.add('active');
    dom.modeTimed.classList.remove('active');
  });
  dom.modeTimed.addEventListener('click', () => {
    app.timedMode = true;
    dom.modeTimed.classList.add('active');
    dom.modeRelax.classList.remove('active');
  });

  dom.btnStartGame.addEventListener('click', () => startGame());
  if (dom.btnStartDaily) {
    dom.btnStartDaily.addEventListener('click', () => startDailyChallenge());
  }
  // 公测线上环境自动隐藏仅本地可用的录题工作台链接
  if (dom.linkLocalEditor) {
    const host = window.location.hostname;
    const isLocal =
      window.location.protocol === 'file:' || host === '127.0.0.1' || host === 'localhost';
    if (!isLocal) {
      dom.linkLocalEditor.classList.add('hidden');
    }
  }
  dom.btnResetPano.addEventListener('click', () => app.panoViewer.resetView());
  if (dom.btnYermuHint) {
    dom.btnYermuHint.addEventListener('click', () => handleYermuClick(false));
  }
  if (dom.btnYermuMore) {
    dom.btnYermuMore.addEventListener('click', () => handleYermuClick(true));
  }
  if (dom.btnYermuClose) {
    dom.btnYermuClose.addEventListener('click', () => {
      app.yermuBubbleOpen = false;
      renderYermuAssistant();
    });
  }
  dom.btnBackMenu.addEventListener('click', () => {
    app.roundToken += 1;
    stopTimer();
    setPhase('start');
    refreshStartStats();
    app.pendingResume = loadPendingResumeSession();
    renderResumeBanner();
  });

  dom.btnFocusCity.addEventListener('click', () => app.playMap.resetFocus());
  if (dom.btnMobileMapOpen) {
    dom.btnMobileMapOpen.addEventListener('click', () => setMobileMapOpen(true));
  }
  if (dom.btnMobileMapClose) {
    dom.btnMobileMapClose.addEventListener('click', () => setMobileMapOpen(false));
  }
  if (dom.btnMobileQuickSubmit) {
    dom.btnMobileQuickSubmit.addEventListener('click', () => submitCurrentRound(false));
  }
  dom.btnPinMap.addEventListener('click', () => {
    const pinned = dom.minimapDock.classList.toggle('pinned');
    dom.btnPinMap.classList.toggle('active', pinned);
    dom.btnPinMap.textContent = pinned ? '已锁定大图' : '锁定大图';
    setTimeout(() => app.playMap.resize(true), 240);
  });

  dom.btnSubmitGuess.addEventListener('click', () => submitCurrentRound(false));
  dom.btnNextRound.addEventListener('click', () => {
    if (app.currentIndex >= app.rounds.length - 1) {
      showFinalSummary();
    } else {
      beginRound(app.currentIndex + 1);
    }
  });
  dom.btnPlayAgain.addEventListener('click', () => {
    if (app.activeDailyDateKey) {
      startDailyChallenge();
    } else {
      startGame();
    }
  });
  dom.btnSummaryMenu.addEventListener('click', () => {
    setPhase('start');
    refreshStartStats();
  });
  dom.btnCopyShare.addEventListener('click', () => copyShareSummary());
  if (dom.btnCopyChallenge) {
    dom.btnCopyChallenge.addEventListener('click', () => copyCurrentChallengeLink());
  }
  if (dom.btnSaveCard) {
    dom.btnSaveCard.addEventListener('click', () => saveShareCardImage());
  }
  if (dom.btnCloseShareCard) {
    dom.btnCloseShareCard.addEventListener('click', () => closeShareCardModal());
  }
  if (dom.shareCardOverlay) {
    dom.shareCardOverlay.addEventListener('click', (e) => {
      if (e.target === dom.shareCardOverlay) closeShareCardModal();
    });
  }
  if (dom.btnCopyShareFromModal) {
    dom.btnCopyShareFromModal.addEventListener('click', () => copyShareSummary());
  }
  if (dom.btnDownloadShareCard) {
    dom.btnDownloadShareCard.addEventListener('click', async () => {
      if (!app.lastShareCardCanvas) return;
      try {
        await downloadShareCardPng(app.lastShareCardCanvas, app.lastShareCardFilename);
        showToast('战绩长图已开始下载！');
      } catch (err) {
        showToast(err.message || '下载失败，请直接长按上方图片保存');
      }
    });
  }
  if (dom.btnExitChallenge) {
    dom.btnExitChallenge.addEventListener('click', () => clearIncomingChallenge());
  }
  if (dom.btnOpenPackBuilder) {
    dom.btnOpenPackBuilder.addEventListener('click', () => openPackBuilder());
  }
  if (dom.btnOpenContribute) {
    dom.btnOpenContribute.addEventListener('click', () => openContributeModal(null));
  }
  if (dom.btnOpenGuide) {
    dom.btnOpenGuide.addEventListener('click', () => openGuideModal());
  }
  if (dom.btnOpenGuideFooter) {
    dom.btnOpenGuideFooter.addEventListener('click', () => openGuideModal());
  }
  if (dom.btnCloseGuide) {
    dom.btnCloseGuide.addEventListener('click', () => closeGuideModal());
  }
  if (dom.btnGuideStartNow) {
    dom.btnGuideStartNow.addEventListener('click', () => closeGuideModal());
  }
  if (dom.guideOverlay) {
    dom.guideOverlay.addEventListener('click', (e) => {
      if (e.target === dom.guideOverlay) closeGuideModal();
    });
  }
  if (dom.btnResumeSession) {
    dom.btnResumeSession.addEventListener('click', () => resumeSavedSession());
  }
  if (dom.btnDiscardSession) {
    dom.btnDiscardSession.addEventListener('click', () => {
      clearActiveSession();
      showToast('已放弃上次未完成对局');
    });
  }
  if (dom.btnOpenCredits) {
    dom.btnOpenCredits.addEventListener('click', () => openCreditsModal());
  }
  if (dom.btnOpenCreditsFromSubmit) {
    dom.btnOpenCreditsFromSubmit.addEventListener('click', () => {
      closeContributeModal();
      openCreditsModal();
    });
  }
  if (dom.btnCloseCredits) {
    dom.btnCloseCredits.addEventListener('click', () => closeCreditsModal());
  }
  if (dom.creditsOverlay) {
    dom.creditsOverlay.addEventListener('click', (e) => {
      if (e.target === dom.creditsOverlay) closeCreditsModal();
    });
  }
  if (dom.btnCreditsToSubmit) {
    dom.btnCreditsToSubmit.addEventListener('click', () => {
      closeCreditsModal();
      openContributeModal(null);
    });
  }
  if (dom.btnCloseFirstTips) {
    dom.btnCloseFirstTips.addEventListener('click', () => hideFirstRunTips());
  }
  if (dom.btnRetryPano) {
    dom.btnRetryPano.addEventListener('click', () => {
      if (app.phase !== 'playing') return;
      loadCurrentRoundPanorama(app.currentIndex, app.roundToken, { forceReload: true });
    });
  }
  if (dom.btnClaimRemake) {
    dom.btnClaimRemake.addEventListener('click', () => {
      const lastRecord = app.results[app.results.length - 1];
      openContributeModal(lastRecord ? lastRecord.spot : null);
    });
  }
  if (dom.btnOpenSpotFeedback) {
    dom.btnOpenSpotFeedback.addEventListener('click', () => {
      const lastRecord = app.results[app.results.length - 1];
      if (lastRecord && lastRecord.spot) openFeedbackModal(lastRecord.spot);
    });
  }
  if (dom.btnCloseFeedback) {
    dom.btnCloseFeedback.addEventListener('click', () => closeFeedbackModal());
  }
  if (dom.feedbackOverlay) {
    dom.feedbackOverlay.addEventListener('click', (e) => {
      if (e.target === dom.feedbackOverlay) closeFeedbackModal();
    });
  }
  if (dom.feedbackCatPills) {
    dom.feedbackCatPills.addEventListener('click', (e) => {
      const btn = e.target.closest('.feedback-cat-pill');
      if (!btn || !btn.dataset.cat) return;
      app.feedbackCategory = btn.dataset.cat;
      for (const b of dom.feedbackCatPills.querySelectorAll('.feedback-cat-pill')) {
        b.classList.toggle('active', b === btn);
      }
    });
  }
  if (dom.btnSubmitFeedback) {
    dom.btnSubmitFeedback.addEventListener('click', () => submitSpotFeedback());
  }
  submitModal = initSubmitModal({
    showToast,
    copyTemplate: (spot) => copyContributeTemplate(spot),
  });
  if (dom.btnClosePack) {
    dom.btnClosePack.addEventListener('click', () => closePackBuilder());
  }
  if (dom.packOverlay) {
    dom.packOverlay.addEventListener('click', (e) => {
      if (e.target === dom.packOverlay) closePackBuilder();
    });
  }
  if (dom.packSearchInput) {
    dom.packSearchInput.addEventListener('input', () => renderPackSpotList());
  }
  if (dom.packDiffFilter) {
    dom.packDiffFilter.addEventListener('change', () => renderPackSpotList());
  }
  if (dom.btnPackClear) {
    dom.btnPackClear.addEventListener('click', () => {
      app.packSelectedIds = [];
      renderPackSpotList();
    });
  }
  if (dom.btnPackCopyLink) {
    dom.btnPackCopyLink.addEventListener('click', async () => {
      const name = dom.packAuthorInput ? dom.packAuthorInput.value.trim() : '';
      const url = buildChallengeUrl(window.location.href, {
        spotIds: app.packSelectedIds,
        timedMode: app.timedMode,
        challengerName: name,
      });
      if (!url) return;
      await copyToClipboard(url, `已复制 ${app.packSelectedIds.length} 题挑战链接，快发给朋友或主播拷打吧！`);
    });
  }
  if (dom.btnResetProgress) {
    dom.btnResetProgress.addEventListener('click', () => resetPlayedProgress());
  }

  // Keep minimap expanded while actively dragging so pointer leaving dock doesn't shrink it mid-pan
  dom.playMapCanvas.addEventListener('pointerdown', () => dom.minimapDock.classList.add('expanded'));
  window.addEventListener('pointerup', () => dom.minimapDock.classList.remove('expanded'));
  window.addEventListener('pointercancel', () => dom.minimapDock.classList.remove('expanded'));

  // Re-sync play map canvas whenever hover transition finishes
  dom.minimapDock.addEventListener('transitionend', () => {
    if (app.playMap) app.playMap.resize(true);
  });

  window.addEventListener('keydown', (e) => {
    if (e.code !== 'Space') return;
    if (e.target && ['INPUT', 'TEXTAREA', 'BUTTON'].includes(e.target.tagName)) return;
    if (app.phase === 'playing' && app.currentPin) {
      e.preventDefault();
      submitCurrentRound(false);
    } else if (app.phase === 'round-result') {
      e.preventDefault();
      dom.btnNextRound.click();
    }
  });
}

async function loadActiveCityConfig() {
  const fallback = {
    id: DEFAULT_CITY_ID,
    mapId: 'hethereau_v1',
    name: '海特洛市',
    subtitle: '360° HETHEREAU',
    mapMeta: 'assets/map/map_meta.json',
    spotsFile: 'data/spots.json',
    status: 'active',
  };
  try {
    const res = await fetch('./data/cities.json');
    if (!res.ok) return { cities: [fallback], activeCity: fallback };
    const payload = await res.json();
    const list = Array.isArray(payload.cities) && payload.cities.length > 0 ? payload.cities : [fallback];
    const defaultId = payload.defaultCityId || list[0].id;
    const active = list.find((c) => c.id === defaultId && c.status !== 'disabled') || list[0];
    return { cities: list, activeCity: active };
  } catch (_) {
    return { cities: [fallback], activeCity: fallback };
  }
}

async function boot() {
  initCompass();
  bindUI();
  app.playedIds = readPlayedIds();

  try {
    app.panoViewer = new PanoViewer(dom.panoCanvas, {
      onViewChange: ({ headingDeg }) => updateCompass(headingDeg),
    });

    app.playMap = new HethereauMapCanvas(dom.playMapCanvas, {
      interactive: true,
      onPick: (pt) => {
        app.currentPin = pt;
        dom.pinStatus.textContent = `已选点 (${(pt.x * 100).toFixed(1)}%, ${(pt.y * 100).toFixed(1)}%)`;
        dom.btnSubmitGuess.disabled = false;
        if (dom.btnMobileMapOpen) dom.btnMobileMapOpen.textContent = '📍 修改地图选点';
        if (dom.btnMobileQuickSubmit) dom.btnMobileQuickSubmit.classList.remove('hidden');
      },
    });
    app.resultMap = new HethereauMapCanvas(dom.resultMapCanvas, { interactive: false });
    app.summaryMap = new HethereauMapCanvas(dom.summaryMapCanvas, { interactive: false });

    // Parallelize city config, site config, and default Hethereau meta & spots
    const defaultMetaUrl = './assets/map/map_meta.json';
    const defaultSpotsUrl = './data/spots.json';
    const [cityConfig, defaultMetaRes, defaultSpotsRes, siteConfigRes] = await Promise.all([
      loadActiveCityConfig(),
      fetch(defaultMetaUrl),
      fetch(defaultSpotsUrl),
      fetch('./data/config.json').catch(() => null),
    ]);
    if (siteConfigRes && siteConfigRes.ok) {
      try {
        app.siteConfig = await siteConfigRes.json();
      } catch (_) {
        app.siteConfig = {};
      }
    }
    renderIcpFooter();
    applyExternalConfigLinks();
    fetchTodayDailyStatsPreview();
    const { cities, activeCity } = cityConfig;
    app.cities = cities;
    app.activeCity = activeCity;

    const targetMetaUrl = `./${activeCity.mapMeta}`;
    const targetSpotsUrl = `./${activeCity.spotsFile}`;
    const [metaRes, spotsRes] = await Promise.all([
      targetMetaUrl === defaultMetaUrl ? defaultMetaRes : fetch(targetMetaUrl),
      targetSpotsUrl === defaultSpotsUrl ? defaultSpotsRes : fetch(targetSpotsUrl),
    ]);
    if (!metaRes.ok) throw new Error(`无法加载地图元数据 ${activeCity.mapMeta}`);
    if (!spotsRes.ok) throw new Error(`无法加载题库 ${activeCity.spotsFile}`);

    app.mapMeta = await metaRes.json();
    const spotsPayload = await spotsRes.json();
    const rawSpots = Array.isArray(spotsPayload.spots) ? spotsPayload.spots : [];
    app.allSpots = filterSpotsByCity(rawSpots, activeCity.id);

    // Check incoming ?challenge=... link
    try {
      const params = new URLSearchParams(window.location.search);
      const token = params.get('challenge');
      if (token) {
        const decoded = decodeChallengeToken(token, app.allSpots);
        if (decoded) {
          app.incomingChallenge = decoded;
        } else {
          showToast('挑战链接已失效或对应点位不存在，已切回自由模式');
        }
      }
    } catch (_) {
      // ignore invalid URLSearchParams
    }

    // Unlock start screen immediately once spots & meta are ready (do not block on map decode)
    refreshStartStats();
    renderCreditsBoard();
    app.pendingResume = loadPendingResumeSession();
    renderResumeBanner();

    // Load shared map image once in background for all 3 canvases, then gently warm likely first panorama
    const mapUrl = `./${app.mapMeta.image}`;
    Promise.all([
      app.playMap.loadMap(mapUrl, app.mapMeta),
      app.resultMap.loadMap(mapUrl, app.mapMeta),
      app.summaryMap.loadMap(mapUrl, app.mapMeta),
    ])
      .then(() => {
        if (app.phase !== 'start' || app.allSpots.length === 0) return;
        const warmSpot =
          (app.incomingChallenge && app.incomingChallenge.spots[0]) ||
          sampleDailySpots(app.allSpots, getChinaDateKey(), DESIRED_ROUNDS)[0] ||
          app.allSpots[0];
        if (!warmSpot || !warmSpot.image) return;
        // Pre-warm likely first panorama without spoiling it on background if user is in challenge mode
        if (app.incomingChallenge) {
          preloadSpotPanorama(warmSpot);
          return;
        }
        // Keep daily first spot preloaded in cache for instant start, show subtle background ambience only with a non-daily spot if desired
        preloadSpotPanorama(warmSpot);
      })
      .catch((err) => {
        console.warn('后台加载地图失败:', err);
      });
  } catch (err) {
    dom.poolNotice.className = 'notice-banner error';
    dom.poolNotice.textContent = `初始化失败：${err.message}`;
    dom.poolNotice.classList.remove('hidden');
    dom.btnStartGame.textContent = '加载失败';
  }
}

boot();
