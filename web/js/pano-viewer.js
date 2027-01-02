/**
 * 零依赖纯 WebGL 360° 等距柱状全景查看器组件。
 * 支持：360° 无限环顾、惯性阻尼、滚轮 FOV 缩放、有效俯仰角自动锁边、
 *      northOffsetDeg 真实正北罗盘校准与实时回调。
 */

import { normalizeHeadingDeg } from './scoring.js';

const VS_SRC = `
  attribute vec2 aPos;
  varying vec2 vUv;
  void main() {
    vUv = aPos;
    gl_Position = vec4(aPos, 0.0, 1.0);
  }
`;

const FS_SRC = `
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D uTex;
  uniform float uYaw;
  uniform float uPitch;
  uniform float uFov;
  uniform float uAspect;
  const float PI = 3.14159265359;

  void main() {
    float tanHalf = tan(uFov * 0.5);
    vec3 ray = normalize(vec3(
      vUv.x * uAspect * tanHalf,
      vUv.y * tanHalf,
      1.0
    ));

    float cp = cos(uPitch), sp = sin(uPitch);
    vec3 r1 = vec3(
      ray.x,
      ray.y * cp + ray.z * sp,
      -ray.y * sp + ray.z * cp
    );

    float cy = cos(uYaw), sy = sin(uYaw);
    vec3 dir = vec3(
      r1.x * cy + r1.z * sy,
      r1.y,
      -r1.x * sy + r1.z * cy
    );

    float lon = atan(dir.x, dir.z);
    float lat = asin(clamp(dir.y, -1.0, 1.0));
    float u = (lon / (2.0 * PI)) + 0.5;
    float v = 0.5 - (lat / PI);
    gl_FragColor = texture2D(uTex, vec2(u, v));
  }
`;

export class PanoViewer {
  constructor(canvas, options = {}) {
    this.canvas = canvas;
    this.onViewChange = options.onViewChange || null;
    this.gl = canvas.getContext('webgl', { antialias: true, preserveDrawingBuffer: false });
    if (!this.gl) {
      throw new Error('当前浏览器不支持 WebGL，无法渲染 360° 全景图。');
    }

    this.state = {
      yaw: 0,
      pitch: 0,
      fov: 64,
      vx: 0,
      vy: 0,
      lockPitch: true,
      autoSpin: false,
      northOffsetDeg: 0,
      minPitchDeg: -22,
      maxPitchDeg: 22,
      ready: false,
      loadToken: 0,
    };

    this._dragging = false;
    this._lastX = 0;
    this._lastY = 0;
    this._rafId = 0;
    this._destroyed = false;
    this._imgCache = new Map();
    this._maxCachedPanos = 4;

    this._initGL();
    this._bindEvents();
    this.resize();
    this._loop();
  }

  _compileShader(type, src) {
    const gl = this.gl;
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      throw new Error(`WebGL 着色器编译失败: ${gl.getShaderInfoLog(sh)}`);
    }
    return sh;
  }

  _initGL() {
    const gl = this.gl;
    const prog = gl.createProgram();
    gl.attachShader(prog, this._compileShader(gl.VERTEX_SHADER, VS_SRC));
    gl.attachShader(prog, this._compileShader(gl.FRAGMENT_SHADER, FS_SRC));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error(`WebGL 程序链接失败: ${gl.getProgramInfoLog(prog)}`);
    }
    gl.useProgram(prog);
    this._prog = prog;

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const locPos = gl.getAttribLocation(prog, 'aPos');
    gl.enableVertexAttribArray(locPos);
    gl.vertexAttribPointer(locPos, 2, gl.FLOAT, false, 0, 0);

    this._uYaw = gl.getUniformLocation(prog, 'uYaw');
    this._uPitch = gl.getUniformLocation(prog, 'uPitch');
    this._uFov = gl.getUniformLocation(prog, 'uFov');
    this._uAspect = gl.getUniformLocation(prog, 'uAspect');

    this._tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this._tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  }

  _bindEvents() {
    const c = this.canvas;
    this._pointers = new Map();
    this._pinchDist = 0;

    this._onPointerDown = (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      this._pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      this.state.vx = 0;
      this.state.vy = 0;
      try {
        c.setPointerCapture(e.pointerId);
      } catch (_) {
        // ignore synthetic events
      }
      if (this._pointers.size === 1) {
        this._dragging = true;
        this._lastX = e.clientX;
        this._lastY = e.clientY;
        this._pinchDist = 0;
        c.classList.add('dragging');
      } else if (this._pointers.size === 2) {
        this._dragging = false;
        const pts = Array.from(this._pointers.values());
        this._pinchDist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      }
    };

    this._onPointerMove = (e) => {
      if (!this._pointers.has(e.pointerId)) return;
      this._pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (this._pointers.size === 2) {
        const pts = Array.from(this._pointers.values());
        const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
        if (this._pinchDist > 12 && dist > 12) {
          const ratio = this._pinchDist / dist;
          const maxFov = this.state.lockPitch ? this._maxLockedFov() : 100;
          this.state.fov = Math.max(26, Math.min(maxFov, this.state.fov * ratio));
          this._clampPitch();
        }
        this._pinchDist = dist;
        return;
      }

      if (!this._dragging || this._pointers.size !== 1) return;
      const dx = e.clientX - this._lastX;
      const dy = e.clientY - this._lastY;
      this._lastX = e.clientX;
      this._lastY = e.clientY;
      const rect = c.getBoundingClientRect();
      const sens = (this.state.fov / Math.max(rect.height, 420)) * 1.12;
      this.state.yaw -= dx * sens;
      this.state.pitch += dy * sens;
      this.state.vx = -dx * sens * 0.36;
      this.state.vy = dy * sens * 0.36;
      this._clampPitch();
    };

    this._onPointerEnd = (e) => {
      if (e && e.pointerId !== undefined) {
        this._pointers.delete(e.pointerId);
      } else {
        this._pointers.clear();
      }
      if (this._pointers.size === 1) {
        const remaining = Array.from(this._pointers.values())[0];
        this._dragging = true;
        this._lastX = remaining.x;
        this._lastY = remaining.y;
        this._pinchDist = 0;
      } else {
        this._dragging = false;
        this._pinchDist = 0;
        c.classList.remove('dragging');
      }
    };

    this._onWheel = (e) => {
      e.preventDefault();
      const maxFov = this.state.lockPitch ? this._maxLockedFov() : 100;
      this.state.fov = Math.max(26, Math.min(maxFov, this.state.fov + e.deltaY * 0.045));
      this._clampPitch();
    };
    this._onResize = () => this.resize();

    c.addEventListener('pointerdown', this._onPointerDown);
    c.addEventListener('pointermove', this._onPointerMove);
    c.addEventListener('pointerup', this._onPointerEnd);
    c.addEventListener('pointercancel', this._onPointerEnd);
    c.addEventListener('wheel', this._onWheel, { passive: false });
    window.addEventListener('resize', this._onResize);

    if (typeof ResizeObserver !== 'undefined') {
      this._ro = new ResizeObserver(() => this.resize());
      this._ro.observe(c);
    }
  }

  _maxLockedFov() {
    const band = Math.max(16, this.state.maxPitchDeg - this.state.minPitchDeg);
    return Math.min(72, Math.max(22, band * 0.96));
  }

  _clampPitch() {
    if (this.state.lockPitch) {
      const maxFov = this._maxLockedFov();
      if (this.state.fov > maxFov) this.state.fov = maxFov;
      const half = this.state.fov * 0.5;
      const mid = (this.state.minPitchDeg + this.state.maxPitchDeg) * 0.5;
      const maxAllowed = this.state.maxPitchDeg - half;
      const minAllowed = this.state.minPitchDeg + half;
      if (minAllowed >= maxAllowed) {
        this.state.pitch = mid;
      } else {
        this.state.pitch = Math.max(minAllowed, Math.min(maxAllowed, this.state.pitch));
      }
    } else {
      this.state.pitch = Math.max(-85, Math.min(85, this.state.pitch));
    }
  }

  resize() {
    if (this._destroyed) return;
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.round(rect.width * dpr);
    const h = Math.round(rect.height * dpr);
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
      this.gl.viewport(0, 0, w, h);
    }
  }

  _ensurePotSource(img) {
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    const isPot = (n) => n > 0 && (n & (n - 1)) === 0;
    if (isPot(w) && isPot(h)) return img;
    const nearestPot = (n, cap) => {
      let p = 1;
      while (p < n && p < cap) p <<= 1;
      return Math.min(p, cap);
    };
    const tw = nearestPot(w, 4096);
    const th = nearestPot(h, 2048);
    const off = document.createElement('canvas');
    off.width = tw;
    off.height = th;
    const octx = off.getContext('2d');
    octx.drawImage(img, 0, 0, tw, th);
    return off;
  }

  _loadImageOnce(srcUrl) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.decoding = 'async';
      img.onload = () => {
        if (typeof img.decode === 'function') {
          img.decode().then(() => resolve(img)).catch(() => resolve(img));
        } else {
          resolve(img);
        }
      };
      img.onerror = () => reject(new Error(`全景图加载失败: ${srcUrl}`));
      img.src = srcUrl;
    });
  }

  _fetchImage(imageUrl, opts = {}) {
    const retries = Number.isInteger(opts.retries) ? Math.max(0, opts.retries) : 0;
    const forceReload = Boolean(opts.forceReload);
    const shouldContinue = typeof opts.shouldContinue === 'function' ? opts.shouldContinue : () => !this._destroyed;
    const onRetry = typeof opts.onRetry === 'function' ? opts.onRetry : null;

    if (forceReload) {
      this._imgCache.delete(imageUrl);
    } else {
      const cached = this._imgCache.get(imageUrl);
      if (cached) {
        this._imgCache.delete(imageUrl);
        this._imgCache.set(imageUrl, cached);
        return cached;
      }
    }

    const attemptLoad = async () => {
      let lastErr = null;
      for (let attempt = 0; attempt <= retries; attempt += 1) {
        if (!shouldContinue()) {
          throw new Error('SUPERSEDED');
        }
        const src =
          attempt === 0 && !forceReload
            ? imageUrl
            : `${imageUrl}${imageUrl.includes('?') ? '&' : '?'}_r=${Date.now()}_${attempt}`;
        try {
          return await this._loadImageOnce(src);
        } catch (err) {
          lastErr = err;
          if (attempt < retries && shouldContinue()) {
            const delayMs = 600 * (attempt + 1);
            if (onRetry) onRetry(attempt + 1, retries);
            await new Promise((r) => setTimeout(r, delayMs));
          }
        }
      }
      this._imgCache.delete(imageUrl);
      throw lastErr || new Error(`全景图加载失败: ${imageUrl}`);
    };

    const promise = attemptLoad();
    this._imgCache.set(imageUrl, promise);
    while (this._imgCache.size > this._maxCachedPanos) {
      const oldestKey = this._imgCache.keys().next().value;
      this._imgCache.delete(oldestKey);
    }
    return promise;
  }

  clearCachedPanorama(imageUrl) {
    if (imageUrl) this._imgCache.delete(imageUrl);
  }

  preloadPanorama(imageUrl) {
    if (!imageUrl || this._destroyed) return Promise.resolve(null);
    return this._fetchImage(imageUrl, { retries: 0 }).catch(() => null);
  }

  loadPanorama(imageUrl, opts = {}) {
    const token = ++this.state.loadToken;
    this.state.ready = false;
    this.state.northOffsetDeg = Number.isFinite(opts.northOffsetDeg) ? opts.northOffsetDeg : 0;
    this.state.minPitchDeg = Number.isFinite(opts.minPitchDeg) ? opts.minPitchDeg : -22;
    this.state.maxPitchDeg = Number.isFinite(opts.maxPitchDeg) ? opts.maxPitchDeg : 22;

    const band = Math.max(16, this.state.maxPitchDeg - this.state.minPitchDeg);
    this.state.fov = Math.max(26, Math.min(58, band * 0.86));
    this.state.pitch = (this.state.minPitchDeg + this.state.maxPitchDeg) * 0.5;
    this.state.vx = 0;
    this.state.vy = 0;

    if (Number.isFinite(opts.initialHeadingDeg)) {
      this.state.yaw = this.state.northOffsetDeg + opts.initialHeadingDeg;
    } else if (Number.isFinite(opts.initialRawYawDeg)) {
      this.state.yaw = opts.initialRawYawDeg;
    } else {
      this.state.yaw = this.state.northOffsetDeg;
    }

    const retries = Number.isInteger(opts.retries) ? opts.retries : 2;
    return this._fetchImage(imageUrl, {
      retries,
      forceReload: Boolean(opts.forceReload),
      shouldContinue: () => !this._destroyed && token === this.state.loadToken,
      onRetry: opts.onRetry,
    }).then(
      (img) => {
        if (this._destroyed || token !== this.state.loadToken) {
          return { superseded: true };
        }
        const gl = this.gl;
        const source = this._ensurePotSource(img);
        gl.bindTexture(gl.TEXTURE_2D, this._tex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
        this.state.ready = true;
        this._clampPitch();
        this.resize();
        return { width: img.naturalWidth, height: img.naturalHeight, superseded: false };
      },
      (err) => {
        if (this._destroyed || token !== this.state.loadToken || (err && err.message === 'SUPERSEDED')) {
          return { superseded: true };
        }
        throw err;
      },
    );
  }

  setNorthOffset(deg) {
    this.state.northOffsetDeg = Number.isFinite(deg) ? deg : 0;
  }

  setLockPitch(locked) {
    this.state.lockPitch = Boolean(locked);
    this._clampPitch();
  }

  setAutoSpin(enabled) {
    this.state.autoSpin = Boolean(enabled);
  }

  resetView() {
    this.state.yaw = this.state.northOffsetDeg;
    this.state.pitch = (this.state.minPitchDeg + this.state.maxPitchDeg) * 0.5;
    this.state.vx = 0;
    this.state.vy = 0;
    const band = Math.max(16, this.state.maxPitchDeg - this.state.minPitchDeg);
    this.state.fov = Math.max(26, Math.min(58, band * 0.86));
    this._clampPitch();
  }

  getRawYawDeg() {
    return ((this.state.yaw % 360) + 360) % 360;
  }

  getHeadingDeg() {
    return normalizeHeadingDeg(this.state.yaw, this.state.northOffsetDeg);
  }

  _loop() {
    if (this._destroyed) return;
    this._rafId = requestAnimationFrame(() => this._loop());
    if (!this.state.ready) return;

    if (!this._dragging) {
      if (Math.abs(this.state.vx) > 0.01 || Math.abs(this.state.vy) > 0.01) {
        this.state.yaw += this.state.vx;
        this.state.pitch += this.state.vy;
        this.state.vx *= 0.91;
        this.state.vy *= 0.91;
        this._clampPitch();
      } else if (this.state.autoSpin) {
        this.state.yaw += 0.12;
      }
    }

    const gl = this.gl;
    gl.uniform1f(this._uYaw, (this.state.yaw * Math.PI) / 180);
    gl.uniform1f(this._uPitch, (this.state.pitch * Math.PI) / 180);
    gl.uniform1f(this._uFov, (this.state.fov * Math.PI) / 180);
    gl.uniform1f(this._uAspect, this.canvas.width / Math.max(this.canvas.height, 1));
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    if (this.onViewChange) {
      this.onViewChange({
        rawYawDeg: this.getRawYawDeg(),
        headingDeg: this.getHeadingDeg(),
        pitchDeg: this.state.pitch,
        fovDeg: this.state.fov,
      });
    }
  }

  destroy() {
    this._destroyed = true;
    cancelAnimationFrame(this._rafId);
    const c = this.canvas;
    c.removeEventListener('pointerdown', this._onPointerDown);
    c.removeEventListener('pointermove', this._onPointerMove);
    c.removeEventListener('pointerup', this._onPointerEnd);
    c.removeEventListener('pointercancel', this._onPointerEnd);
    c.removeEventListener('wheel', this._onWheel);
    window.removeEventListener('resize', this._onResize);
    if (this._ro) this._ro.disconnect();
  }
}
