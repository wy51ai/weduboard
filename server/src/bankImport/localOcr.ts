// 试卷图片/扫描页本机版面分析、Apple Vision OCR 与非文字配图区域自动检测裁切：
// - 零外部依赖（macOS 内置 Vision + AppKit + CoreImage，经 /usr/bin/osascript 调用）
// - 支持双栏/单栏自动分栏阅读顺序、去除页中竖向分隔线与评卷得分表、保留图中标注（如「30分米」「4」「18」「①」）
// - 纯算法部分（分栏、正文/图注分类、连通域配图检测、锚点注入）完全不依赖 macOS，便于自动化测试与复用。
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { cropImageRegions, sniffImageMime, type NormalizedRect } from './imageUtils.js';
import { isMacDesktop } from '../platform.js';

const execFileAsync = promisify(execFile);

export interface OcrTextLine {
  text: string;
  conf: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface DetectedDiagram {
  refKey: string;
  rect: NormalizedRect;
  col: number;
  labels: string[];
  precedingText: string;
}

export interface CroppedDiagram extends DetectedDiagram {
  buf: Uint8Array;
  width: number;
  height: number;
}

export interface LocalPageAnalysis {
  width: number;
  height: number;
  splitX: number | null;
  lines: OcrTextLine[];
  text: string;
  diagrams: CroppedDiagram[];
  avgConfidence: number;
}

export function isLocalOcrSupported(): boolean {
  return isMacDesktop();
}

/** 解码未压缩 24/32 位 BMP 为单通道灰度像素数组（0=黑, 255=白，行顺序从上到下）。 */
export function decodeBmpToGrayscale(bmpBuf: Uint8Array): { gray: Uint8Array; width: number; height: number } {
  if (bmpBuf.length < 54 || bmpBuf[0] !== 0x42 || bmpBuf[1] !== 0x4d) {
    throw new Error('无效的 BMP 位图数据');
  }
  const dv = new DataView(bmpBuf.buffer, bmpBuf.byteOffset, bmpBuf.byteLength);
  const pixelOffset = dv.getUint32(10, true);
  const bmpW = dv.getInt32(18, true);
  const bmpH = dv.getInt32(22, true);
  const bpp = dv.getUint16(28, true);
  const absH = Math.abs(bmpH);
  const bytesPerPx = Math.max(1, bpp >> 3);
  const rowStride = Math.floor((bmpW * bpp + 31) / 32) * 4;
  const gray = new Uint8Array(bmpW * absH);
  for (let y = 0; y < absH; y++) {
    const srcY = bmpH > 0 ? absH - 1 - y : y;
    const srcRow = pixelOffset + srcY * rowStride;
    const dstRow = y * bmpW;
    for (let x = 0; x < bmpW; x++) {
      const p = srcRow + x * bytesPerPx;
      if (p + 2 >= bmpBuf.length) break;
      const b = bmpBuf[p];
      const g = bmpBuf[p + 1];
      const r = bmpBuf[p + 2];
      gray[dstRow + x] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
    }
  }
  return { gray, width: bmpW, height: absH };
}

/** 检测试卷是否为左右双栏排版，返回中缝 X 坐标（0–1），单栏返回 null。 */
export function detectColumnSplitX(lines: OcrTextLine[]): number | null {
  if (lines.length < 10) return null;
  let bestX: number | null = null;
  let bestCross = Number.POSITIVE_INFINITY;
  let bestBalance = 0;
  for (let pct = 44; pct <= 56; pct++) {
    const cx = pct / 100;
    let left = 0;
    let right = 0;
    let cross = 0;
    for (const l of lines) {
      if (l.x + l.w < cx + 0.006) left++;
      else if (l.x > cx - 0.006) right++;
      else cross++;
    }
    const minSide = Math.min(left, right);
    if (minSide >= 5 && cross <= Math.max(1, Math.floor(lines.length * 0.03))) {
      if (cross < bestCross || (cross === bestCross && minSide > bestBalance)) {
        bestCross = cross;
        bestBalance = minSide;
        bestX = cx;
      }
    }
  }
  return bestX;
}

/** 区分正文行与图中简短标注（如「30分米」「4」「6」「18」「A」「O」「①」「人数（人）」「条形统计图」）。 */
export function isBodyTextLine(l: OcrTextLine, splitX: number | null): boolean {
  const t = l.text.replace(/\s+/g, '');
  if (!t) return false;
  // 图中常见圆圈数字、单数字/单字母坐标标注保留给图形
  if (/^[（(]?\d{1,2}[）)]$|^[①②③④⑤⑥⑦⑧⑨⑩]$/.test(t)) return false;
  if (/^[A-F][.．、)）]/.test(t)) return true;
  if (/^\d{1,2}[.．、)）]/.test(t) && t.length >= 4) return true;
  if (/^[（(]\d+[)）]/.test(t) && t.length >= 4) return true;
  if (/^第\d+页|共\d+页|^[一二三四五六七八九十]+[、.．]/.test(t)) return true;
  if (/评卷人|得分|阅卷人|合分人|第二部分|第一部分|密封线|装订线/.test(t)) return true;
  // 含句末标点、冒号或未配对括号的短段属于正文断行（如「面积是（」「位：分米）」）；
  // 但成对括号的短轴标题（如「人数（人）」「时间(分)」）保留给统计图
  const hasBalancedShortParen = /^[（(]?[\u4e00-\u9fa5A-Za-z0-9/]+[（(][\u4e00-\u9fa5A-Za-z0-9/]+[）)]$/.test(t) && t.length <= 7;
  if (!hasBalancedShortParen && /[。，；？！：:]|[（(]$|[）)]$/.test(t)) return true;
  if (t.length >= 6) return true;
  if (l.w >= (splitX ? 0.08 : 0.14)) return true;
  return false;
}

/**
 * 基于灰度图 + 文字行包围盒，自动检测试卷中的非文字几何/示意图区域：
 * 1. 二值化深色像素，清除贯穿页面的竖向中缝线与超宽水平分割线；
 * 2. 抹除正文文字行与「评卷人/得分」框区域（保留短图注，如「30分米」「①」「4」「18」）；
 * 3. 分栏隔离形态学膨胀 + BFS 连通域聚类 + 同行横向相邻子图合并；
 * 4. 过滤微小噪点与正文行内分式。
 */
export function detectDiagramBoxesFromGrayscale(
  gray: Uint8Array,
  mw: number,
  mh: number,
  lines: OcrTextLine[],
  splitX: number | null,
): NormalizedRect[] {
  if (mw < 16 || mh < 16 || gray.length < mw * mh) return [];

  const ink = new Uint8Array(mw * mh);
  for (let i = 0; i < mw * mh; i++) {
    ink[i] = gray[i] < 210 ? 1 : 0;
  }

  // 清除长竖向分割线（仅限页中缝 0.42–0.58 或页面边缘，避免误删单题统计图/坐标系的纵轴）
  for (let x = 0; x < mw; x++) {
    const xr = x / mw;
    const isDividerZone = (xr >= 0.42 && xr <= 0.58) || xr <= 0.03 || xr >= 0.97;
    if (!isDividerZone) continue;
    let run = 0;
    let maxRun = 0;
    for (let y = 0; y < mh; y++) {
      if (ink[y * mw + x]) {
        run++;
        if (run > maxRun) maxRun = run;
      } else {
        run = 0;
      }
    }
    if (maxRun > mh * 0.55) {
      for (let dx = -2; dx <= 2; dx++) {
        const xx = x + dx;
        if (xx < 0 || xx >= mw) continue;
        for (let y = 0; y < mh; y++) ink[y * mw + xx] = 0;
      }
    }
  }

  // 清除跨栏超宽水平分割线（页眉页脚线、试卷大横线）
  const maxHorizRule = Math.round(mw * (splitX ? 0.42 : 0.72));
  for (let y = 0; y < mh; y++) {
    let run = 0;
    let maxRun = 0;
    const row = y * mw;
    for (let x = 0; x < mw; x++) {
      if (ink[row + x]) {
        run++;
        if (run > maxRun) maxRun = run;
      } else {
        run = 0;
      }
    }
    if (maxRun > maxHorizRule) {
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= mh) continue;
        const r = yy * mw;
        for (let x = 0; x < mw; x++) ink[r + x] = 0;
      }
    }
  }

  const bodyLines = lines.filter((l) => isBodyTextLine(l, splitX));
  const graphicInk = new Uint8Array(ink);

  // 抹除正文文字行
  for (const l of bodyLines) {
    const x0 = Math.max(0, Math.floor((l.x - 0.004) * mw));
    const y0 = Math.max(0, Math.floor((l.y - 0.004) * mh));
    const x1 = Math.min(mw - 1, Math.ceil((l.x + l.w + 0.004) * mw));
    const y1 = Math.min(mh - 1, Math.ceil((l.y + l.h + 0.004) * mh));
    for (let y = y0; y <= y1; y++) {
      const row = y * mw;
      for (let x = x0; x <= x1; x++) graphicInk[row + x] = 0;
    }
  }

  // 抹除「评卷人 / 得分」等固定卷头得分表方框
  for (const l of lines) {
    if (/评卷人|得分|阅卷人|合分人|复查人/.test(l.text)) {
      const x0 = Math.max(0, Math.floor((l.x - 0.02) * mw));
      const y0 = Math.max(0, Math.floor((l.y - 0.02) * mh));
      const x1 = Math.min(mw - 1, Math.ceil((l.x + l.w + 0.025) * mw));
      const y1 = Math.min(mh - 1, Math.ceil((l.y + l.h * 3.4) * mh));
      for (let y = y0; y <= y1; y++) {
        const row = y * mw;
        for (let x = x0; x <= x1; x++) graphicInk[row + x] = 0;
      }
    }
  }

  // 分离式形态学膨胀（不跨中缝）
  const splitPx = splitX ? Math.round(splitX * mw) : -1;
  const rx = Math.max(4, Math.round(mw * 0.014));
  const ry = Math.max(3, Math.round(mh * 0.012));

  const dilH = new Uint8Array(mw * mh);
  for (let y = 0; y < mh; y++) {
    const row = y * mw;
    for (let x = 0; x < mw; x++) {
      if (!graphicInk[row + x]) continue;
      const x0 = Math.max(0, x - rx);
      const x1 = Math.min(mw - 1, x + rx);
      for (let xx = x0; xx <= x1; xx++) {
        if (splitPx > 0 && ((x < splitPx && xx >= splitPx) || (x >= splitPx && xx < splitPx))) continue;
        dilH[row + xx] = 1;
      }
    }
  }
  const dil = new Uint8Array(mw * mh);
  for (let y = 0; y < mh; y++) {
    for (let x = 0; x < mw; x++) {
      if (!dilH[y * mw + x]) continue;
      const y0 = Math.max(0, y - ry);
      const y1 = Math.min(mh - 1, y + ry);
      for (let yy = y0; yy <= y1; yy++) dil[yy * mw + x] = 1;
    }
  }

  // BFS 提取连通域
  const visited = new Uint8Array(mw * mh);
  const comps: (NormalizedRect & { ink: number })[] = [];
  const qx = new Int32Array(mw * mh);
  const qy = new Int32Array(mw * mh);

  for (let y = 0; y < mh; y++) {
    for (let x = 0; x < mw; x++) {
      const idx = y * mw + x;
      if (!dil[idx] || visited[idx]) continue;
      let head = 0;
      let tail = 0;
      qx[tail] = x;
      qy[tail] = y;
      tail++;
      visited[idx] = 1;
      let minX = mw;
      let minY = mh;
      let maxX = 0;
      let maxY = 0;
      let rawInk = 0;

      while (head < tail) {
        const cx = qx[head];
        const cy = qy[head];
        head++;
        const ci = cy * mw + cx;
        if (graphicInk[ci]) {
          rawInk++;
          if (cx < minX) minX = cx;
          if (cx > maxX) maxX = cx;
          if (cy < minY) minY = cy;
          if (cy > maxY) maxY = cy;
        }
        if (cx > 0 && dil[ci - 1] && !visited[ci - 1]) {
          visited[ci - 1] = 1;
          qx[tail] = cx - 1;
          qy[tail] = cy;
          tail++;
        }
        if (cx + 1 < mw && dil[ci + 1] && !visited[ci + 1]) {
          visited[ci + 1] = 1;
          qx[tail] = cx + 1;
          qy[tail] = cy;
          tail++;
        }
        if (cy > 0 && dil[ci - mw] && !visited[ci - mw]) {
          visited[ci - mw] = 1;
          qx[tail] = cx;
          qy[tail] = cy - 1;
          tail++;
        }
        if (cy + 1 < mh && dil[ci + mw] && !visited[ci + mw]) {
          visited[ci + mw] = 1;
          qx[tail] = cx;
          qy[tail] = cy + 1;
          tail++;
        }
      }

      if (rawInk >= 25 && maxX > minX && maxY > minY) {
        comps.push({
          x: minX / mw,
          y: minY / mh,
          w: (maxX - minX + 1) / mw,
          h: (maxY - minY + 1) / mh,
          ink: rawInk,
        });
      }
    }
  }

  // 同栏横向相邻子图合并（如第 19 题并排的两个菜园图、单栏里并排的条形统计图 + 扇形统计图）
  const maxHorizGap = splitX ? 0.085 : 0.16;
  comps.sort((a, b) => a.y - b.y || a.x - b.x);
  const merged: (NormalizedRect & { ink: number })[] = [];
  for (const c of comps) {
    const col = splitX && c.x + c.w / 2 >= splitX ? 1 : 0;
    let joined = false;
    for (const m of merged) {
      const mCol = splitX && m.x + m.w / 2 >= splitX ? 1 : 0;
      if (col !== mCol) continue;
      const vOverlap = Math.min(m.y + m.h, c.y + c.h) - Math.max(m.y, c.y);
      const minH = Math.min(m.h, c.h);
      const hGap = Math.max(0, Math.max(c.x - (m.x + m.w), m.x - (c.x + c.w)));
      if (vOverlap > minH * 0.35 && hGap < maxHorizGap) {
        const nx0 = Math.min(m.x, c.x);
        const ny0 = Math.min(m.y, c.y);
        const nx1 = Math.max(m.x + m.w, c.x + c.w);
        const ny1 = Math.max(m.y + m.h, c.y + c.h);
        m.x = nx0;
        m.y = ny0;
        m.w = nx1 - nx0;
        m.h = ny1 - ny0;
        m.ink += c.ink;
        joined = true;
        break;
      }
    }
    if (!joined) merged.push({ ...c });
  }

  // 过滤噪点、过扁横线与正文行内分式
  const filtered = merged.filter((f) => {
    if (f.w < 0.032 || f.h < 0.035) return false;
    if (f.w > 0.92 && f.h > 0.85) return false; // 整页边框
    const colF = splitX && f.x + f.w / 2 >= splitX ? 1 : 0;
    const overlapsBodyRow = bodyLines.some((l) => {
      const colL = splitX && l.x + l.w / 2 >= splitX ? 1 : 0;
      if (colL !== colF) return false;
      const vOv = Math.min(l.y + l.h, f.y + f.h) - Math.max(l.y, f.y);
      return vOv > Math.min(l.h, f.h) * 0.5;
    });
    if (overlapsBodyRow && f.h < 0.055) return false;
    return true;
  });

  // 按阅读顺序（左栏上到下 → 右栏上到下）排序
  filtered.sort((a, b) => {
    const colA = splitX && a.x + a.w / 2 >= splitX ? 1 : 0;
    const colB = splitX && b.x + b.w / 2 >= splitX ? 1 : 0;
    if (colA !== colB) return colA - colB;
    return a.y - b.y || a.x - b.x;
  });

  return filtered.slice(0, 16).map(({ x, y, w, h }) => ({ x, y, w, h }));
}

function rectContainsPoint(r: NormalizedRect, px: number, py: number, pad = 0.012): boolean {
  return px >= r.x - pad && px <= r.x + r.w + pad && py >= r.y - pad && py <= r.y + r.h + pad;
}

/** 将 OCR 文本行与检测到的配图区域按分栏阅读顺序组装为带 [图:fig_N] 锚点的纯文本。 */
export function buildLayoutAndAnnotatedText(
  lines: OcrTextLine[],
  diagramRects: NormalizedRect[],
  splitX: number | null,
): { text: string; diagrams: DetectedDiagram[] } {
  const colOf = (x: number, w: number) => (splitX && x + w / 2 >= splitX ? 1 : 0);

  // 收集落入每个配图内部的短标注，同时找出配图正上方最近的正文行（便于回溯定位）
  const bodyLines = lines.filter((l) => isBodyTextLine(l, splitX));
  const diagrams: DetectedDiagram[] = diagramRects.map((rect, idx) => {
    const col = colOf(rect.x, rect.w);
    const labels: string[] = [];
    for (const l of lines) {
      if (isBodyTextLine(l, splitX)) continue;
      if (rectContainsPoint(rect, l.x + l.w / 2, l.y + l.h / 2)) {
        const clean = l.text.trim();
        if (clean) labels.push(clean);
      }
    }
    const above = bodyLines
      .filter((l) => colOf(l.x, l.w) === col && l.y + l.h <= rect.y + 0.02)
      .sort((a, b) => b.y - a.y);
    const precedingText = above
      .slice(0, 3)
      .reverse()
      .map((l) => l.text.trim())
      .join(' ');
    return {
      refKey: `fig_${idx + 1}`,
      rect,
      col,
      labels: [...new Set(labels)].slice(0, 8),
      precedingText,
    };
  });

  // 过滤掉已归属某配图内部的短标注，避免污染正文
  const outsideLines = lines.filter((l) => {
    if (isBodyTextLine(l, splitX)) return true;
    return !diagrams.some((d) => rectContainsPoint(d.rect, l.x + l.w / 2, l.y + l.h / 2));
  });

  const colCount = splitX ? 2 : 1;
  const colBlocks: string[] = [];

  for (let col = 0; col < colCount; col++) {
    const colLines = outsideLines
      .filter((l) => colOf(l.x, l.w) === col)
      .sort((a, b) => a.y - b.y || a.x - b.x);

    // 将同一视觉基线上的短片段聚类为同一行，再按从左到右 x 排序拼接（如 A. 16cm²   B. 32cm²   C. 64cm²   D. 8cm²）
    const rowGroups: { y: number; items: OcrTextLine[] }[] = [];
    for (const l of colLines) {
      const last = rowGroups[rowGroups.length - 1];
      if (last && Math.abs(l.y - last.y) < 0.012) {
        last.items.push(l);
        last.y = last.items.reduce((s, it) => s + it.y, 0) / last.items.length;
      } else {
        rowGroups.push({ y: l.y, items: [l] });
      }
    }
    const rows = rowGroups.map((g) => ({
      y: g.y,
      text: g.items
        .sort((a, b) => a.x - b.x)
        .map((it) => it.text.trim())
        .filter(Boolean)
        .join('   '),
    }));

    const colDiagrams = diagrams
      .filter((d) => d.col === col)
      .map((d) => {
        const hint = d.labels.length ? ` 图中标注:${d.labels.join('/')}` : '';
        return { y: d.rect.y, text: `[图:${d.refKey}${hint}]` };
      });

    const combined = [...rows, ...colDiagrams].sort((a, b) => a.y - b.y);
    const colText = combined.map((r) => r.text).filter(Boolean).join('\n');
    if (colText) colBlocks.push(colText);
  }

  return { text: colBlocks.join('\n\n'), diagrams };
}

/**
 * 将视觉检测到的配图锚点 [图:fig_N] 精准插入文字型 PDF 提取出的清晰文本中：
 * 优先按配图上方最近的题号（如「18.」「第18题」）或关键词匹配行尾插入，匹配不到则按出现顺序追加在对应「如图/下图」行后。
 */
export function injectFigureAnchorsIntoPdfText(pdfText: string, diagrams: DetectedDiagram[]): string {
  if (!diagrams.length || !pdfText.trim()) return pdfText;
  const textLines = pdfText.split('\n');
  const inserted = new Map<number, string[]>();
  const usedFigKeys = new Set<string>();

  const addAfterLine = (lineIdx: number, fig: DetectedDiagram) => {
    const hint = fig.labels.length ? ` 图中标注:${fig.labels.join('/')}` : '';
    const anchor = `[图:${fig.refKey}${hint}]`;
    const list = inserted.get(lineIdx) ?? [];
    list.push(anchor);
    inserted.set(lineIdx, list);
    usedFigKeys.add(fig.refKey);
  };

  // 1. 尝试按配图上方最近题号（如 18. / 24.）精准匹配
  for (const fig of diagrams) {
    const numMatch = fig.precedingText.match(/(?:^|\s)(\d{1,3})\s*[.．、)）]/);
    if (numMatch) {
      const qNum = numMatch[1];
      const qRe = new RegExp(`^\\s*${qNum}\\s*[.．、)）]`);
      const idx = textLines.findIndex((l) => qRe.test(l));
      if (idx >= 0) {
        addAfterLine(idx, fig);
        continue;
      }
    }
    // 2. 按配图上方连续 4 个汉字子串模糊定位
    const zhTokens = fig.precedingText.replace(/[^\u4e00-\u9fa5]/g, '');
    if (zhTokens.length >= 4) {
      const probe = zhTokens.slice(-6, -1) || zhTokens.slice(0, 4);
      if (probe.length >= 3) {
        const idx = textLines.findIndex((l) => l.includes(probe));
        if (idx >= 0) {
          addAfterLine(idx, fig);
          continue;
        }
      }
    }
  }

  // 3. 尚未定位的配图按顺序绑定到包含「如图/下图/图示」且未挂图的行后
  const figWordRe = /如图|图中|下图|上图|见图|图示|如右图|如左图|展开图/;
  let searchFrom = 0;
  for (const fig of diagrams) {
    if (usedFigKeys.has(fig.refKey)) continue;
    let placed = false;
    for (let i = searchFrom; i < textLines.length; i++) {
      if (figWordRe.test(textLines[i]) && !inserted.has(i)) {
        addAfterLine(i, fig);
        searchFrom = i + 1;
        placed = true;
        break;
      }
    }
    if (!placed) {
      addAfterLine(Math.max(0, textLines.length - 1), fig);
    }
  }

  const out: string[] = [];
  for (let i = 0; i < textLines.length; i++) {
    out.push(textLines[i]);
    const anchors = inserted.get(i);
    if (anchors) out.push(...anchors);
  }
  return out.join('\n');
}

const JXA_OCR_AND_BMP_SCRIPT = `
ObjC.import("Vision");
ObjC.import("AppKit");
ObjC.import("CoreImage");
ObjC.import("Foundation");
function run(argv) {
  var path = argv[0];
  var bmpOut = argv[1];
  var url = $.NSURL.fileURLWithPath(path);
  // 统一使用 CIImage + kCIImageApplyOrientationProperty，保证 OCR、灰度缩略图、高清裁切处于完全一致的像素坐标系
  var ciOpts = $.NSDictionary.dictionaryWithObjectForKey($(true), $.kCIImageApplyOrientationProperty);
  var ci = $.CIImage.imageWithContentsOfURLOptions(url, ciOpts);
  if (!ci || ci.isNil()) return JSON.stringify({ error: "无法读取图片文件" });
  var ext = ci.extent;
  var origW = Math.round(ext.size.width);
  var origH = Math.round(ext.size.height);
  if (origW <= 0 || origH <= 0) return JSON.stringify({ error: "图片尺寸无效" });

  var req = $.VNRecognizeTextRequest.alloc.init;
  req.recognitionLevel = $.VNRequestTextRecognitionLevelAccurate;
  req.usesLanguageCorrection = true;
  req.recognitionLanguages = $(["zh-Hans", "zh-Hant", "en-US"]);
  var handler = $.VNImageRequestHandler.alloc.initWithCIImageOptions(ci, $.NSDictionary.dictionary);
  var err = Ref();
  var ok = handler.performRequestsError($([req]), err);
  if (!ok) return JSON.stringify({ error: "macOS Vision OCR 执行失败" });
  var results = req.results;
  var lines = [];
  for (var i = 0; i < results.count; i++) {
    var obs = results.objectAtIndex(i);
    var top = obs.topCandidates(1);
    if (!top || top.count === 0) continue;
    var cand = top.objectAtIndex(0);
    var b = obs.boundingBox;
    lines.push({
      text: ObjC.unwrap(cand.string),
      conf: Number(cand.confidence.toFixed(2)),
      x: b.origin.x,
      y: 1 - b.origin.y - b.size.height,
      w: b.size.width,
      h: b.size.height
    });
  }

  var scale = Math.min(1, 512 / Math.max(origW, origH));
  var mw = Math.max(1, Math.round(origW * scale));
  var mh = Math.max(1, Math.round(origH * scale));
  var shifted = (ext.origin.x !== 0 || ext.origin.y !== 0)
    ? ci.imageByApplyingTransform($.CGAffineTransformMakeTranslation(-ext.origin.x, -ext.origin.y))
    : ci;
  var ciRep = $.NSCIImageRep.imageRepWithCIImage(shifted);
  var bmpRep = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(
    null, mw, mh, 8, 4, true, false, $.NSCalibratedRGBColorSpace, 0, 0
  );
  bmpRep.size = $.NSMakeSize(mw, mh);
  $.NSGraphicsContext.saveGraphicsState;
  var ctx = $.NSGraphicsContext.graphicsContextWithBitmapImageRep(bmpRep);
  $.NSGraphicsContext.setCurrentContext(ctx);
  $.NSColor.whiteColor.setFill;
  $.NSRectFill($.NSMakeRect(0, 0, mw, mh));
  ciRep.drawInRect($.NSMakeRect(0, 0, mw, mh));
  $.NSGraphicsContext.restoreGraphicsState;
  var bmpData = bmpRep.representationUsingTypeProperties($.NSBitmapImageFileTypeBMP, $.NSDictionary.dictionary);
  bmpData.writeToFileAtomically(bmpOut, true);

  return JSON.stringify({ origW: origW, origH: origH, lines: lines });
}
`;

/**
 * 在 macOS 上对整张试卷图片执行：
 * Apple Vision 中英文 OCR + 分栏排序 + 非文字配图连通域检测 + 原图高清裁切。
 */
export async function analyzePageImageLocally(imageBuf: Uint8Array, fallbackName = ''): Promise<LocalPageAnalysis> {
  if (!isMacDesktop()) {
    throw new Error('当前系统不支持本机免费 OCR，请在「模型设置 → 板书/截屏识别（Vision）」配置多模态识图模型。');
  }
  const mime = sniffImageMime(imageBuf, fallbackName);
  if (!mime) throw new Error('不支持的图片格式（仅支持 PNG / JPG / WebP）。');

  const dir = mkdtempSync(join(tmpdir(), 'wb-ocr-'));
  try {
    const ext = mime === 'image/png' ? '.png' : mime === 'image/webp' ? '.webp' : '.jpg';
    const srcPath = join(dir, `page${ext}`);
    const bmpPath = join(dir, 'down.bmp');
    writeFileSync(srcPath, imageBuf);

    const { stdout } = await execFileAsync(
      '/usr/bin/osascript',
      ['-l', 'JavaScript', '-e', JXA_OCR_AND_BMP_SCRIPT, srcPath, bmpPath],
      { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 },
    );
    const parsed = JSON.parse(stdout.trim()) as {
      error?: string;
      origW?: number;
      origH?: number;
      lines?: OcrTextLine[];
    };
    if (parsed.error) throw new Error(parsed.error);

    const lines = parsed.lines ?? [];
    const splitX = detectColumnSplitX(lines);
    let diagramRects: NormalizedRect[] = [];
    if (existsSync(bmpPath)) {
      const { gray, width: mw, height: mh } = decodeBmpToGrayscale(new Uint8Array(readFileSync(bmpPath)));
      diagramRects = detectDiagramBoxesFromGrayscale(gray, mw, mh, lines, splitX);
    }

    const { text, diagrams } = buildLayoutAndAnnotatedText(lines, diagramRects, splitX);
    const croppedRaw = diagrams.length
      ? await cropImageRegions(
          imageBuf,
          diagrams.map((d) => d.rect),
          fallbackName,
        )
      : [];

    const croppedDiagrams: CroppedDiagram[] = [];
    for (let i = 0; i < diagrams.length; i++) {
      const c = croppedRaw[i];
      if (!c || c.inkRatio < 0.003) continue;
      croppedDiagrams.push({
        ...diagrams[i],
        buf: c.buf,
        width: c.width,
        height: c.height,
      });
    }

    const avgConfidence = lines.length ? lines.reduce((s, l) => s + l.conf, 0) / lines.length : 0;
    return {
      width: parsed.origW ?? 0,
      height: parsed.origH ?? 0,
      splitX,
      lines,
      text,
      diagrams: croppedDiagrams,
      avgConfidence,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
