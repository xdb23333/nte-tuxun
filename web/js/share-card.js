/**
 * 纯前端 Canvas 战绩分享卡片生成器（零外部字体 / 零 CDN，导出 PNG 适合直接发 B 站动态与评论区）。
 */

import { MAX_ROUND_SCORE, getDifficultyLabel } from './scoring.js';

function drawRoundRect(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function truncateText(ctx, text, maxWidth) {
  const s = String(text || '');
  if (ctx.measureText(s).width <= maxWidth) return s;
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (ctx.measureText(`${s.slice(0, mid)}…`).width <= maxWidth) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return `${s.slice(0, lo)}…`;
}

export function renderShareCardCanvas({
  results = [],
  totalScore = 0,
  maxTotalScore = 25000,
  gradeInfo = { grade: 'A', label: '资深异象猎人' },
  modeLabel = '全部混抽',
  timedMode = false,
  mapCanvas = null,
  challengeInfo = null,
  siteHost = '',
} = {}) {
  const W = 900;
  const rowH = 74;
  const listH = Math.max(1, results.length) * (rowH + 10);
  const hasPkBanner = Boolean(challengeInfo && Number.isFinite(challengeInfo.challengerScore));
  const H = 640 + (hasPkBanner ? 62 : 0) + listH + 74;

  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');

  // Deep urban neon background
  const bg = ctx.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, '#070b14');
  bg.addColorStop(0.55, '#0d1527');
  bg.addColorStop(1, '#120d22');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  // Subtle glow accents
  const g1 = ctx.createRadialGradient(130, 110, 10, 130, 110, 340);
  g1.addColorStop(0, 'rgba(56, 189, 248, 0.22)');
  g1.addColorStop(1, 'rgba(56, 189, 248, 0)');
  ctx.fillStyle = g1;
  ctx.fillRect(0, 0, W, H);

  const g2 = ctx.createRadialGradient(W - 120, H - 180, 10, W - 120, H - 180, 360);
  g2.addColorStop(0, 'rgba(244, 114, 182, 0.18)');
  g2.addColorStop(1, 'rgba(244, 114, 182, 0)');
  ctx.fillStyle = g2;
  ctx.fillRect(0, 0, W, H);

  const fontSans = '"PingFang SC", "Microsoft YaHei", "Segoe UI", system-ui, sans-serif';
  const pad = 42;

  // Brand pill
  drawRoundRect(ctx, pad, 34, 290, 32, 16);
  ctx.fillStyle = 'rgba(56, 189, 248, 0.16)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(56, 189, 248, 0.45)';
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.fillStyle = '#7dd3fc';
  ctx.font = `700 14px ${fontSans}`;
  ctx.fillText('异环街溜子之战 · 360° HETHEREAU', pad + 18, 55);

  // Mode tag on right
  const modeTag = `${modeLabel}${timedMode ? ' · 60秒限时' : ' · 自由探索'}`;
  ctx.font = `600 14px ${fontSans}`;
  const modeW = ctx.measureText(modeTag).width + 28;
  drawRoundRect(ctx, W - pad - modeW, 34, modeW, 32, 16);
  ctx.fillStyle = 'rgba(255, 255, 255, 0.06)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.16)';
  ctx.stroke();
  ctx.fillStyle = '#cbd5e1';
  ctx.fillText(modeTag, W - pad - modeW + 14, 55);

  // Title & Grade hero row
  const heroY = 92;
  drawRoundRect(ctx, pad, heroY, W - pad * 2, 128, 22);
  ctx.fillStyle = 'rgba(15, 23, 42, 0.85)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.24)';
  ctx.lineWidth = 1.5;
  ctx.stroke();

  // Grade badge box
  const badgeGrad = ctx.createLinearGradient(pad + 22, heroY + 20, pad + 110, heroY + 108);
  badgeGrad.addColorStop(0, '#38bdf8');
  badgeGrad.addColorStop(1, '#f472b6');
  drawRoundRect(ctx, pad + 22, heroY + 20, 88, 88, 20);
  ctx.fillStyle = badgeGrad;
  ctx.fill();
  ctx.fillStyle = '#07111f';
  ctx.font = `900 50px ${fontSans}`;
  ctx.textAlign = 'center';
  ctx.fillText(gradeInfo.grade || 'A', pad + 66, heroY + 82);
  ctx.textAlign = 'left';

  // Grade label & score
  ctx.fillStyle = '#f8fafc';
  ctx.font = `900 32px ${fontSans}`;
  ctx.fillText(gradeInfo.label || '海特洛街溜子', pad + 132, heroY + 60);

  ctx.fillStyle = '#94a3b8';
  ctx.font = `600 18px ${fontSans}`;
  ctx.fillText('本局总分', pad + 132, heroY + 96);

  ctx.fillStyle = '#fde68a';
  ctx.font = `900 30px ${fontSans}`;
  const scoreStr = totalScore.toLocaleString('en-US');
  ctx.fillText(scoreStr, pad + 216, heroY + 98);
  const sw = ctx.measureText(scoreStr).width;
  ctx.fillStyle = '#94a3b8';
  ctx.font = `600 18px ${fontSans}`;
  ctx.fillText(` / ${maxTotalScore.toLocaleString('en-US')}`, pad + 220 + sw, heroY + 96);

  // Percentage pill on far right
  const pct = maxTotalScore > 0 ? Math.round((totalScore / maxTotalScore) * 100) : 0;
  ctx.textAlign = 'right';
  ctx.fillStyle = '#38bdf8';
  ctx.font = `900 34px ${fontSans}`;
  ctx.fillText(`${pct}%`, W - pad - 24, heroY + 76);
  ctx.fillStyle = '#64748b';
  ctx.font = `600 13px ${fontSans}`;
  ctx.fillText('精准度评分', W - pad - 24, heroY + 100);
  ctx.textAlign = 'left';

  let cursorY = heroY + 146;

  // Optional PK banner
  if (hasPkBanner) {
    const diff = totalScore - challengeInfo.challengerScore;
    const who = challengeInfo.challengerName ? `@${challengeInfo.challengerName}` : '发起人';
    const won = diff > 0;
    const tied = diff === 0;
    drawRoundRect(ctx, pad, cursorY, W - pad * 2, 46, 12);
    ctx.fillStyle = won
      ? 'rgba(52, 211, 153, 0.16)'
      : tied
        ? 'rgba(56, 189, 248, 0.16)'
        : 'rgba(244, 114, 182, 0.16)';
    ctx.fill();
    ctx.strokeStyle = won
      ? 'rgba(52, 211, 153, 0.5)'
      : tied
        ? 'rgba(56, 189, 248, 0.5)'
        : 'rgba(244, 114, 182, 0.5)';
    ctx.stroke();
    ctx.fillStyle = won ? '#a7f3d0' : tied ? '#bae6fd' : '#fbcfe8';
    ctx.font = `700 16px ${fontSans}`;
    const pkText = won
      ? `⚔️ 同题 PK 胜利！超越 ${who}（${challengeInfo.challengerScore} 分）+${diff} 分`
      : tied
        ? `⚔️ 同题 PK 战平！与 ${who} 同为 ${totalScore} 分`
        : `⚔️ 同题 PK 惜败！距 ${who}（${challengeInfo.challengerScore} 分）仅差 ${Math.abs(diff)} 分`;
    ctx.fillText(pkText, pad + 18, cursorY + 29);
    cursorY += 62;
  }

  // Live Summary Map Snapshot
  const mapH = 340;
  drawRoundRect(ctx, pad, cursorY, W - pad * 2, mapH, 18);
  ctx.save();
  ctx.clip();
  ctx.fillStyle = '#050810';
  ctx.fillRect(pad, cursorY, W - pad * 2, mapH);
  if (mapCanvas && mapCanvas.width > 0 && mapCanvas.height > 0) {
    const boxW = W - pad * 2;
    const scale = Math.max(boxW / mapCanvas.width, mapH / mapCanvas.height);
    const dw = mapCanvas.width * scale;
    const dh = mapCanvas.height * scale;
    const dx = pad + (boxW - dw) / 2;
    const dy = cursorY + (mapH - dh) / 2;
    ctx.drawImage(mapCanvas, dx, dy, dw, dh);
  }
  ctx.restore();
  drawRoundRect(ctx, pad, cursorY, W - pad * 2, mapH, 18);
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.26)';
  ctx.lineWidth = 1.5;
  ctx.stroke();

  cursorY += mapH + 22;

  // Section header
  ctx.fillStyle = '#94a3b8';
  ctx.font = `700 14px ${fontSans}`;
  ctx.fillText('各轮推理明细', pad + 4, cursorY + 14);
  cursorY += 26;

  // 5-round rows
  results.forEach((r, idx) => {
    drawRoundRect(ctx, pad, cursorY, W - pad * 2, rowH, 14);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.045)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.09)';
    ctx.lineWidth = 1;
    ctx.stroke();

    // Round badge
    drawRoundRect(ctx, pad + 14, cursorY + 17, 42, 40, 10);
    ctx.fillStyle = 'rgba(56, 189, 248, 0.16)';
    ctx.fill();
    ctx.fillStyle = '#7dd3fc';
    ctx.font = `800 16px ${fontSans}`;
    ctx.textAlign = 'center';
    ctx.fillText(`R${idx + 1}`, pad + 35, cursorY + 43);
    ctx.textAlign = 'left';

    // Title & sub
    ctx.fillStyle = '#f8fafc';
    ctx.font = `700 18px ${fontSans}`;
    const title = truncateText(ctx, r.spot.title, 480);
    ctx.fillText(title, pad + 72, cursorY + 34);

    const diffLabel = getDifficultyLabel(r.spot.difficulty);
    const errText = r.timedOut ? '⏱ 超时未标点' : `误差 ${r.distanceText}`;
    ctx.fillStyle = '#94a3b8';
    ctx.font = `500 14px ${fontSans}`;
    ctx.fillText(`${diffLabel} · ${errText}`, pad + 72, cursorY + 57);

    // Score + mini bar
    ctx.textAlign = 'right';
    ctx.fillStyle = r.score >= 4500 ? '#34d399' : r.score >= 2500 ? '#fde68a' : '#fb7185';
    ctx.font = `900 22px ${fontSans}`;
    ctx.fillText(`${r.score}`, W - pad - 18, cursorY + 36);
    ctx.textAlign = 'left';

    const barW = 110;
    const barX = W - pad - 18 - barW;
    const barY = cursorY + 48;
    drawRoundRect(ctx, barX, barY, barW, 8, 4);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.1)';
    ctx.fill();
    const fillW = Math.max(0, Math.min(barW, Math.round((r.score / MAX_ROUND_SCORE) * barW)));
    if (fillW > 0) {
      drawRoundRect(ctx, barX, barY, fillW, 8, 4);
      const bGrad = ctx.createLinearGradient(barX, 0, barX + barW, 0);
      bGrad.addColorStop(0, '#38bdf8');
      bGrad.addColorStop(1, '#34d399');
      ctx.fillStyle = bGrad;
      ctx.fill();
    }

    cursorY += rowH + 10;
  });

  // Footer
  ctx.fillStyle = '#64748b';
  ctx.font = `500 13px ${fontSans}`;
  const leftFoot = '《异环街溜子之战·海特洛市》粉丝非商用开源同人 · 美术素材归属 Hotta Studio';
  ctx.fillText(leftFoot, pad, H - 28);
  if (siteHost) {
    ctx.textAlign = 'right';
    ctx.fillStyle = '#7dd3fc';
    ctx.font = `700 13px ${fontSans}`;
    ctx.fillText(siteHost, W - pad, H - 28);
    ctx.textAlign = 'left';
  }

  return canvas;
}

export function downloadShareCardPng(canvas, filename = 'nte-tuxun-score.png') {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error('生成图片失败'));
        return;
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      resolve();
    }, 'image/png');
  });
}
