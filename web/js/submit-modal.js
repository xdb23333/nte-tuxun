/**
 * 玩家真实投稿上传模块（零第三方依赖，浏览器本地抽帧 + UID 遮罩 + 位置截图对照）
 * - 支持拖入 8~12 秒 360° 环拍视频（MP4 / WebM / MOV），本地均匀抽 14 帧 JPEG
 * - 支持直接多选 8~16 张环拍截图
 * - 支持点击 / 拖拽 / Ctrl+V 直接粘贴大地图位置截图，并附带正确示例图对照
 * - 双模提交：配置 submitApiBase 时提交云端 Worker；本地 127.0.0.1 自动提交 /api/submissions；
 *   纯静态且未配云端时自动提供离线投稿包下载，绝不报错卡死。
 */

const AUTHOR_STORAGE_KEY = 'nte_tuxun_contrib_author_v1';
const URL_STORAGE_KEY = 'nte_tuxun_contrib_url_v1';

const DEFAULT_CONFIG = {
  submitApiBase: '',
  maxFrames: 14,
  frameWidth: 1280,
  frameQuality: 0.82,
};

function drawUidMask(ctx, w, h) {
  // Mask bottom-right game UID area cleanly (approx right 19% x bottom 6.5%)
  const mw = Math.max(120, Math.round(w * 0.19));
  const mh = Math.max(30, Math.round(h * 0.065));
  const x = w - mw;
  const y = h - mh;
  ctx.save();
  ctx.fillStyle = '#070b14';
  ctx.fillRect(x, y, mw, mh);
  ctx.fillStyle = 'rgba(148, 163, 184, 0.72)';
  ctx.font = `600 ${Math.max(11, Math.round(mh * 0.38))}px "Microsoft YaHei", sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('UID 已自动脱敏', x + mw / 2, y + mh / 2);
  ctx.restore();
}

function estimateDataUrlBytes(dataUrl) {
  const comma = dataUrl.indexOf(',');
  if (comma < 0) return 0;
  return Math.round(((dataUrl.length - comma - 1) * 3) / 4);
}

function formatKB(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function loadImageFromFile(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error(`无法解析图片：${file.name || '剪贴板图片'}`));
    };
    img.src = url;
  });
}

function compressImageToDataUrl(img, maxWidth, quality, maskUid) {
  const sw = img.naturalWidth || img.width;
  const sh = img.naturalHeight || img.height;
  const scale = Math.min(1, maxWidth / Math.max(1, sw));
  const tw = Math.max(2, Math.round(sw * scale));
  const th = Math.max(2, Math.round(sh * scale));
  const canvas = document.createElement('canvas');
  canvas.width = tw;
  canvas.height = th;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0, tw, th);
  if (maskUid) drawUidMask(ctx, tw, th);
  return canvas.toDataURL('image/jpeg', quality);
}

async function extractFramesFromVideo(file, { targetFrames, maxWidth, quality, maskUid, onProgress }) {
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';

  const objectUrl = URL.createObjectURL(file);
  video.src = objectUrl;

  try {
    await new Promise((resolve, reject) => {
      video.onloadedmetadata = () => resolve();
      video.onerror = () => reject(new Error('无法读取该视频文件，请确认是常见的 MP4 / WebM / MOV 录屏'));
    });

    const duration = Number(video.duration);
    if (!Number.isFinite(duration) || duration < 1.2) {
      throw new Error('视频时长过短（需至少 1.5 秒以上的 360° 环拍录屏）');
    }

    const vw = video.videoWidth || 1920;
    const vh = video.videoHeight || 1080;
    const scale = Math.min(1, maxWidth / Math.max(1, vw));
    const tw = Math.max(2, Math.round(vw * scale));
    const th = Math.max(2, Math.round(vh * scale));

    const canvas = document.createElement('canvas');
    canvas.width = tw;
    canvas.height = th;
    const ctx = canvas.getContext('2d');

    // Trim 4% at start and 4% at end to skip keypress wobble
    const startSec = Math.min(0.35, duration * 0.04);
    const endSec = Math.max(startSec + 0.6, duration - Math.min(0.35, duration * 0.04));
    const count = Math.max(8, Math.min(18, targetFrames));
    const frames = [];

    for (let i = 0; i < count; i += 1) {
      const frac = count === 1 ? 0 : i / (count - 1);
      const t = startSec + (endSec - startSec) * frac;
      await new Promise((resolve, reject) => {
        const onSeeked = () => {
          video.removeEventListener('seeked', onSeeked);
          video.removeEventListener('error', onErr);
          resolve();
        };
        const onErr = () => {
          video.removeEventListener('seeked', onSeeked);
          video.removeEventListener('error', onErr);
          reject(new Error(`读取视频第 ${i + 1} 帧失败`));
        };
        video.addEventListener('seeked', onSeeked, { once: true });
        video.addEventListener('error', onErr, { once: true });
        video.currentTime = Math.min(duration - 0.05, Math.max(0, t));
      });

      ctx.drawImage(video, 0, 0, tw, th);
      if (maskUid) drawUidMask(ctx, tw, th);
      frames.push(canvas.toDataURL('image/jpeg', quality));
      if (typeof onProgress === 'function') {
        onProgress(i + 1, count);
      }
    }

    return { frames, duration, width: vw, height: vh };
  } finally {
    video.pause();
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(objectUrl);
  }
}

export function initSubmitModal({ showToast, copyTemplate }) {
  const overlay = document.getElementById('contributeOverlay');
  if (!overlay) {
    return { open: () => {}, close: () => {}, getTargetSpot: () => null };
  }

  const els = {
    btnClose: document.getElementById('btnCloseContribute'),
    targetBanner: document.getElementById('contribTargetBanner'),
    targetText: document.getElementById('contribTargetText'),
    btnClearTarget: document.getElementById('btnClearContribTarget'),
    channelBadge: document.getElementById('submitChannelBadge'),
    // Step 1: pano media
    panoDropzone: document.getElementById('panoDropzone'),
    panoFileInput: document.getElementById('panoFileInput'),
    chkMaskUid: document.getElementById('chkMaskUid'),
    panoStatus: document.getElementById('panoExtractStatus'),
    panoProgressWrap: document.getElementById('panoProgressWrap'),
    panoProgressBar: document.getElementById('panoProgressBar'),
    panoThumbs: document.getElementById('panoThumbGrid'),
    btnClearPano: document.getElementById('btnClearPano'),
    // Step 2: map shot + example
    mapDropzone: document.getElementById('mapShotDropzone'),
    mapFileInput: document.getElementById('mapShotInput'),
    mapPreviewWrap: document.getElementById('mapShotPreviewWrap'),
    mapPreviewImg: document.getElementById('mapShotPreviewImg'),
    mapShotInfo: document.getElementById('mapShotInfo'),
    btnClearMapShot: document.getElementById('btnClearMapShot'),
    exampleThumb: document.getElementById('mapExampleThumb'),
    exampleLightbox: document.getElementById('mapExampleLightbox'),
    btnCloseLightbox: document.getElementById('btnCloseExampleLightbox'),
    // Step 3: meta fields
    authorInput: document.getElementById('contribAuthorInput'),
    authorUrlInput: document.getElementById('contribAuthorUrlInput'),
    difficultySelect: document.getElementById('contribDifficultySelect'),
    qualitySelect: document.getElementById('contribQualitySelect'),
    noteInput: document.getElementById('contribNoteInput'),
    chkBlindReview: document.getElementById('chkBlindReview'),
    // Submit & result
    submitError: document.getElementById('contribSubmitError'),
    submitSuccess: document.getElementById('contribSubmitSuccess'),
    btnSubmit: document.getElementById('btnSubmitContribution'),
    btnDownloadPack: document.getElementById('btnDownloadContribPack'),
    btnCopyTpl: document.getElementById('btnCopyContribTpl'),
    btnResetForm: document.getElementById('btnResetContribForm'),
  };

  const state = {
    config: { ...DEFAULT_CONFIG },
    targetSpot: null,
    sourceType: 'video',
    sourceName: '',
    rawVideoFile: null,
    rawImageFiles: [],
    frames: [],
    mapShot: '',
    busy: false,
  };

  function getEndpointInfo() {
    const apiBase = String(state.config.submitApiBase || '').trim().replace(/\/+$/, '');
    if (apiBase) {
      return {
        mode: 'cloud',
        url: `${apiBase}/v1/submissions`,
        label: '🌐 云端直传通道已就绪',
      };
    }
    const host = window.location.hostname;
    if (window.location.protocol.startsWith('http') && (host === '127.0.0.1' || host === 'localhost')) {
      return {
        mode: 'local',
        url: '/api/submissions',
        label: '🖥️ 本地直传收件箱已联通（127.0.0.1）',
      };
    }
    return {
      mode: 'offline',
      url: '',
      label: '📦 当前为纯静态预览模式（支持一键打包投稿文件）',
    };
  }

  function refreshChannelBadge() {
    const info = getEndpointInfo();
    if (els.channelBadge) {
      els.channelBadge.textContent = info.label;
      els.channelBadge.dataset.mode = info.mode;
    }
    if (els.btnSubmit) {
      els.btnSubmit.textContent =
        info.mode === 'offline' ? '📦 打包并下载投稿文件' : '🚀 立即提交投稿';
    }
  }

  async function loadConfig() {
    try {
      const res = await fetch('./data/config.json', { cache: 'no-store' });
      if (res.ok) {
        const cfg = await res.json();
        if (cfg && typeof cfg === 'object') {
          state.config = { ...DEFAULT_CONFIG, ...cfg };
        }
      }
    } catch (_) {
      // Optional config file; ignore errors
    }
    refreshChannelBadge();
  }

  function setError(msg) {
    if (!els.submitError) return;
    if (!msg) {
      els.submitError.textContent = '';
      els.submitError.classList.add('hidden');
    } else {
      els.submitError.textContent = msg;
      els.submitError.classList.remove('hidden');
    }
  }

  function clearSuccess() {
    if (els.submitSuccess) {
      els.submitSuccess.innerHTML = '';
      els.submitSuccess.classList.add('hidden');
    }
  }

  function renderPanoThumbs() {
    if (!els.panoThumbs) return;
    els.panoThumbs.innerHTML = '';
    if (!state.frames.length) {
      els.panoThumbs.classList.add('hidden');
      if (els.btnClearPano) els.btnClearPano.classList.add('hidden');
      return;
    }
    const totalBytes = state.frames.reduce((acc, f) => acc + estimateDataUrlBytes(f), 0);
    state.frames.forEach((dataUrl, idx) => {
      const item = document.createElement('div');
      item.className = 'submit-thumb-item';
      const img = document.createElement('img');
      img.src = dataUrl;
      img.alt = `第 ${idx + 1} 帧`;
      const badge = document.createElement('span');
      badge.className = 'submit-thumb-idx';
      badge.textContent = `#${idx + 1}`;
      item.appendChild(img);
      item.appendChild(badge);
      els.panoThumbs.appendChild(item);
    });
    els.panoThumbs.classList.remove('hidden');
    if (els.btnClearPano) els.btnClearPano.classList.remove('hidden');
    if (els.panoStatus) {
      const uidNote = els.chkMaskUid && els.chkMaskUid.checked ? ' · 右下角 UID 已自动打码' : '';
      els.panoStatus.textContent = `✅ 已就绪 ${state.frames.length} 帧（约 ${formatKB(totalBytes)}${uidNote}）`;
      els.panoStatus.classList.remove('hidden');
    }
  }

  function renderMapShotPreview() {
    if (!els.mapPreviewWrap || !els.mapPreviewImg) return;
    if (!state.mapShot) {
      els.mapPreviewWrap.classList.add('hidden');
      els.mapPreviewImg.removeAttribute('src');
      return;
    }
    els.mapPreviewImg.src = state.mapShot;
    if (els.mapShotInfo) {
      els.mapShotInfo.textContent = `✅ 位置截图已就绪（约 ${formatKB(estimateDataUrlBytes(state.mapShot))}）`;
    }
    els.mapPreviewWrap.classList.remove('hidden');
  }

  async function processPanoFiles(fileList) {
    const files = Array.from(fileList || []).filter(Boolean);
    if (!files.length) return;
    setError('');
    clearSuccess();

    const videoFile = files.find((f) => f.type.startsWith('video/') || /\.(mp4|webm|mov|mkv)$/i.test(f.name));
    const imageFiles = files.filter((f) => f.type.startsWith('image/') || /\.(jpe?g|png|webp)$/i.test(f.name));

    const maskUid = Boolean(els.chkMaskUid ? els.chkMaskUid.checked : true);
    state.busy = true;
    if (els.btnSubmit) els.btnSubmit.disabled = true;

    try {
      if (videoFile) {
        state.sourceType = 'video';
        state.sourceName = videoFile.name;
        state.rawVideoFile = videoFile;
        state.rawImageFiles = [];
        if (els.panoStatus) {
          els.panoStatus.textContent = `⏳ 正在浏览器本地抽取关键帧：${videoFile.name}...`;
          els.panoStatus.classList.remove('hidden');
        }
        if (els.panoProgressWrap && els.panoProgressBar) {
          els.panoProgressWrap.classList.remove('hidden');
          els.panoProgressBar.style.width = '6%';
        }

        const res = await extractFramesFromVideo(videoFile, {
          targetFrames: state.config.maxFrames || 14,
          maxWidth: state.config.frameWidth || 1280,
          quality: state.config.frameQuality || 0.82,
          maskUid,
          onProgress: (cur, total) => {
            if (els.panoProgressBar) {
              els.panoProgressBar.style.width = `${Math.round((cur / total) * 100)}%`;
            }
            if (els.panoStatus) {
              els.panoStatus.textContent = `⏳ 正在本地抽帧并脱敏（${cur}/${total}）...`;
            }
          },
        });
        state.frames = res.frames;
        renderPanoThumbs();
        if (showToast) {
          showToast(`已从 ${res.duration.toFixed(1)}s 视频中抽取 ${res.frames.length} 帧！`);
        }
      } else if (imageFiles.length > 0) {
        if (imageFiles.length < 4) {
          throw new Error(`环拍截图至少需要 4 张（建议 10～16 张），当前仅选了 ${imageFiles.length} 张`);
        }
        const sorted = imageFiles
          .slice()
          .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
          .slice(0, 20);
        state.sourceType = 'images';
        state.sourceName = `${sorted.length} 张截图`;
        state.rawVideoFile = null;
        state.rawImageFiles = sorted;
        if (els.panoProgressWrap && els.panoProgressBar) {
          els.panoProgressWrap.classList.remove('hidden');
          els.panoProgressBar.style.width = '5%';
        }
        const frames = [];
        for (let i = 0; i < sorted.length; i += 1) {
          const img = await loadImageFromFile(sorted[i]);
          frames.push(
            compressImageToDataUrl(img, state.config.frameWidth || 1280, state.config.frameQuality || 0.82, maskUid)
          );
          if (els.panoProgressBar) {
            els.panoProgressBar.style.width = `${Math.round(((i + 1) / sorted.length) * 100)}%`;
          }
          if (els.panoStatus) {
            els.panoStatus.textContent = `⏳ 正在压缩环拍截图（${i + 1}/${sorted.length}）...`;
            els.panoStatus.classList.remove('hidden');
          }
        }
        state.frames = frames;
        renderPanoThumbs();
      } else {
        throw new Error('请上传 MP4 / WebM / MOV 环拍视频，或 4～20 张环拍截图');
      }
    } catch (err) {
      setError(err.message || String(err));
      if (els.panoStatus) els.panoStatus.classList.add('hidden');
    } finally {
      state.busy = false;
      if (els.btnSubmit) els.btnSubmit.disabled = false;
      if (els.panoProgressWrap) els.panoProgressWrap.classList.add('hidden');
    }
  }

  async function processMapShotFile(file) {
    if (!file) return;
    setError('');
    clearSuccess();
    try {
      const img = await loadImageFromFile(file);
      state.mapShot = compressImageToDataUrl(img, 1440, 0.88, false);
      renderMapShotPreview();
      if (showToast) showToast('位置截图已载入！');
    } catch (err) {
      setError(err.message || String(err));
    }
  }

  function clearPano() {
    state.frames = [];
    state.rawVideoFile = null;
    state.rawImageFiles = [];
    state.sourceName = '';
    if (els.panoFileInput) els.panoFileInput.value = '';
    if (els.panoStatus) els.panoStatus.classList.add('hidden');
    renderPanoThumbs();
  }

  function clearMapShot() {
    state.mapShot = '';
    if (els.mapFileInput) els.mapFileInput.value = '';
    renderMapShotPreview();
  }

  function buildPayload() {
    const mode = state.targetSpot ? 'remake' : 'new';
    const author = (els.authorInput ? els.authorInput.value : '').trim();
    const authorUrl = (els.authorUrlInput ? els.authorUrlInput.value : '').trim();
    const difficulty = els.difficultySelect ? els.difficultySelect.value : 'normal';
    const qualityTier = els.qualitySelect ? els.qualitySelect.value : 'standard';
    const note = (els.noteInput ? els.noteInput.value : '').trim();
    const uidMasked = Boolean(els.chkMaskUid ? els.chkMaskUid.checked : true);
    const blindReview = Boolean(els.chkBlindReview ? els.chkBlindReview.checked : true);

    if (state.frames.length < 4) {
      throw new Error('请先在第 ① 步上传 360° 环拍视频（或至少 4 张环拍截图）');
    }
    if (mode === 'new' && !state.mapShot) {
      throw new Error('请在第 ② 步上传 1 张包含黄色玩家箭头的大地图位置截图（可参考左侧示例图，也支持直接 Ctrl+V 粘贴）');
    }
    if (!author) {
      throw new Error('请填写你的 B站昵称或署名（入选后将展示在题目结算页）');
    }
    if (authorUrl && !authorUrl.startsWith('https://')) {
      throw new Error('B站主页链接请以 https:// 开头，或留空');
    }

    try {
      localStorage.setItem(AUTHOR_STORAGE_KEY, author);
      localStorage.setItem(URL_STORAGE_KEY, authorUrl);
    } catch (_) {
      // ignore storage quota errors
    }

    return {
      version: 1,
      mode,
      remakeSpotId: state.targetSpot ? state.targetSpot.id : '',
      author,
      authorUrl,
      difficulty,
      qualityTier,
      sourceType: state.sourceType,
      uidMasked,
      blindReview,
      note,
      frames: state.frames,
      mapShot: state.mapShot || '',
    };
  }

  function downloadOfflinePack(payload) {
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const fname = `nte_tuxun_submission_${stamp}.json`;
    const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fname;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    return fname;
  }

  async function handleSubmit() {
    if (state.busy) return;
    setError('');
    clearSuccess();

    let payload;
    try {
      payload = buildPayload();
    } catch (err) {
      setError(err.message || String(err));
      return;
    }

    const endpoint = getEndpointInfo();
    if (endpoint.mode === 'offline') {
      const fname = downloadOfflinePack(payload);
      if (els.submitSuccess) {
        els.submitSuccess.innerHTML = `
          <strong>📦 已生成脱敏离线投稿包：<code>${fname}</code></strong>
          <p>当前页面运行在纯静态模式，文件已保存到浏览器下载目录，可直接发给作者一键入库！</p>
        `;
        els.submitSuccess.classList.remove('hidden');
      }
      if (showToast) showToast('脱敏投稿包已下载！');
      return;
    }

    state.busy = true;
    const prevText = els.btnSubmit ? els.btnSubmit.textContent : '';
    if (els.btnSubmit) {
      els.btnSubmit.disabled = true;
      els.btnSubmit.textContent = '⏳ 正在上传投稿...';
    }

    try {
      const res = await fetch(endpoint.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        const msg = Array.isArray(data.errors) && data.errors.length
          ? data.errors.join('；')
          : `上传失败（HTTP ${res.status}）`;
        throw new Error(msg);
      }

      const idText = data.id || '已入队';
      const savedLine = data.savedDir
        ? `<li>本地收件箱路径：<code>${data.savedDir}</code></li>`
        : '';
      if (els.submitSuccess) {
        els.submitSuccess.innerHTML = `
          <strong>🎉 投稿上传成功！编号：<code>${idText}</code></strong>
          <ul>
            <li>已接收 <strong>${data.frameCount || payload.frames.length} 帧</strong>全景素材${payload.mapShot ? ' + 1 张位置截图' : ''}（总计 ${data.totalKB || '?'} KB）</li>
            <li>隐私脱敏：${payload.uidMasked ? '已自动遮盖右下角 UID' : '未启用遮罩'} · 盲审防剧透：${payload.blindReview ? '已开启' : '未开启'}</li>
            ${savedLine}
          </ul>
        `;
        els.submitSuccess.classList.remove('hidden');
      }
      clearPano();
      clearMapShot();
      if (els.noteInput) els.noteInput.value = '';
      if (showToast) showToast(`投稿成功（${idText}）！`);
    } catch (err) {
      setError(err.message || String(err));
    } finally {
      state.busy = false;
      if (els.btnSubmit) {
        els.btnSubmit.disabled = false;
        els.btnSubmit.textContent = prevText || '🚀 立即提交投稿';
      }
    }
  }

  function open(targetSpot = null) {
    state.targetSpot = targetSpot || null;
    setError('');
    clearSuccess();
    refreshChannelBadge();

    if (els.targetBanner && els.targetText) {
      if (state.targetSpot) {
        els.targetText.textContent = `✨ 正在认领老题高画质重拍：${state.targetSpot.title}（${state.targetSpot.id}）`;
        els.targetBanner.classList.remove('hidden');
        if (els.qualitySelect) els.qualitySelect.value = '4k';
      } else {
        els.targetBanner.classList.add('hidden');
      }
    }

    try {
      if (els.authorInput && !els.authorInput.value) {
        els.authorInput.value = localStorage.getItem(AUTHOR_STORAGE_KEY) || '';
      }
      if (els.authorUrlInput && !els.authorUrlInput.value) {
        els.authorUrlInput.value = localStorage.getItem(URL_STORAGE_KEY) || '';
      }
    } catch (_) {
      // ignore storage errors
    }

    overlay.classList.remove('hidden');
  }

  function close() {
    overlay.classList.add('hidden');
    if (els.exampleLightbox) els.exampleLightbox.classList.add('hidden');
  }

  // Bind dropzones & inputs
  function wireDropzone(zone, onFiles) {
    if (!zone) return;
    ['dragenter', 'dragover'].forEach((ev) => {
      zone.addEventListener(ev, (e) => {
        e.preventDefault();
        zone.classList.add('drag-over');
      });
    });
    ['dragleave', 'drop'].forEach((ev) => {
      zone.addEventListener(ev, (e) => {
        e.preventDefault();
        zone.classList.remove('drag-over');
      });
    });
    zone.addEventListener('drop', (e) => {
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
        onFiles(e.dataTransfer.files);
      }
    });
  }

  wireDropzone(els.panoDropzone, (files) => processPanoFiles(files));
  wireDropzone(els.mapDropzone, (files) => {
    const imgFile = Array.from(files).find((f) => f.type.startsWith('image/') || /\.(jpe?g|png|webp)$/i.test(f.name));
    if (imgFile) processMapShotFile(imgFile);
    else setError('位置截图请上传 JPG / PNG / WebP 图片');
  });

  if (els.panoFileInput) {
    els.panoFileInput.addEventListener('change', (e) => {
      if (e.target.files && e.target.files.length) processPanoFiles(e.target.files);
    });
  }
  if (els.mapFileInput) {
    els.mapFileInput.addEventListener('change', (e) => {
      if (e.target.files && e.target.files[0]) processMapShotFile(e.target.files[0]);
    });
  }
  if (els.chkMaskUid) {
    els.chkMaskUid.addEventListener('change', () => {
      // Re-process loaded source immediately so preview always matches checkbox!
      if (state.rawVideoFile) {
        processPanoFiles([state.rawVideoFile]);
      } else if (state.rawImageFiles.length) {
        processPanoFiles(state.rawImageFiles);
      }
    });
  }
  if (els.btnClearPano) els.btnClearPano.addEventListener('click', clearPano);
  if (els.btnClearMapShot) els.btnClearMapShot.addEventListener('click', clearMapShot);
  if (els.btnClearTarget) {
    els.btnClearTarget.addEventListener('click', () => {
      state.targetSpot = null;
      if (els.targetBanner) els.targetBanner.classList.add('hidden');
    });
  }
  if (els.btnClose) els.btnClose.addEventListener('click', close);
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) close();
  });

  // Support Ctrl+V pasting map screenshot while modal is open!
  document.addEventListener('paste', (e) => {
    if (overlay.classList.contains('hidden')) return;
    const items = e.clipboardData && e.clipboardData.items ? Array.from(e.clipboardData.items) : [];
    const imgItem = items.find((it) => it.type && it.type.startsWith('image/'));
    if (!imgItem) return;
    const file = imgItem.getAsFile();
    if (file) {
      e.preventDefault();
      processMapShotFile(file);
    }
  });

  // Example map image lightbox
  if (els.exampleThumb && els.exampleLightbox) {
    els.exampleThumb.addEventListener('click', () => {
      els.exampleLightbox.classList.remove('hidden');
    });
  }
  if (els.btnCloseLightbox && els.exampleLightbox) {
    els.btnCloseLightbox.addEventListener('click', () => {
      els.exampleLightbox.classList.add('hidden');
    });
    els.exampleLightbox.addEventListener('click', (e) => {
      if (e.target === els.exampleLightbox) els.exampleLightbox.classList.add('hidden');
    });
  }

  if (els.btnSubmit) els.btnSubmit.addEventListener('click', handleSubmit);
  if (els.btnDownloadPack) {
    els.btnDownloadPack.addEventListener('click', () => {
      setError('');
      try {
        const payload = buildPayload();
        const fname = downloadOfflinePack(payload);
        if (showToast) showToast(`已下载离线投稿包：${fname}`);
      } catch (err) {
        setError(err.message || String(err));
      }
    });
  }
  if (els.btnCopyTpl && typeof copyTemplate === 'function') {
    els.btnCopyTpl.addEventListener('click', () => copyTemplate(state.targetSpot));
  }
  if (els.btnResetForm) {
    els.btnResetForm.addEventListener('click', () => {
      clearPano();
      clearMapShot();
      setError('');
      clearSuccess();
      if (els.noteInput) els.noteInput.value = '';
    });
  }

  loadConfig();
  return {
    open,
    close,
    getTargetSpot: () => state.targetSpot,
  };
}
