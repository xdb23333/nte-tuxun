/**
 * 异环街溜子之战·海特洛市 本地录题与 3 秒正北校准工作台逻辑。
 * 在本地 dev_server.py 下支持直接读写 /api/spots 与扫描 /api/panoramas；
 * 在纯静态模式下自动降级为只读加载 + 一键导出 spots.json。
 */

import { PanoViewer } from './pano-viewer.js';
import { HethereauMapCanvas } from './map-canvas.js';
import { formatHeadingDeg, getDifficultyLabel } from './scoring.js';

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
  apiStatusPill: document.getElementById('apiStatusPill'),
  btnExportJson: document.getElementById('btnExportJson'),
  btnSaveAll: document.getElementById('btnSaveAll'),
  btnSaveForm: document.getElementById('btnSaveForm'),
  btnNewSpot: document.getElementById('btnNewSpot'),
  btnDeleteSpot: document.getElementById('btnDeleteSpot'),
  spotCountBadge: document.getElementById('spotCountBadge'),
  spotList: document.getElementById('spotList'),
  panoCanvas: document.getElementById('editorPanoCanvas'),
  mapCanvas: document.getElementById('editorMapCanvas'),
  compassTrack: document.getElementById('editorCompassTrack'),
  compassDeg: document.getElementById('editorCompassDeg'),
  btnSetNorth: document.getElementById('btnSetNorth'),
  btnToggleLock: document.getElementById('btnToggleLock'),
  editorMapHint: document.getElementById('editorMapHint'),
  btnStartPickCoord: document.getElementById('btnStartPickCoord'),
  btnConfirmPickCoord: document.getElementById('btnConfirmPickCoord'),
  btnCancelPickCoord: document.getElementById('btnCancelPickCoord'),
  btnEditorFocusCity: document.getElementById('btnEditorFocusCity'),
  fPanoSelect: document.getElementById('fPanoSelect'),
  fImage: document.getElementById('fImage'),
  fId: document.getElementById('fId'),
  fDistrict: document.getElementById('fDistrict'),
  fTitle: document.getElementById('fTitle'),
  fX: document.getElementById('fX'),
  fY: document.getElementById('fY'),
  fNorth: document.getElementById('fNorth'),
  fMinPitch: document.getElementById('fMinPitch'),
  fMaxPitch: document.getElementById('fMaxPitch'),
  fDifficulty: document.getElementById('fDifficulty'),
  fTags: document.getElementById('fTags'),
  fHint: document.getElementById('fHint'),
  toast: document.getElementById('toast'),
};

const state = {
  apiAvailable: false,
  mapMeta: null,
  panoramas: [],
  spots: [],
  selectedIndex: -1,
  lockPitch: true,
  pickingCoord: false,
  pendingCoord: null,
  panoViewer: null,
  mapCanvas: null,
  compassEls: [],
  toastHandle: null,
};

function showToast(msg) {
  dom.toast.textContent = msg;
  dom.toast.classList.remove('hidden');
  clearTimeout(state.toastHandle);
  state.toastHandle = setTimeout(() => dom.toast.classList.add('hidden'), 2600);
}

function initCompass() {
  state.compassEls = COMPASS_MARKS.map((m) => {
    const el = document.createElement('div');
    el.className = `compass-tick ${m.cls}`.trim();
    el.textContent = m.label;
    dom.compassTrack.appendChild(el);
    return { ...m, el };
  });
}

function updateCompass(headingDeg) {
  dom.compassDeg.textContent = formatHeadingDeg(headingDeg);
  for (const m of state.compassEls) {
    let diff = m.deg - headingDeg;
    if (diff > 180) diff -= 360;
    if (diff < -180) diff += 360;
    const pct = 50 + (diff / 90) * 50;
    m.el.style.left = `${pct}%`;
    m.el.style.opacity = Math.abs(diff) > 95 ? 0 : Math.max(0.24, 1 - Math.abs(diff) / 95);
  }
}

function renderSpotList() {
  dom.spotCountBadge.textContent = String(state.spots.length);
  dom.spotList.innerHTML = '';
  state.spots.forEach((spot, idx) => {
    const row = document.createElement('div');
    row.className = `spot-row${idx === state.selectedIndex ? ' active' : ''}`;
    row.innerHTML = `
      <div class="sr-title">${escapeHtml(spot.title || '(未命名点位)')}</div>
      <div class="sr-meta">${escapeHtml(getDifficultyLabel(spot.difficulty))} · ${escapeHtml(spot.district || '未填区域')} · N=${Number(spot.northOffsetDeg || 0).toFixed(1)}°</div>
    `;
    row.addEventListener('click', () => selectSpot(idx));
    dom.spotList.appendChild(row);
  });
  syncMapPins();
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function updatePickCoordUI() {
  const hasSelection = state.selectedIndex >= 0 && state.selectedIndex < state.spots.length;
  dom.btnStartPickCoord.disabled = !hasSelection;
  dom.btnStartPickCoord.classList.toggle('hidden', state.pickingCoord);
  dom.btnConfirmPickCoord.classList.toggle('hidden', !state.pickingCoord);
  dom.btnCancelPickCoord.classList.toggle('hidden', !state.pickingCoord);
  dom.btnConfirmPickCoord.disabled = !state.pendingCoord;

  if (!hasSelection) {
    dom.editorMapHint.textContent = '② 海特洛大地图（请先在左侧选择或新建点位）';
  } else if (!state.pickingCoord) {
    dom.editorMapHint.textContent = '② 海特洛大地图（答案已锁定，仅可滚轮缩放 / 拖拽查看）';
  } else if (state.pendingCoord) {
    dom.editorMapHint.textContent = `待确认新答案 (${state.pendingCoord.x.toFixed(4)}, ${state.pendingCoord.y.toFixed(4)}) — 点击「✓ 确认改为此处」生效`;
  } else {
    dom.editorMapHint.textContent = '② 选点模式：请在地图上点击新的答案位置（不会立即覆盖原答案）';
  }
}

function exitPickCoordMode() {
  state.pickingCoord = false;
  state.pendingCoord = null;
  updatePickCoordUI();
  syncMapPins();
}

function enterPickCoordMode() {
  if (state.selectedIndex < 0 || state.selectedIndex >= state.spots.length) return;
  state.pickingCoord = true;
  state.pendingCoord = null;
  updatePickCoordUI();
  syncMapPins();
  showToast('已进入选点模式：点击地图预览新位置，再点「✓ 确认改为此处」生效');
}

function confirmPendingCoord() {
  if (!state.pendingCoord || state.selectedIndex < 0) return;
  const pt = state.pendingCoord;
  dom.fX.value = pt.x.toFixed(4);
  dom.fY.value = pt.y.toFixed(4);
  state.pickingCoord = false;
  state.pendingCoord = null;
  syncFormToCurrentSpot();
  updatePickCoordUI();
  showToast(`已确认修改答案坐标为 (${pt.x.toFixed(4)}, ${pt.y.toFixed(4)})，别忘了点「保存到本地题库」`);
}

function syncMapPins() {
  if (!state.mapCanvas) return;
  const hasSelection = state.selectedIndex >= 0 && state.selectedIndex < state.spots.length;
  state.mapCanvas.setInteractive(hasSelection && state.pickingCoord);
  const ghosts = state.spots.map((s, idx) => ({
    id: s.id,
    title: s.title,
    x: s.x,
    y: s.y,
    active: idx === state.selectedIndex,
  }));
  state.mapCanvas.setGhostPins(ghosts);
  const cur = hasSelection ? state.spots[state.selectedIndex] : null;
  const hasCurCoord = cur && Number.isFinite(cur.x) && Number.isFinite(cur.y);
  if (hasCurCoord) {
    state.mapCanvas.setTruthPin({
      x: cur.x,
      y: cur.y,
      label: state.pendingCoord ? '原答案' : '当前答案',
    });
  } else {
    state.mapCanvas.setTruthPin(null);
  }
  if (state.pickingCoord && state.pendingCoord) {
    state.mapCanvas.setGuessPin({
      x: state.pendingCoord.x,
      y: state.pendingCoord.y,
      label: '待确认新位置',
    });
    if (hasCurCoord) {
      state.mapCanvas.setResultLine(state.pendingCoord, { x: cur.x, y: cur.y }, '待确认');
    } else {
      state.mapCanvas.setResultLine(null, null);
    }
  } else {
    state.mapCanvas.setGuessPin(null);
    state.mapCanvas.setResultLine(null, null);
  }
}

function clearForm() {
  dom.fId.value = '';
  dom.fTitle.value = '';
  dom.fDistrict.value = '';
  dom.fImage.value = '';
  dom.fX.value = '';
  dom.fY.value = '';
  dom.fNorth.value = '0';
  dom.fMinPitch.value = '-21';
  dom.fMaxPitch.value = '21';
  dom.fDifficulty.value = 'normal';
  dom.fTags.value = '';
  dom.fHint.value = '';
  renderPanoSelect('');
  dom.btnSetNorth.disabled = true;
  dom.btnDeleteSpot.disabled = true;
  state.pickingCoord = false;
  state.pendingCoord = null;
  updatePickCoordUI();
}

function renderPanoSelect(selectedImage = '') {
  dom.fPanoSelect.innerHTML = '';
  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = state.panoramas.length
    ? '-- 从 assets/panoramas/ 选择全景图 --'
    : '-- 未检测到本地全景图（可手填路径） --';
  dom.fPanoSelect.appendChild(placeholder);

  for (const p of state.panoramas) {
    const opt = document.createElement('option');
    opt.value = p.image;
    const size = p.meta && p.meta.fileSizeKB ? ` (${p.meta.fileSizeKB} KB)` : '';
    opt.textContent = `${p.id}${size}`;
    if (p.image === selectedImage) opt.selected = true;
    dom.fPanoSelect.appendChild(opt);
  }
}

function fillForm(spot) {
  if (!spot) return;
  dom.btnSetNorth.disabled = false;
  dom.btnDeleteSpot.disabled = false;
  dom.fId.value = spot.id || '';
  dom.fTitle.value = spot.title || '';
  dom.fDistrict.value = spot.district || '';
  dom.fImage.value = spot.image || '';
  dom.fX.value = Number.isFinite(spot.x) ? Number(spot.x).toFixed(4) : '0.5000';
  dom.fY.value = Number.isFinite(spot.y) ? Number(spot.y).toFixed(4) : '0.5000';
  dom.fNorth.value = Number.isFinite(spot.northOffsetDeg) ? Number(spot.northOffsetDeg).toFixed(1) : '0';
  dom.fMinPitch.value = Number.isFinite(spot.minPitchDeg) ? Number(spot.minPitchDeg).toFixed(1) : '-21';
  dom.fMaxPitch.value = Number.isFinite(spot.maxPitchDeg) ? Number(spot.maxPitchDeg).toFixed(1) : '21';
  dom.fDifficulty.value = spot.difficulty || 'normal';
  dom.fTags.value = Array.isArray(spot.tags) ? spot.tags.join(', ') : '';
  dom.fHint.value = spot.hint || '';
  renderPanoSelect(spot.image || '');
}

function syncFormToCurrentSpot() {
  const spot = state.spots[state.selectedIndex];
  if (!spot) return;
  spot.id = dom.fId.value.trim();
  spot.title = dom.fTitle.value.trim();
  spot.district = dom.fDistrict.value.trim();
  spot.mediaType = 'pano360';
  spot.image = dom.fImage.value.trim();
  spot.x = Math.max(0, Math.min(1, Number(dom.fX.value) || 0));
  spot.y = Math.max(0, Math.min(1, Number(dom.fY.value) || 0));
  spot.northOffsetDeg = Number(dom.fNorth.value) || 0;
  spot.minPitchDeg = Number(dom.fMinPitch.value);
  spot.maxPitchDeg = Number(dom.fMaxPitch.value);
  spot.difficulty = dom.fDifficulty.value || 'normal';
  spot.tags = dom.fTags.value
    .split(/[,，]/)
    .map((s) => s.trim())
    .filter(Boolean);
  spot.hint = dom.fHint.value.trim();

  if (state.panoViewer) {
    state.panoViewer.setNorthOffset(spot.northOffsetDeg);
  }
  renderSpotList();
}

async function selectSpot(index, focusMap = true) {
  if (index < 0 || index >= state.spots.length) return;
  state.selectedIndex = index;
  state.pickingCoord = false;
  state.pendingCoord = null;
  const spot = state.spots[index];
  fillForm(spot);
  updatePickCoordUI();
  renderSpotList();

  if (spot.image) {
    try {
      await state.panoViewer.loadPanorama(`./${spot.image}`, {
        northOffsetDeg: Number(spot.northOffsetDeg) || 0,
        minPitchDeg: Number.isFinite(spot.minPitchDeg) ? spot.minPitchDeg : -21,
        maxPitchDeg: Number.isFinite(spot.maxPitchDeg) ? spot.maxPitchDeg : 21,
      });
    } catch (err) {
      showToast(err.message);
    }
  }
  if (focusMap && Number.isFinite(spot.x) && Number.isFinite(spot.y)) {
    state.mapCanvas.fitPoints([{ x: spot.x, y: spot.y }], 0.35);
  }
}

function createNewSpot() {
  const usedIds = new Set(state.spots.map((s) => s.id));
  let nextNum = state.spots.length + 1;
  let candidateId = `spot_${String(nextNum).padStart(2, '0')}`;
  while (usedIds.has(candidateId)) {
    nextNum += 1;
    candidateId = `spot_${String(nextNum).padStart(2, '0')}`;
  }
  const defaultPano = state.panoramas[0];
  const meta = (defaultPano && defaultPano.meta) || {};
  const spot = {
    id: candidateId,
    title: `海特洛新点位 #${nextNum}`,
    district: '海特洛主城区',
    mediaType: 'pano360',
    image: defaultPano ? defaultPano.image : 'assets/panoramas/test_overpass.webp',
    x: 0.45,
    y: 0.45,
    northOffsetDeg: 0,
    minPitchDeg: Number.isFinite(meta.minPitchDeg) ? meta.minPitchDeg : -21,
    maxPitchDeg: Number.isFinite(meta.maxPitchDeg) ? meta.maxPitchDeg : 21,
    hint: '',
    difficulty: 'normal',
    tags: [],
  };
  state.spots.push(spot);
  selectSpot(state.spots.length - 1, false);
  enterPickCoordMode();
  showToast('已新建草稿点位：请在地图上选点并点击「✓ 确认改为此处」');
}

function deleteCurrentSpot() {
  if (state.selectedIndex < 0) return;
  const spot = state.spots[state.selectedIndex];
  if (!window.confirm(`确定删除点位「${spot.title || spot.id}」吗？`)) return;
  state.spots.splice(state.selectedIndex, 1);
  if (state.spots.length > 0) {
    selectSpot(Math.min(state.selectedIndex, state.spots.length - 1), false);
  } else {
    state.selectedIndex = -1;
    clearForm();
    renderSpotList();
  }
  showToast('已从列表移除，别忘了点击「保存到本地题库」生效');
}

function buildPayload() {
  return {
    version: 1,
    mapId: (state.mapMeta && state.mapMeta.mapId) || 'hethereau_v1',
    spots: state.spots,
  };
}

async function saveToLocalServer() {
  syncFormToCurrentSpot();
  const payload = buildPayload();
  if (!state.apiAvailable) {
    exportJsonFile();
    showToast('当前为纯静态模式，已自动为你导出 spots.json');
    return;
  }
  try {
    const res = await fetch('/api/spots', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      showToast(`保存校验失败：${(data.errors || ['未知错误']).join('；')}`);
      return;
    }
    showToast(`✅ 已成功保存 ${data.count} 个点位到 data/spots.json！`);
  } catch (err) {
    showToast(`保存失败：${err.message}`);
  }
}

function exportJsonFile() {
  syncFormToCurrentSpot();
  const text = JSON.stringify(buildPayload(), null, 2) + '\n';
  const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'spots.json';
  a.click();
  URL.revokeObjectURL(url);
  showToast('已导出 spots.json 备份文件');
}

function bindEvents() {
  dom.btnNewSpot.addEventListener('click', createNewSpot);
  dom.btnDeleteSpot.addEventListener('click', deleteCurrentSpot);
  dom.btnSaveAll.addEventListener('click', saveToLocalServer);
  dom.btnSaveForm.addEventListener('click', saveToLocalServer);
  dom.btnExportJson.addEventListener('click', exportJsonFile);
  dom.btnEditorFocusCity.addEventListener('click', () => state.mapCanvas.resetFocus());
  dom.btnStartPickCoord.addEventListener('click', enterPickCoordMode);
  dom.btnConfirmPickCoord.addEventListener('click', confirmPendingCoord);
  dom.btnCancelPickCoord.addEventListener('click', () => {
    exitPickCoordMode();
    showToast('已取消调整，保留原答案坐标');
  });

  dom.btnSetNorth.addEventListener('click', () => {
    if (!state.panoViewer || state.selectedIndex < 0) return;
    const rawYaw = Number(state.panoViewer.getRawYawDeg().toFixed(1));
    dom.fNorth.value = String(rawYaw);
    syncFormToCurrentSpot();
    showToast(`已将当前镜头方向校准为正北（northOffsetDeg = ${rawYaw}°）`);
  });

  dom.btnToggleLock.addEventListener('click', () => {
    state.lockPitch = !state.lockPitch;
    state.panoViewer.setLockPitch(state.lockPitch);
    dom.btnToggleLock.classList.toggle('active', state.lockPitch);
    dom.btnToggleLock.textContent = state.lockPitch ? '俯仰锁边：开' : '俯仰锁边：关';
  });

  dom.fPanoSelect.addEventListener('change', async () => {
    const val = dom.fPanoSelect.value;
    if (!val) return;
    const item = state.panoramas.find((p) => p.image === val);
    dom.fImage.value = val;
    if (item && item.meta) {
      if (Number.isFinite(item.meta.minPitchDeg)) dom.fMinPitch.value = Number(item.meta.minPitchDeg).toFixed(1);
      if (Number.isFinite(item.meta.maxPitchDeg)) dom.fMaxPitch.value = Number(item.meta.maxPitchDeg).toFixed(1);
    }
    syncFormToCurrentSpot();
    const cur = state.spots[state.selectedIndex];
    if (cur) {
      try {
        await state.panoViewer.loadPanorama(`./${cur.image}`, {
          northOffsetDeg: Number(cur.northOffsetDeg) || 0,
          minPitchDeg: cur.minPitchDeg,
          maxPitchDeg: cur.maxPitchDeg,
        });
      } catch (err) {
        showToast(err.message);
      }
    }
  });

  const liveFields = [
    dom.fId,
    dom.fTitle,
    dom.fDistrict,
    dom.fImage,
    dom.fX,
    dom.fY,
    dom.fNorth,
    dom.fMinPitch,
    dom.fMaxPitch,
    dom.fDifficulty,
    dom.fTags,
    dom.fHint,
  ];
  for (const el of liveFields) {
    el.addEventListener('input', () => syncFormToCurrentSpot());
  }
}

async function boot() {
  initCompass();
  bindEvents();

  try {
    state.panoViewer = new PanoViewer(dom.panoCanvas, {
      onViewChange: ({ headingDeg }) => updateCompass(headingDeg),
    });

    state.mapCanvas = new HethereauMapCanvas(dom.mapCanvas, {
      interactive: false,
      onPick: (pt) => {
        if (state.selectedIndex < 0 || !state.pickingCoord) return;
        state.pendingCoord = { x: pt.x, y: pt.y };
        updatePickCoordUI();
        syncMapPins();
      },
    });

    const metaRes = await fetch('./assets/map/map_meta.json');
    if (!metaRes.ok) throw new Error('无法读取 assets/map/map_meta.json');
    state.mapMeta = await metaRes.json();
    await state.mapCanvas.loadMap(`./${state.mapMeta.image}`, state.mapMeta);
  } catch (err) {
    dom.apiStatusPill.textContent = '❌ 工作台初始化失败';
    dom.apiStatusPill.classList.add('offline');
    showToast(err.message || '初始化失败');
    return;
  }

  // Probe local dev_server API (gracefully falls back to static data/spots.json)
  try {
    const [panoRes, spotsRes] = await Promise.all([fetch('/api/panoramas'), fetch('/api/spots')]);
    if (panoRes.ok && spotsRes.ok) {
      state.apiAvailable = true;
      const pData = await panoRes.json();
      const sData = await spotsRes.json();
      state.panoramas = Array.isArray(pData.panoramas) ? pData.panoramas : [];
      state.spots = Array.isArray(sData.spots) ? sData.spots : [];
      dom.apiStatusPill.textContent = '🟢 本地保存服务已连接';
      dom.apiStatusPill.classList.remove('offline');
    } else {
      throw new Error('api unavailable');
    }
  } catch (_) {
    state.apiAvailable = false;
    dom.apiStatusPill.textContent = '🟡 纯静态模式（修改请点导出 JSON）';
    dom.apiStatusPill.classList.add('offline');
    try {
      const staticRes = await fetch('./data/spots.json');
      if (staticRes.ok) {
        const sData = await staticRes.json();
        state.spots = Array.isArray(sData.spots) ? sData.spots : [];
      }
    } catch (_) {
      state.spots = [];
    }
  }

  renderPanoSelect();
  renderSpotList();
  if (state.spots.length > 0) {
    await selectSpot(0, true);
  } else {
    clearForm();
    updatePickCoordUI();
  }
}

boot();
