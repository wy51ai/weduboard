// 题库文件夹导入：图片尺寸探测、旧格式转换（BMP/TIFF/WMF/EMF）、区域裁切、安全缩图白底化（供视觉模型）与题图资产落盘。
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { promisify } from 'node:util';
import { isMacDesktop } from '../platform.js';
import type { Repo } from '../storage/repo.js';

const execFileAsync = promisify(execFile);

export interface NormalizedRect {
  /** 左上角 X（归一化 0–1） */
  x: number;
  /** 左上角 Y（归一化 0–1） */
  y: number;
  /** 宽度（归一化 0–1） */
  w: number;
  /** 高度（归一化 0–1） */
  h: number;
}

export interface ImportedFigureRef {
  refKey: string;
  assetId: string;
  sha: string;
  width: number;
  height: number;
  mime: string;
}

export function sniffImageMime(buf: Uint8Array, fallbackName = ''): string | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return 'image/webp';
  }
  if (buf.length >= 6 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'image/gif';
  const ext = extname(fallbackName).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  return null;
}

/** 从 PNG / JPEG / WebP / GIF 文件头无依赖读取像素宽高。 */
export function readImageSize(buf: Uint8Array): { width: number; height: number } {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  // PNG: IHDR width/height at offsets 16..24
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { width: view.getUint32(16, false), height: view.getUint32(20, false) };
  }
  // GIF: logical screen width/height at offsets 6..10 (LE)
  if (buf.length >= 10 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
    return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
  }
  // WebP: VP8X / VP8 / VP8L
  if (buf.length >= 30 && buf[0] === 0x52 && buf[1] === 0x49 && buf[8] === 0x57 && buf[9] === 0x45) {
    const chunk = String.fromCharCode(buf[12], buf[13], buf[14], buf[15]);
    if (chunk === 'VP8X' && buf.length >= 30) {
      const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      return { width: w, height: h };
    }
    if (chunk === 'VP8 ' && buf.length >= 30) {
      return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
    }
    if (chunk === 'VP8L' && buf.length >= 25) {
      const b0 = buf[21];
      const b1 = buf[22];
      const b2 = buf[23];
      const b3 = buf[24];
      const w = 1 + (((b1 & 0x3f) << 8) | b0);
      const h = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
      return { width: w, height: h };
    }
  }
  // JPEG: scan SOF0/SOF1/SOF2 markers
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) {
        i++;
        continue;
      }
      while (i < buf.length && buf[i] === 0xff) i++;
      if (i >= buf.length) break;
      const marker = buf[i++];
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker >= 0xd0 && marker <= 0xd8) continue;
      if (i + 2 > buf.length) break;
      const segLen = view.getUint16(i, false);
      if (segLen < 2 || i + segLen > buf.length) break;
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        if (i + 7 <= buf.length) {
          return { height: view.getUint16(i + 3, false), width: view.getUint16(i + 5, false) };
        }
      }
      i += segLen;
    }
  }
  return { width: 0, height: 0 };
}

/** 将 [x1, y1, x2, y2]（支持 0–1000 或 0–1 归一化）规范化为 NormalizedRect；无效区域返回 null。 */
export function normalizeFigureBox(raw: unknown): NormalizedRect | null {
  if (!Array.isArray(raw) || raw.length !== 4) return null;
  const nums = raw.map((v) => Number(v));
  if (nums.some((n) => !Number.isFinite(n))) return null;
  let [x1, y1, x2, y2] = nums;
  const maxVal = Math.max(x1, y1, x2, y2);
  if (maxVal > 1.5) {
    // 0–1000 整数坐标（Qwen-VL / Gemini / GPT-4o 常用）
    const scale = maxVal > 1000 ? maxVal : 1000;
    x1 /= scale;
    y1 /= scale;
    x2 /= scale;
    y2 /= scale;
  }
  x1 = Math.max(0, Math.min(1, x1));
  y1 = Math.max(0, Math.min(1, y1));
  x2 = Math.max(0, Math.min(1, x2));
  y2 = Math.max(0, Math.min(1, y2));
  const w = x2 - x1;
  const h = y2 - y1;
  if (w < 0.02 || h < 0.02 || w > 0.96 || h > 0.96) return null;
  return { x: x1, y: y1, w, h };
}

/** 将 data:image/...;base64,... 还原为原始字节缓冲区。 */
export function dataUrlToBuffer(dataUrl: string): Uint8Array | null {
  const idx = dataUrl.indexOf(',');
  if (idx < 0 || !dataUrl.startsWith('data:image/')) return null;
  try {
    return new Uint8Array(Buffer.from(dataUrl.slice(idx + 1), 'base64'));
  } catch {
    return null;
  }
}

function isLegacyConvertibleRaster(buf: Uint8Array, fallbackName = ''): string | null {
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) return '.bmp';
  if (
    buf.length >= 4 &&
    ((buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a && buf[3] === 0x00) ||
      (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a))
  ) {
    return '.tiff';
  }
  if (buf.length >= 12 && buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70) {
    const brand = String.fromCharCode(buf[8], buf[9], buf[10], buf[11]).toLowerCase();
    if (brand === 'heic' || brand === 'heix' || brand === 'mif1') return '.heic';
  }
  const ext = extname(fallbackName).toLowerCase();
  if (ext === '.bmp' || ext === '.tif' || ext === '.tiff' || ext === '.heic') return ext;
  return null;
}

function isWmfOrEmf(buf: Uint8Array, fallbackName = ''): '.wmf' | '.emf' | null {
  // Aldus placeable WMF: D7 CD C6 9A; Standard WMF: 01 00 09 00
  if (
    buf.length >= 4 &&
    ((buf[0] === 0xd7 && buf[1] === 0xcd && buf[2] === 0xc6 && buf[3] === 0x9a) ||
      (buf[0] === 0x01 && buf[1] === 0x00 && buf[2] === 0x09 && buf[3] === 0x00))
  ) {
    return '.wmf';
  }
  // EMF: record type 1 + " EMF" at offset 40
  if (
    buf.length >= 44 &&
    buf[0] === 0x01 &&
    buf[1] === 0x00 &&
    buf[2] === 0x00 &&
    buf[3] === 0x00 &&
    buf[40] === 0x20 &&
    buf[41] === 0x45 &&
    buf[42] === 0x4d &&
    buf[43] === 0x46
  ) {
    return '.emf';
  }
  const ext = extname(fallbackName).toLowerCase();
  if (ext === '.wmf') return '.wmf';
  if (ext === '.emf') return '.emf';
  return null;
}

/**
 * 从 WMF / EMF 二进制中无依赖提取内嵌位图（PNG / JPEG / Windows DIB）。
 * 国内 Word 试卷里的粘贴图、MathType 公式图经常以位图形式包裹在 WMF/EMF 中。
 */
export function extractEmbeddedRasterFromMetafile(buf: Uint8Array): { buf: Uint8Array; kind: 'png' | 'jpeg' | 'bmp' } | null {
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);

  // 1. 搜索内嵌 PNG（89 50 4E 47 0D 0A 1A 0A ... IEND）
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const pngStart = b.indexOf(pngSig);
  if (pngStart >= 0) {
    const iend = b.indexOf(Buffer.from('IEND'), pngStart + 8);
    if (iend > pngStart && iend + 8 <= b.length) {
      const slice = new Uint8Array(b.subarray(pngStart, iend + 8));
      const sz = readImageSize(slice);
      if (sz.width > 0 && sz.height > 0) return { buf: slice, kind: 'png' };
    }
  }

  // 2. 搜索内嵌 JPEG（FF D8 FF ... FF D9）
  const jpgSig = Buffer.from([0xff, 0xd8, 0xff]);
  const jpgStart = b.indexOf(jpgSig);
  if (jpgStart >= 0) {
    const eoi = b.lastIndexOf(Buffer.from([0xff, 0xd9]));
    if (eoi > jpgStart + 16) {
      const slice = new Uint8Array(b.subarray(jpgStart, eoi + 2));
      const sz = readImageSize(slice);
      if (sz.width > 0 && sz.height > 0) return { buf: slice, kind: 'jpeg' };
    }
  }

  // 3. 搜索内嵌 DIB（BITMAPINFOHEADER: biSize = 40, planes = 1, bpp ∈ {1,4,8,24,32}, compression = 0）
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  for (let i = 0; i + 44 <= buf.length; i += 2) {
    if (buf[i] !== 40 || buf[i + 1] !== 0 || buf[i + 2] !== 0 || buf[i + 3] !== 0) continue;
    const width = dv.getInt32(i + 4, true);
    const height = dv.getInt32(i + 8, true);
    const planes = dv.getUint16(i + 12, true);
    const bpp = dv.getUint16(i + 14, true);
    const comp = dv.getUint32(i + 16, true);
    const clrUsed = dv.getUint32(i + 32, true);
    const absH = Math.abs(height);
    if (planes !== 1 || comp !== 0) continue;
    if (![1, 4, 8, 24, 32].includes(bpp)) continue;
    if (width < 8 || width > 6000 || absH < 8 || absH > 6000) continue;
    const paletteEntries = bpp <= 8 ? (clrUsed > 0 && clrUsed <= 256 ? clrUsed : 1 << bpp) : 0;
    const paletteBytes = paletteEntries * 4;
    const rowStride = Math.floor((width * bpp + 31) / 32) * 4;
    const pixelBytes = rowStride * absH;
    const dibTotal = 40 + paletteBytes + pixelBytes;
    if (i + dibTotal > buf.length) continue;

    // 补上 14 字节 BMP 文件头即可交给 sips 转为标准 PNG
    const bmp = new Uint8Array(14 + dibTotal);
    const bdv = new DataView(bmp.buffer);
    bmp[0] = 0x42; // B
    bmp[1] = 0x4d; // M
    bdv.setUint32(2, bmp.length, true);
    bdv.setUint32(10, 14 + 40 + paletteBytes, true);
    bmp.set(buf.subarray(i, i + dibTotal), 14);
    // Windows GDI 32 位 BI_RGB DIB 的第 4 字节（保留位）常全为 0x00，macOS sips 会将其当成全透明导致白底变纯白
    if (bpp === 32) {
      const pxStart = 14 + 40 + paletteBytes;
      let anyNonZeroAlpha = false;
      for (let p = pxStart + 3; p < bmp.length; p += 4) {
        if (bmp[p] !== 0) {
          anyNonZeroAlpha = true;
          break;
        }
      }
      if (!anyNonZeroAlpha) {
        for (let p = pxStart + 3; p < bmp.length; p += 4) bmp[p] = 0xff;
      }
    }
    return { buf: bmp, kind: 'bmp' };
  }

  return null;
}

function convertViaSipsToPngSync(buf: Uint8Array, ext: string): Uint8Array | null {
  if (!isMacDesktop()) return null;
  const dir = mkdtempSync(join(tmpdir(), 'wb-sips-'));
  try {
    const src = join(dir, `in${ext}`);
    const dst = join(dir, 'out.png');
    writeFileSync(src, buf);
    execFileSync('/usr/bin/sips', ['-s', 'format', 'png', src, '--out', dst], {
      timeout: 15_000,
      stdio: 'ignore',
    });
    if (!existsSync(dst)) return null;
    const out = new Uint8Array(readFileSync(dst));
    return out.byteLength > 24 && sniffImageMime(out) === 'image/png' ? out : null;
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function findSofficeBinary(): string | null {
  const candidates =
    isMacDesktop()
      ? ['/Applications/LibreOffice.app/Contents/MacOS/soffice', '/opt/homebrew/bin/soffice', '/usr/local/bin/soffice']
      : ['soffice', 'libreoffice'];
  for (const c of candidates) {
    if (c.startsWith('/') && existsSync(c)) return c;
  }
  return null;
}

function convertMetafileViaSofficeSync(buf: Uint8Array, ext: '.wmf' | '.emf'): Uint8Array | null {
  const soffice = findSofficeBinary();
  if (!soffice) return null;
  const dir = mkdtempSync(join(tmpdir(), 'wb-meta-'));
  try {
    const src = join(dir, `in${ext}`);
    writeFileSync(src, buf);
    execFileSync(soffice, ['--headless', '--convert-to', 'png', '--outdir', dir, src], {
      timeout: 20_000,
      stdio: 'ignore',
    });
    const dst = join(dir, 'in.png');
    if (!existsSync(dst)) return null;
    const out = new Uint8Array(readFileSync(dst));
    return out.byteLength > 24 && sniffImageMime(out) === 'image/png' ? out : null;
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * 将导入文档里的各类图片统一规范为浏览器可渲染的 PNG/JPEG/WebP/GIF：
 * - 标准 PNG/JPEG/WebP/GIF 原样返回；
 * - BMP / TIFF / HEIC 在 macOS 下通过内置 sips 转 PNG；
 * - Word 试卷常见的 WMF / EMF 先无依赖提取内嵌 PNG/JPEG/DIB，提取不到时若有 LibreOffice 则转 PNG。
 */
export function convertToWebImageSync(buf: Uint8Array, fallbackName = ''): { buf: Uint8Array; mime: string } | null {
  const direct = sniffImageMime(buf, fallbackName);
  if (direct) return { buf, mime: direct };

  const metaExt = isWmfOrEmf(buf, fallbackName);
  if (metaExt) {
    const embedded = extractEmbeddedRasterFromMetafile(buf);
    if (embedded) {
      if (embedded.kind === 'png') return { buf: embedded.buf, mime: 'image/png' };
      if (embedded.kind === 'jpeg') return { buf: embedded.buf, mime: 'image/jpeg' };
      if (embedded.kind === 'bmp') {
        const png = convertViaSipsToPngSync(embedded.buf, '.bmp');
        if (png) return { buf: png, mime: 'image/png' };
      }
    }
    const viaLo = convertMetafileViaSofficeSync(buf, metaExt);
    if (viaLo) return { buf: viaLo, mime: 'image/png' };
    return null;
  }

  const legacyExt = isLegacyConvertibleRaster(buf, fallbackName);
  if (legacyExt) {
    const png = convertViaSipsToPngSync(buf, legacyExt);
    if (png) return { buf: png, mime: 'image/png' };
  }
  return null;
}

/** 将导入文档里的内嵌图/本地配图内容寻址落盘至 SQLite assets 表，返回题图引用信息。 */
export function saveImportedFigureAsset(repo: Repo, buf: Uint8Array, fallbackName = '', refKey = ''): ImportedFigureRef | null {
  if (!buf.length || buf.length > 15_000_000) return null;
  const converted = convertToWebImageSync(buf, fallbackName);
  if (!converted) return null;
  const finalBuf = converted.buf;
  const mime = converted.mime;
  const sha = createHash('sha256').update(finalBuf).digest('hex').slice(0, 16);
  const assetId = `a_imp_${sha}`;
  const size = readImageSize(finalBuf);
  repo.putAsset({
    id: assetId,
    mime,
    width: size.width,
    height: size.height,
    data: finalBuf,
  });
  return {
    refKey: refKey || assetId,
    assetId,
    sha,
    width: size.width || 400,
    height: size.height || 300,
    mime,
  };
}

const JXA_CROP_REGIONS_SCRIPT = `
ObjC.import("AppKit");
ObjC.import("CoreImage");
ObjC.import("Foundation");
function run(argv) {
  var imgPath = argv[0];
  var boxes = JSON.parse(argv[1]);
  var outDir = argv[2];
  var url = $.NSURL.fileURLWithPath(imgPath);
  // 使用 CIImage + kCIImageApplyOrientationProperty：全程纯像素坐标且自动应用 EXIF 方向，
  // 彻底避免 96/144/150/300 DPI 图片在 NSImage 点坐标系下裁切偏移变纯白的问题。
  var ciOpts = $.NSDictionary.dictionaryWithObjectForKey($(true), $.kCIImageApplyOrientationProperty);
  var ci = $.CIImage.imageWithContentsOfURLOptions(url, ciOpts);
  if (!ci || ci.isNil()) return JSON.stringify({ error: "无法解码图片" });
  var ext = ci.extent;
  var ox = ext.origin.x;
  var oy = ext.origin.y;
  var W = ext.size.width;
  var H = ext.size.height;
  if (W <= 0 || H <= 0) return JSON.stringify({ error: "图片尺寸无效" });

  var padX = Math.max(4, Math.round(W * 0.008));
  var padY = Math.max(4, Math.round(H * 0.008));
  var out = [];
  for (var i = 0; i < boxes.length; i++) {
    var b = boxes[i];
    if (!b || b.w <= 0 || b.h <= 0) {
      out.push(null);
      continue;
    }
    var x0 = Math.max(0, Math.floor(b.x * W) - padX);
    var y0 = Math.max(0, Math.floor(b.y * H) - padY);
    var x1 = Math.min(W, Math.ceil((b.x + b.w) * W) + padX);
    var y1 = Math.min(H, Math.ceil((b.y + b.h) * H) + padY);
    var cw = Math.max(1, Math.round(x1 - x0));
    var ch = Math.max(1, Math.round(y1 - y0));

    // CIImage 使用左下角像素原点
    var cropRect = $.CGRectMake(ox + x0, oy + (H - y1), cw, ch);
    var cropped = ci.imageByCroppingToRect(cropRect);
    var shifted = cropped.imageByApplyingTransform($.CGAffineTransformMakeTranslation(-cropRect.origin.x, -cropRect.origin.y));
    var ciRep = $.NSCIImageRep.imageRepWithCIImage(shifted);

    var dst = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(
      null, cw, ch, 8, 4, true, false, $.NSCalibratedRGBColorSpace, 0, 0
    );
    dst.size = $.NSMakeSize(cw, ch);
    $.NSGraphicsContext.saveGraphicsState;
    var ctx = $.NSGraphicsContext.graphicsContextWithBitmapImageRep(dst);
    $.NSGraphicsContext.setCurrentContext(ctx);
    $.NSColor.whiteColor.setFill;
    $.NSRectFill($.NSMakeRect(0, 0, cw, ch));
    ciRep.drawInRect($.NSMakeRect(0, 0, cw, ch));
    $.NSGraphicsContext.restoreGraphicsState;

    // 采样检测深色墨迹占比，拦截落到空白页边上的纯白无效裁图
    var stepX = Math.max(1, Math.floor(cw / 28));
    var stepY = Math.max(1, Math.floor(ch / 28));
    var samples = 0;
    var dark = 0;
    for (var sy = 0; sy < ch; sy += stepY) {
      for (var sx = 0; sx < cw; sx += stepX) {
        samples++;
        var col = dst.colorAtXY(sx, sy);
        if (col && col.brightnessComponent < 0.88) dark++;
      }
    }
    var inkRatio = samples > 0 ? Number((dark / samples).toFixed(4)) : 0;

    var png = dst.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $.NSDictionary.dictionary);
    var p = outDir + "/crop_" + i + ".png";
    png.writeToFileAtomically(p, true);
    out.push({ path: p, width: cw, height: ch, inkRatio: inkRatio });
  }
  return JSON.stringify({ items: out });
}
`;

export interface CroppedRegionResult {
  buf: Uint8Array;
  width: number;
  height: number;
  /** 裁切图内的深色墨迹像素占比（0–1），用于识别纯白无效裁切 */
  inkRatio: number;
}

/** 批量将图片中的归一化矩形区域裁切为白底 PNG（单次 macOS CoreImage 调用，精确像素坐标且不受高 DPI 影响）。 */
export async function cropImageRegions(
  buf: Uint8Array,
  rects: (NormalizedRect | null)[],
  fallbackName = '',
): Promise<(CroppedRegionResult | null)[]> {
  if (!rects.length) return [];
  if (!isMacDesktop()) return rects.map(() => null);
  const mime = sniffImageMime(buf, fallbackName);
  if (!mime) return rects.map(() => null);

  const dir = mkdtempSync(join(tmpdir(), 'wb-crop-'));
  try {
    const ext = mime === 'image/png' ? '.png' : mime === 'image/webp' ? '.webp' : '.jpg';
    const src = join(dir, `src${ext}`);
    writeFileSync(src, buf);
    const { stdout } = await execFileAsync(
      '/usr/bin/osascript',
      ['-l', 'JavaScript', '-e', JXA_CROP_REGIONS_SCRIPT, src, JSON.stringify(rects), dir],
      { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 },
    );
    const parsed = JSON.parse(stdout.trim()) as {
      error?: string;
      items?: ({ path: string; width: number; height: number; inkRatio?: number } | null)[];
    };
    if (parsed.error || !Array.isArray(parsed.items)) return rects.map(() => null);
    return parsed.items.map((it) => {
      if (!it || !existsSync(it.path)) return null;
      const out = new Uint8Array(readFileSync(it.path));
      return out.byteLength > 24
        ? { buf: out, width: it.width, height: it.height, inkRatio: it.inkRatio ?? 1 }
        : null;
    });
  } catch {
    return rects.map(() => null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 为视觉模型准备图片 dataUrl（大图在 macOS 下自动通过系统 sips 缩放至长边 ≤ 1600px 并转 JPEG）。 */
export async function prepareImageForVision(
  buf: Uint8Array,
  fallbackName = '',
  maxSide = 1600,
  maxBytes = 3_200_000,
): Promise<{ dataUrl: string; width: number; height: number; mime: string }> {
  const mime = sniffImageMime(buf, fallbackName);
  if (!mime) throw new Error('不支持的图片格式（仅支持 PNG / JPG / WebP）。');
  let curBuf = buf;
  let curMime = mime;
  let size = readImageSize(curBuf);

  const needsShrink = curBuf.byteLength > maxBytes || size.width > maxSide || size.height > maxSide || curMime === 'image/gif';
  if (needsShrink && isMacDesktop()) {
    const dir = mkdtempSync(join(tmpdir(), 'wb-img-'));
    try {
      const ext = curMime === 'image/png' ? '.png' : curMime === 'image/webp' ? '.webp' : '.jpg';
      const src = join(dir, `in${ext}`);
      const dst = join(dir, 'out.jpg');
      writeFileSync(src, curBuf);
      await execFileAsync('/usr/bin/sips', ['-Z', String(maxSide), '-s', 'format', 'jpeg', '-s', 'formatOptions', '84', src, '--out', dst], {
        timeout: 20_000,
      });
      const out = new Uint8Array(readFileSync(dst));
      if (out.byteLength > 0) {
        curBuf = out;
        curMime = 'image/jpeg';
        size = readImageSize(curBuf);
      }
    } catch {
      /* sips 失败时若仍在上限内则回退原图 */
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  if (curBuf.byteLength > 3_900_000) {
    throw new Error(`图片体积过大（${(curBuf.byteLength / 1024 / 1024).toFixed(1)} MB），超过视觉识别单图上限。`);
  }
  return {
    dataUrl: `data:${curMime};base64,${Buffer.from(curBuf).toString('base64')}`,
    width: size.width,
    height: size.height,
    mime: curMime,
  };
}
