/**
 * 零依赖 DPR 高清 Canvas 2D 海特洛互动地图组件。
 * 支持：滚轮以指针为中心无极缩放、拖拽平移防误触标点（<=6px 才算点击）、
 *      defaultFocusBox 默认城区聚焦、猜测点/真实点/连线与多轮总览绘制。
 */

const _sharedMapImageCache = new Map();

function loadSharedMapImage(imageUrl) {
  const existing = _sharedMapImageCache.get(imageUrl);
  if (existing) return existing;
  const promise = new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.decoding = 'async';
    img.onload = () => resolve(img);
    img.onerror = () => {
      _sharedMapImageCache.delete(imageUrl);
      reject(new Error(`海特洛地图加载失败: ${imageUrl}`));
    };
    img.src = imageUrl;
  });
  _sharedMapImageCache.set(imageUrl, promise);
  return promise;
}

export class HethereauMapCanvas {
  constructor(canvas, options = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.interactive = options.interactive !== false;
    this.onPick = options.onPick || null;

    this.img = null;
    this.mapMeta = null;
    this.imgW = 1;
    this.imgH = 1;

    // View transform: screenX = offsetX + imgX * scale
    this.scale = 1;
    this.minScale = 0.1;
    this.maxScale = 4.0;
    this.offsetX = 0;
    this.offsetY = 0;

    // Overlays (all normalized [0, 1])
    this.guessPin = null;      // { x, y }
    this.truthPin = null;      // { x, y, label? }
    this.resultLine = null;    // { guess, truth, distanceText? }
    this.summaryRounds = [];   // [{ roundIndex, guess, truth, score }]
    this.ghostPins = [];       // [{ id, title, x, y, active? }] for editor reference

    // Drag state
    this._dragging = false;
    this._downX = 0;
    this._downY = 0;
    this._lastX = 0;
    this._lastY = 0;
    this._movedDist = 0;
    this._destroyed = false;

    this._bindEvents();
    this.resize();
  }

  _bindEvents() {
    const c = this.canvas;
    this._pointers = new Map();
    this._pinchDist = 0;
    this._pinchMid = null;
    this._hadPinch = false;

    this._onPointerDown = (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      this._pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType });
      try {
        c.setPointerCapture(e.pointerId);
      } catch (_) {
        // ignore
      }
      if (this._pointers.size === 1) {
        this._dragging = true;
        this._hadPinch = false;
        this._downX = e.clientX;
        this._downY = e.clientY;
        this._lastX = e.clientX;
        this._lastY = e.clientY;
        this._movedDist = 0;
        this._pinchDist = 0;
        this._pinchMid = null;
        c.classList.add('dragging');
      } else if (this._pointers.size === 2) {
        this._dragging = false;
        this._hadPinch = true;
        const pts = Array.from(this._pointers.values());
        this._pinchDist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
        this._pinchMid = { x: (pts[0].x + pts[1].x) * 0.5, y: (pts[0].y + pts[1].y) * 0.5 };
      }
    };

    this._onPointerMove = (e) => {
      if (!this._pointers.has(e.pointerId) || !this.img) return;
      const prev = this._pointers.get(e.pointerId);
      this._pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: prev.type });

      if (this._pointers.size === 2) {
        const pts = Array.from(this._pointers.values());
        const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
        const mid = { x: (pts[0].x + pts[1].x) * 0.5, y: (pts[0].y + pts[1].y) * 0.5 };
        if (this._pinchMid) {
          this.offsetX += mid.x - this._pinchMid.x;
          this.offsetY += mid.y - this._pinchMid.y;
          this._clampPan();
        }
        if (this._pinchDist > 12 && dist > 12) {
          const rect = c.getBoundingClientRect();
          const sx = mid.x - rect.left;
          const sy = mid.y - rect.top;
          this.zoomAt(sx, sy, dist / this._pinchDist);
        } else {
          this.render();
        }
        this._pinchDist = dist;
        this._pinchMid = mid;
        return;
      }

      if (!this._dragging || this._pointers.size !== 1) return;
      const dx = e.clientX - this._lastX;
      const dy = e.clientY - this._lastY;
      this._lastX = e.clientX;
      this._lastY = e.clientY;
      this._movedDist += Math.hypot(dx, dy);
      this.offsetX += dx;
      this.offsetY += dy;
      this._clampPan();
      this.render();
    };

    this._onPointerUp = (e) => {
      const wasDragging = this._dragging;
      const hadPinch = this._hadPinch;
      const pType = e.pointerType;
      this._pointers.delete(e.pointerId);

      if (this._pointers.size === 1) {
        const rem = Array.from(this._pointers.values())[0];
        this._dragging = true;
        this._lastX = rem.x;
        this._lastY = rem.y;
        this._pinchDist = 0;
        this._pinchMid = null;
        return;
      }

      this._dragging = false;
      this._pinchDist = 0;
      this._pinchMid = null;
      this._hadPinch = false;
      c.classList.remove('dragging');

      if (!wasDragging || hadPinch) return;
      const tapThreshold = pType === 'touch' ? 11 : 6;
      const totalTravel = Math.hypot(e.clientX - this._downX, e.clientY - this._downY);
      if (this.interactive && this.img && this._movedDist <= tapThreshold && totalTravel <= tapThreshold) {
        const rect = c.getBoundingClientRect();
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;
        const norm = this.screenToNorm(sx, sy);
        if (norm.x >= 0 && norm.x <= 1 && norm.y >= 0 && norm.y <= 1) {
          this.guessPin = norm;
          this.render();
          if (this.onPick) this.onPick(norm);
        }
      }
    };

    this._onPointerCancel = (e) => {
      if (e && e.pointerId !== undefined) {
        this._pointers.delete(e.pointerId);
      } else {
        this._pointers.clear();
      }
      if (this._pointers.size === 0) {
        this._dragging = false;
        this._pinchDist = 0;
        this._pinchMid = null;
        this._hadPinch = false;
        c.classList.remove('dragging');
      }
    };

    this._onWheel = (e) => {
      e.preventDefault();
      if (!this.img) return;
      const rect = c.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const factor = Math.exp(-e.deltaY * 0.0018);
      this.zoomAt(sx, sy, factor);
    };

    this._onResize = () => this.resize();

    c.addEventListener('pointerdown', this._onPointerDown);
    c.addEventListener('pointermove', this._onPointerMove);
    c.addEventListener('pointerup', this._onPointerUp);
    c.addEventListener('pointercancel', this._onPointerCancel);
    c.addEventListener('wheel', this._onWheel, { passive: false });
    window.addEventListener('resize', this._onResize);

    if (typeof ResizeObserver !== 'undefined') {
      this._ro = new ResizeObserver(() => this.resize());
      this._ro.observe(c);
    }
  }

  loadMap(imageUrl, mapMeta = null) {
    this.mapMeta = mapMeta;
    return loadSharedMapImage(imageUrl).then((img) => {
      if (this._destroyed) return { width: this.imgW, height: this.imgH };
      this.img = img;
      this.imgW = img.naturalWidth || (mapMeta && mapMeta.width) || 1;
      this.imgH = img.naturalHeight || (mapMeta && mapMeta.height) || 1;
      this.resize(false);
      this.resetFocus();
      return { width: this.imgW, height: this.imgH };
    });
  }

  resize(keepCenter = true) {
    if (this._destroyed) return;
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return;
    const prevW = this._cssW || rect.width;
    const prevH = this._cssH || rect.height;
    const centerNorm = keepCenter && this.img ? this.screenToNorm(prevW / 2, prevH / 2) : null;

    this._cssW = rect.width;
    this._cssH = rect.height;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this._dpr = dpr;
    this.canvas.width = Math.round(rect.width * dpr);
    this.canvas.height = Math.round(rect.height * dpr);

    if (this.img) {
      const fitScale = Math.min(rect.width / this.imgW, rect.height / this.imgH);
      this.minScale = fitScale * 0.9;
      this.maxScale = Math.max(fitScale * 14, 3.2);
      if (centerNorm) {
        this.scale = Math.max(this.minScale, Math.min(this.maxScale, this.scale));
        this.offsetX = rect.width / 2 - centerNorm.x * this.imgW * this.scale;
        this.offsetY = rect.height / 2 - centerNorm.y * this.imgH * this.scale;
        this._clampPan();
      }
    }
    this.render();
  }

  resetFocus() {
    if (!this.img || !this._cssW || !this._cssH) return;
    const box = (this.mapMeta && this.mapMeta.defaultFocusBox) || { x1: 0.05, y1: 0.05, x2: 0.95, y2: 0.95 };
    this.fitPoints(
      [
        { x: box.x1, y: box.y1 },
        { x: box.x2, y: box.y2 },
      ],
      0.06,
    );
  }

  fitPoints(points, paddingRatio = 0.22) {
    if (!this.img || !this._cssW || !this._cssH || !points || points.length === 0) return;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const p of points) {
      if (!p) continue;
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
    if (!Number.isFinite(minX)) return;

    // Ensure non-zero span when points are very close
    const spanX = Math.max(maxX - minX, 0.14);
    const spanY = Math.max(maxY - minY, 0.14);
    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;

    const availW = this._cssW * (1 - paddingRatio * 2);
    const availH = this._cssH * (1 - paddingRatio * 2);
    const targetScale = Math.min(availW / (spanX * this.imgW), availH / (spanY * this.imgH));
    this.scale = Math.max(this.minScale, Math.min(this.maxScale * 0.7, targetScale));
    this.offsetX = this._cssW / 2 - cx * this.imgW * this.scale;
    this.offsetY = this._cssH / 2 - cy * this.imgH * this.scale;
    this._clampPan();
    this.render();
  }

  zoomAt(sx, sy, factor) {
    const newScale = Math.max(this.minScale, Math.min(this.maxScale, this.scale * factor));
    const ratio = newScale / this.scale;
    this.offsetX = sx - (sx - this.offsetX) * ratio;
    this.offsetY = sy - (sy - this.offsetY) * ratio;
    this.scale = newScale;
    this._clampPan();
    this.render();
  }

  _clampPan() {
    if (!this.img || !this._cssW || !this._cssH) return;
    const drawW = this.imgW * this.scale;
    const drawH = this.imgH * this.scale;
    const marginX = Math.min(this._cssW * 0.35, 160);
    const marginY = Math.min(this._cssH * 0.35, 160);
    const minOffX = this._cssW - drawW - marginX;
    const maxOffX = marginX;
    const minOffY = this._cssH - drawH - marginY;
    const maxOffY = marginY;

    if (drawW <= this._cssW) {
      this.offsetX = (this._cssW - drawW) / 2;
    } else {
      this.offsetX = Math.max(minOffX, Math.min(maxOffX, this.offsetX));
    }
    if (drawH <= this._cssH) {
      this.offsetY = (this._cssH - drawH) / 2;
    } else {
      this.offsetY = Math.max(minOffY, Math.min(maxOffY, this.offsetY));
    }
  }

  screenToNorm(sx, sy) {
    return {
      x: (sx - this.offsetX) / (this.imgW * this.scale),
      y: (sy - this.offsetY) / (this.imgH * this.scale),
    };
  }

  normToScreen(nx, ny) {
    return {
      x: this.offsetX + nx * this.imgW * this.scale,
      y: this.offsetY + ny * this.imgH * this.scale,
    };
  }

  setInteractive(flag) {
    this.interactive = Boolean(flag);
  }

  setGuessPin(pt) {
    this.guessPin = pt ? { x: pt.x, y: pt.y, label: pt.label || '' } : null;
    this.render();
  }

  setTruthPin(pt) {
    this.truthPin = pt ? { x: pt.x, y: pt.y, label: pt.label || '' } : null;
    this.render();
  }

  setResultLine(guessPt, truthPt, distanceText = '') {
    this.resultLine = guessPt && truthPt ? { guess: guessPt, truth: truthPt, distanceText } : null;
    this.render();
  }

  setSummaryRounds(rounds) {
    this.summaryRounds = Array.isArray(rounds) ? rounds : [];
    this.render();
  }

  setGhostPins(pins) {
    this.ghostPins = Array.isArray(pins) ? pins : [];
    this.render();
  }

  clearOverlays() {
    this.guessPin = null;
    this.truthPin = null;
    this.resultLine = null;
    this.summaryRounds = [];
    this.render();
  }

  _drawPin(ctx, sx, sy, color, innerColor, badgeText = '') {
    ctx.save();
    // Outer soft glow
    ctx.beginPath();
    ctx.arc(sx, sy, 14, 0, Math.PI * 2);
    ctx.fillStyle = color + '33';
    ctx.fill();

    // Teardrop / beacon pin
    ctx.beginPath();
    ctx.arc(sx, sy - 11, 8.5, Math.PI * 0.8, Math.PI * 2.2);
    ctx.lineTo(sx, sy + 1);
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = '#090d16';
    ctx.stroke();

    // Inner dot or round number
    ctx.beginPath();
    ctx.arc(sx, sy - 11, 3.4, 0, Math.PI * 2);
    ctx.fillStyle = innerColor;
    ctx.fill();

    if (badgeText) {
      ctx.font = '700 11px "Microsoft YaHei", system-ui, sans-serif';
      const tw = ctx.measureText(badgeText).width;
      const bw = tw + 12;
      const bh = 20;
      const bx = sx - bw / 2;
      const by = sy - 42;
      ctx.fillStyle = 'rgba(10, 14, 24, 0.9)';
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.roundRect(bx, by, bw, bh, 6);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#f8fafc';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(badgeText, sx, by + bh / 2);
    }
    ctx.restore();
  }

  _drawDashedLine(ctx, p1, p2, labelText = '') {
    ctx.save();
    ctx.beginPath();
    ctx.setLineDash([6, 5]);
    ctx.moveTo(p1.x, p1.y);
    ctx.lineTo(p2.x, p2.y);
    ctx.lineWidth = 2.4;
    ctx.strokeStyle = '#fbbf24';
    ctx.shadowColor = 'rgba(251, 191, 36, 0.55)';
    ctx.shadowBlur = 8;
    ctx.stroke();
    ctx.setLineDash([]);

    if (labelText) {
      const mx = (p1.x + p2.x) / 2;
      const my = (p1.y + p2.y) / 2;
      ctx.font = '700 12px "Microsoft YaHei", system-ui, sans-serif';
      const tw = ctx.measureText(labelText).width;
      const bw = tw + 14;
      const bh = 22;
      ctx.shadowBlur = 0;
      ctx.fillStyle = 'rgba(10, 14, 24, 0.92)';
      ctx.strokeStyle = 'rgba(251, 191, 36, 0.85)';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.roundRect(mx - bw / 2, my - bh / 2, bw, bh, 999);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#fde68a';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(labelText, mx, my);
    }
    ctx.restore();
  }

  render() {
    if (!this._cssW || !this._cssH) return;
    const ctx = this.ctx;
    const dpr = this._dpr || 1;
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    ctx.fillStyle = '#070a10';
    ctx.fillRect(0, 0, this._cssW, this._cssH);

    if (this.img) {
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(this.img, this.offsetX, this.offsetY, this.imgW * this.scale, this.imgH * this.scale);
    }

    // Ghost pins (editor existing spots)
    for (const gp of this.ghostPins) {
      const sp = this.normToScreen(gp.x, gp.y);
      ctx.save();
      ctx.beginPath();
      ctx.arc(sp.x, sp.y, gp.active ? 7 : 5, 0, Math.PI * 2);
      ctx.fillStyle = gp.active ? '#f472b6' : 'rgba(148, 163, 184, 0.72)';
      ctx.fill();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = '#090d16';
      ctx.stroke();
      ctx.restore();
    }

    // Multi-round summary lines + numbered markers
    for (const r of this.summaryRounds) {
      const tp = this.normToScreen(r.truth.x, r.truth.y);
      if (r.guess) {
        const gp = this.normToScreen(r.guess.x, r.guess.y);
        this._drawDashedLine(ctx, gp, tp, '');
        this._drawPin(ctx, gp.x, gp.y, '#38bdf8', '#e0f2fe', `猜#${r.roundIndex}`);
      }
      this._drawPin(ctx, tp.x, tp.y, '#f472b6', '#fdf2f8', `真#${r.roundIndex}`);
    }

    // Single round result line
    if (this.resultLine) {
      const gp = this.normToScreen(this.resultLine.guess.x, this.resultLine.guess.y);
      const tp = this.normToScreen(this.resultLine.truth.x, this.resultLine.truth.y);
      this._drawDashedLine(ctx, gp, tp, this.resultLine.distanceText || '');
    }

    if (this.guessPin) {
      const gp = this.normToScreen(this.guessPin.x, this.guessPin.y);
      this._drawPin(ctx, gp.x, gp.y, '#38bdf8', '#ffffff', this.guessPin.label || (this.truthPin ? '你的猜测' : ''));
    }

    if (this.truthPin) {
      const tp = this.normToScreen(this.truthPin.x, this.truthPin.y);
      this._drawPin(ctx, tp.x, tp.y, '#f472b6', '#ffffff', this.truthPin.label || '真实位置');
    }

    ctx.restore();
  }

  destroy() {
    this._destroyed = true;
    const c = this.canvas;
    c.removeEventListener('pointerdown', this._onPointerDown);
    c.removeEventListener('pointermove', this._onPointerMove);
    c.removeEventListener('pointerup', this._onPointerUp);
    c.removeEventListener('pointercancel', this._onPointerCancel);
    c.removeEventListener('wheel', this._onWheel);
    window.removeEventListener('resize', this._onResize);
    if (this._ro) this._ro.disconnect();
  }
}
