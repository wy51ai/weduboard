// PDF 逐页解析器（页级断点友好）：
// - macOS：直接通过内置 osascript (JXA) 调用 Apple PDFKit（零原生依赖，支持中文文字提取 + 扫描页高清白底 JPEG 渲染）
// - Linux / Windows / 兜底：优先系统 pdftotext/pdftoppm，不可用时回退内置纯 JS FlateDecode 文本流解析器
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { inflateSync } from 'node:zlib';
import { isMacDesktop } from '../../platform.js';

const execFileAsync = promisify(execFile);

export interface PdfPageInfo {
  pageIndex: number; // 0-based
  text: string;
  charCount: number;
  needsVision: boolean;
}

export interface PdfInspectResult {
  pageCount: number;
  pages: PdfPageInfo[];
  backend: 'pdfkit' | 'pdftotext' | 'purejs';
}

const MIN_TEXT_CHARS_FOR_TEXT_PAGE = 40;

const JXA_INSPECT_SCRIPT = `
ObjC.import("PDFKit");
ObjC.import("Foundation");
function run(argv) {
  var path = argv[0];
  var url = $.NSURL.fileURLWithPath(path);
  var doc = $.PDFDocument.alloc.initWithURL(url);
  if (!doc || doc.isNil()) {
    return JSON.stringify({ error: "无法打开 PDF 文件（可能已损坏或加密）。" });
  }
  var count = doc.pageCount;
  var pages = [];
  for (var i = 0; i < count; i++) {
    var page = doc.pageAtIndex(i);
    var raw = page ? page.string : null;
    var text = raw && !raw.isNil() ? ObjC.unwrap(raw) : "";
    pages.push({ pageIndex: i, text: String(text || "") });
  }
  return JSON.stringify({ pageCount: count, pages: pages });
}
`;

const JXA_RENDER_PAGE_SCRIPT = `
ObjC.import("PDFKit");
ObjC.import("AppKit");
ObjC.import("Foundation");
function run(argv) {
  var pdfPath = argv[0];
  var pageIdx = parseInt(argv[1], 10);
  var maxSide = parseInt(argv[2], 10) || 1600;
  var outPath = argv[3];
  var url = $.NSURL.fileURLWithPath(pdfPath);
  var doc = $.PDFDocument.alloc.initWithURL(url);
  if (!doc || doc.isNil()) return JSON.stringify({ error: "无法打开 PDF" });
  var page = doc.pageAtIndex(pageIdx);
  if (!page || page.isNil()) return JSON.stringify({ error: "页码超出范围" });
  var bounds = page.boundsForBox($.kPDFDisplayBoxCropBox);
  var bw = Math.max(1, bounds.size.width);
  var bh = Math.max(1, bounds.size.height);
  if ((page.rotation % 180) !== 0) {
    var tmp = bw; bw = bh; bh = tmp;
  }
  var scale = Math.min(2.5, maxSide / Math.max(bw, bh));
  var w = Math.max(1, Math.round(bw * scale));
  var h = Math.max(1, Math.round(bh * scale));
  var img = page.thumbnailOfSizeForBox($.NSMakeSize(w, h), $.kPDFDisplayBoxCropBox);
  var rep = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(
    null, w, h, 8, 4, true, false, $.NSCalibratedRGBColorSpace, 0, 0
  );
  rep.size = $.NSMakeSize(w, h);
  $.NSGraphicsContext.saveGraphicsState;
  var ctx = $.NSGraphicsContext.graphicsContextWithBitmapImageRep(rep);
  $.NSGraphicsContext.setCurrentContext(ctx);
  $.NSColor.whiteColor.setFill;
  $.NSRectFill($.NSMakeRect(0, 0, w, h));
  img.drawInRectFromRectOperationFraction($.NSMakeRect(0, 0, w, h), $.NSZeroRect, $.NSCompositingOperationSourceOver, 1.0);
  $.NSGraphicsContext.restoreGraphicsState;
  var props = $.NSDictionary.dictionaryWithObjectForKey($(0.84), $.NSImageCompressionFactor);
  var jpegData = rep.representationUsingTypeProperties($.NSBitmapImageFileTypeJPEG, props);
  jpegData.writeToFileAtomically(outPath, true);
  return JSON.stringify({ width: w, height: h });
}
`;

function effectiveCharCount(text: string): number {
  return text.replace(/[\s\u3000\r\n\t]+/g, '').length;
}

/** 纯 JS 轻量 PDF 文本流提取（兼容简单文字型 PDF 与单元测试，无外部依赖）。 */
export function extractPdfTextPureJs(buf: Uint8Array): PdfPageInfo[] {
  const latin = Buffer.from(buf).toString('latin1');
  const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  const chunks: string[] = [];
  let m: RegExpExecArray | null;

  const unescapePdfLit = (s: string): string =>
    s
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '\r')
      .replace(/\\t/g, '\t')
      .replace(/\\\(/g, '(')
      .replace(/\\\)/g, ')')
      .replace(/\\\\/g, '\\');

  const decodeHexStr = (hex: string): string => {
    const clean = hex.replace(/\s+/g, '');
    if (clean.length < 2) return '';
    const bytes = Buffer.from(clean.length % 2 ? `${clean}0` : clean, 'hex');
    if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
      let out = '';
      for (let i = 2; i + 1 < bytes.length; i += 2) {
        out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
      }
      return out;
    }
    return bytes.toString('utf8');
  };

  while ((m = streamRe.exec(latin)) !== null) {
    const rawStr = m[1];
    const startIdx = m.index;
    const header = latin.slice(Math.max(0, startIdx - 300), startIdx);
    let content = rawStr;
    if (/\/FlateDecode\b/.test(header)) {
      try {
        content = inflateSync(Buffer.from(rawStr, 'latin1')).toString('latin1');
      } catch {
        continue;
      }
    }
    if (!content.includes('BT') || !content.includes('ET')) continue;
    const btRe = /BT([\s\S]*?)ET/g;
    let bm: RegExpExecArray | null;
    const pageParts: string[] = [];
    while ((bm = btRe.exec(content)) !== null) {
      const block = bm[1];
      // 匹配 (text) Tj 或 [(a) -10 (b)] TJ 或 <FEFF...> Tj
      const opRe = /\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj|<([0-9a-fA-F\s]+)>\s*Tj|\[([\s\S]*?)\]\s*TJ/g;
      let om: RegExpExecArray | null;
      while ((om = opRe.exec(block)) !== null) {
        if (om[1] !== undefined) {
          pageParts.push(unescapePdfLit(om[1]));
        } else if (om[2] !== undefined) {
          pageParts.push(decodeHexStr(om[2]));
        } else if (om[3] !== undefined) {
          const arrParts: string[] = [];
          const innerRe = /\(([^()\\]*(?:\\.[^()\\]*)*)\)|<([0-9a-fA-F\s]+)>/g;
          let im: RegExpExecArray | null;
          while ((im = innerRe.exec(om[3])) !== null) {
            if (im[1] !== undefined) arrParts.push(unescapePdfLit(im[1]));
            else if (im[2] !== undefined) arrParts.push(decodeHexStr(im[2]));
          }
          if (arrParts.length) pageParts.push(arrParts.join(''));
        }
      }
    }
    const text = pageParts.join('\n').trim();
    if (text) chunks.push(text);
  }

  if (!chunks.length) {
    return [{ pageIndex: 0, text: '', charCount: 0, needsVision: true }];
  }
  return chunks.map((text, pageIndex) => {
    const charCount = effectiveCharCount(text);
    return { pageIndex, text, charCount, needsVision: charCount < MIN_TEXT_CHARS_FOR_TEXT_PAGE };
  });
}

/** 探测 PDF 页数并逐页提取文本，判断哪些页为扫描页需走视觉识别。 */
export async function inspectPdfFile(absPath: string, forceVision = false): Promise<PdfInspectResult> {
  if (isMacDesktop()) {
    try {
      const { stdout } = await execFileAsync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', JXA_INSPECT_SCRIPT, absPath], {
        timeout: 60_000,
        maxBuffer: 32 * 1024 * 1024,
      });
      const parsed = JSON.parse(stdout.trim()) as { error?: string; pageCount?: number; pages?: { pageIndex: number; text: string }[] };
      if (parsed.error) throw new Error(parsed.error);
      const pages = (parsed.pages ?? []).map((p) => {
        const text = (p.text || '').replace(/\r\n?/g, '\n').trim();
        const charCount = effectiveCharCount(text);
        return {
          pageIndex: p.pageIndex,
          text,
          charCount,
          needsVision: forceVision || charCount < MIN_TEXT_CHARS_FOR_TEXT_PAGE,
        };
      });
      return { pageCount: Math.max(pages.length, parsed.pageCount ?? 0), pages, backend: 'pdfkit' };
    } catch (e) {
      // 如果明确是文件损坏/加密，直接向上抛出；否则尝试兜底
      const msg = e instanceof Error ? e.message : String(e);
      if (/无法打开 PDF|加密/.test(msg)) throw e;
    }
  }

  // 非 macOS：尝试 pdftotext
  try {
    const { stdout } = await execFileAsync('pdftotext', ['-enc', 'UTF-8', absPath, '-'], {
      timeout: 60_000,
      maxBuffer: 32 * 1024 * 1024,
    });
    const rawPages = stdout.split('\f');
    if (rawPages.length > 1 && !rawPages[rawPages.length - 1].trim()) rawPages.pop();
    const pages = rawPages.map((raw, pageIndex) => {
      const text = raw.replace(/\r\n?/g, '\n').trim();
      const charCount = effectiveCharCount(text);
      return { pageIndex, text, charCount, needsVision: forceVision || charCount < MIN_TEXT_CHARS_FOR_TEXT_PAGE };
    });
    if (pages.length) return { pageCount: pages.length, pages, backend: 'pdftotext' };
  } catch {
    /* ignore missing pdftotext */
  }

  // 兜底：纯 JS 文本流提取
  const buf = new Uint8Array(readFileSync(absPath));
  const pages = extractPdfTextPureJs(buf).map((p) => ({
    ...p,
    needsVision: forceVision || p.needsVision,
  }));
  return { pageCount: pages.length, pages, backend: 'purejs' };
}

/** 懒渲染单页 PDF 为白底 JPEG（同时返回原始字节流与 dataUrl，便于视觉识别与题图裁切）。 */
export async function renderPdfPageToBuffer(
  absPath: string,
  pageIndex: number,
  maxSide = 1600,
): Promise<{ buf: Uint8Array; dataUrl: string; width: number; height: number }> {
  const dir = mkdtempSync(join(tmpdir(), 'wb-pdf-'));
  const outJpg = join(dir, `page_${pageIndex}.jpg`);
  try {
    if (isMacDesktop()) {
      const { stdout } = await execFileAsync(
        '/usr/bin/osascript',
        ['-l', 'JavaScript', '-e', JXA_RENDER_PAGE_SCRIPT, absPath, String(pageIndex), String(maxSide), outJpg],
        { timeout: 45_000 },
      );
      const meta = JSON.parse(stdout.trim()) as { error?: string; width?: number; height?: number };
      if (meta.error) throw new Error(meta.error);
      if (!existsSync(outJpg)) throw new Error('PDF 页面渲染未生成图片。');
      const data = readFileSync(outJpg);
      return {
        buf: new Uint8Array(data),
        dataUrl: `data:image/jpeg;base64,${data.toString('base64')}`,
        width: meta.width ?? maxSide,
        height: meta.height ?? maxSide,
      };
    }

    // 非 macOS：尝试 pdftoppm（缺失或失败都给出明确提示，不把底层 ENOENT 抛给调用方——iPad 沙盒里没有外部程序）
    const prefix = join(dir, 'p');
    const page1 = String(pageIndex + 1);
    try {
      await execFileAsync('pdftoppm', ['-jpeg', '-r', '150', '-f', page1, '-l', page1, '-singlefile', absPath, prefix], { timeout: 45_000 });
    } catch {
      throw new Error('当前环境缺少 pdftoppm，无法渲染扫描型 PDF 页面（可改用文字型 PDF 或将页面截图导入）。');
    }
    const rendered = `${prefix}.jpg`;
    if (!existsSync(rendered)) throw new Error('当前环境缺少 pdftoppm，无法渲染扫描型 PDF 页面（可改用文字型 PDF 或将页面截图导入）。');
    const data = readFileSync(rendered);
    return {
      buf: new Uint8Array(data),
      dataUrl: `data:image/jpeg;base64,${data.toString('base64')}`,
      width: maxSide,
      height: maxSide,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 懒渲染单页 PDF 为白底 JPEG dataUrl（供扫描页或视觉模式调用 vision 模型）。 */
export async function renderPdfPageToDataUrl(
  absPath: string,
  pageIndex: number,
  maxSide = 1600,
): Promise<{ dataUrl: string; width: number; height: number }> {
  const { dataUrl, width, height } = await renderPdfPageToBuffer(absPath, pageIndex, maxSide);
  return { dataUrl, width, height };
}

/** 供浏览器上传模式使用：将上传的 PDF 字节写入临时文件并执行检查/处理回调，结束后清理。 */
export async function withTempPdfFile<T>(buf: Uint8Array, fn: (absPath: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'wb-pdf-up-'));
  const p = join(dir, 'upload.pdf');
  try {
    writeFileSync(p, buf);
    return await fn(p);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
