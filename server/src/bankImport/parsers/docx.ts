// Word (.docx / .doc) 零外部依赖解析器：
// - 旧版 .doc 在 macOS 下通过内置 textutil（或本机 LibreOffice）自动转 .docx；
// - 基于 node:zlib 解析 ZIP 中央目录（支持 Stored / Deflate）
// - 提取 word/document.xml 的段落、表格、OMML 数学公式（转近似 LaTeX）
// - 去重 mc:AlternateContent，提取 word/_rels/document.xml.rels + word/media/* 内嵌图片（含 BMP/TIFF/WMF/EMF 转换），落盘至 SQLite assets 并在正文对应位置插入 [图:fig_N] 锚点。
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { isMacDesktop } from '../../platform.js';
import type { Repo } from '../../storage/repo.js';
import { saveImportedFigureAsset, type ImportedFigureRef } from '../imageUtils.js';
import { splitTextIntoChunks, type ParsedTextDocument } from './text.js';

function isZipBuffer(buf: Uint8Array): boolean {
  return buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05);
}

/** 将旧版 Word (.doc) 转换为标准 .docx 字节流（macOS 使用系统 textutil，其他平台尝试 LibreOffice）。 */
export function convertLegacyDocToDocxBuffer(buf: Uint8Array): Uint8Array {
  if (isZipBuffer(buf)) return buf;
  const dir = mkdtempSync(join(tmpdir(), 'wb-doc-'));
  const src = join(dir, 'in.doc');
  const dst = join(dir, 'in.docx');
  try {
    writeFileSync(src, buf);
    if (isMacDesktop()) {
      execFileSync('/usr/bin/textutil', ['-convert', 'docx', src, '-output', dst], {
        timeout: 30_000,
        stdio: 'ignore',
      });
      if (existsSync(dst)) {
        const out = new Uint8Array(readFileSync(dst));
        if (isZipBuffer(out)) return out;
      }
    }
    const loCandidates =
      isMacDesktop()
        ? ['/Applications/LibreOffice.app/Contents/MacOS/soffice', '/opt/homebrew/bin/soffice', '/usr/local/bin/soffice']
        : ['soffice', 'libreoffice'];
    for (const bin of loCandidates) {
      if (bin.startsWith('/') && !existsSync(bin)) continue;
      try {
        execFileSync(bin, ['--headless', '--convert-to', 'docx', '--outdir', dir, src], {
          timeout: 30_000,
          stdio: 'ignore',
        });
        if (existsSync(dst)) {
          const out = new Uint8Array(readFileSync(dst));
          if (isZipBuffer(out)) return out;
        }
      } catch {
        /* try next */
      }
    }
    throw new Error('旧版 .doc 格式在当前环境无法直接解析，请在 Word / WPS 中另存为 .docx 后重试。');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 轻量纯 JS ZIP 解包（读取 End of Central Directory + Central Directory）。 */
export function unzipEntries(buf: Uint8Array): Map<string, Uint8Array> {
  const entries = new Map<string, Uint8Array>();
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

  // 从末尾向前查找 EOCD 签名 0x06054b50
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('无效的 .docx 文件（未找到 ZIP 目录）。');

  const cdEntries = view.getUint16(eocdOffset + 10, true);
  let cdOffset = view.getUint32(eocdOffset + 16, true);
  const decoder = new TextDecoder('utf-8');

  for (let idx = 0; idx < cdEntries; idx++) {
    if (cdOffset + 46 > buf.length || view.getUint32(cdOffset, true) !== 0x02014b50) break;
    const method = view.getUint16(cdOffset + 10, true);
    const compressedSize = view.getUint32(cdOffset + 20, true);
    const nameLen = view.getUint16(cdOffset + 28, true);
    const extraLen = view.getUint16(cdOffset + 30, true);
    const commentLen = view.getUint16(cdOffset + 32, true);
    const localHeaderOffset = view.getUint32(cdOffset + 42, true);
    const name = decoder.decode(buf.subarray(cdOffset + 46, cdOffset + 46 + nameLen));
    cdOffset += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith('/') || localHeaderOffset + 30 > buf.length) continue;
    if (view.getUint32(localHeaderOffset, true) !== 0x04034b50) continue;
    const lhNameLen = view.getUint16(localHeaderOffset + 26, true);
    const lhExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) continue;

    const rawSlice = buf.subarray(dataStart, dataEnd);
    try {
      if (method === 0) {
        entries.set(name, rawSlice);
      } else if (method === 8) {
        entries.set(name, new Uint8Array(inflateRawSync(rawSlice)));
      }
    } catch {
      /* 跳过损坏单个条目 */
    }
  }
  return entries;
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h: string) => String.fromCodePoint(Number.parseInt(h, 16)))
    .replace(/&amp;/g, '&');
}

/** 提取指定标签对之间的内容（支持同名嵌套）。 */
function extractTagBlocks(xml: string, tagName: string): string[] {
  const out: string[] = [];
  const openPrefix = `<${tagName}`;
  const closeTag = `</${tagName}>`;
  let pos = 0;
  while (pos < xml.length) {
    const start = xml.indexOf(openPrefix, pos);
    if (start < 0) break;
    const nextCh = xml[start + openPrefix.length];
    if (nextCh && nextCh !== '>' && nextCh !== ' ' && nextCh !== '/' && nextCh !== '\t' && nextCh !== '\n') {
      pos = start + openPrefix.length;
      continue;
    }
    const openEnd = xml.indexOf('>', start);
    if (openEnd < 0) break;
    if (xml[openEnd - 1] === '/') {
      pos = openEnd + 1;
      continue;
    }
    let depth = 1;
    let cur = openEnd + 1;
    while (depth > 0 && cur < xml.length) {
      const nextOpen = xml.indexOf(openPrefix, cur);
      const nextClose = xml.indexOf(closeTag, cur);
      if (nextClose < 0) break;
      if (nextOpen >= 0 && nextOpen < nextClose) {
        const ch = xml[nextOpen + openPrefix.length];
        const gt = xml.indexOf('>', nextOpen);
        if ((ch === '>' || ch === ' ' || ch === '/' || ch === '\t' || ch === '\n') && gt > 0 && xml[gt - 1] !== '/') {
          depth++;
        }
        cur = gt > 0 ? gt + 1 : nextOpen + openPrefix.length;
      } else {
        depth--;
        if (depth === 0) {
          out.push(xml.slice(openEnd + 1, nextClose));
          pos = nextClose + closeTag.length;
        } else {
          cur = nextClose + closeTag.length;
        }
      }
    }
    if (depth > 0) break;
  }
  return out;
}

/** 将 Word OMML 数学公式块（<m:oMath> 内部）尽力转换为近似 LaTeX。 */
function ommlToLatex(xml: string): string {
  const firstChild = (s: string, tag: string) => extractTagBlocks(s, tag)[0] ?? '';

  // 递归替换常见结构：分数、根号、上下标、括号
  let cur = xml;
  const replaceTag = (src: string, tag: string, fn: (inner: string) => string): string => {
    let result = '';
    const openPrefix = `<${tag}`;
    const closeTag = `</${tag}>`;
    let pos = 0;
    while (pos < src.length) {
      const start = src.indexOf(openPrefix, pos);
      if (start < 0) {
        result += src.slice(pos);
        break;
      }
      const nextCh = src[start + openPrefix.length];
      if (nextCh && nextCh !== '>' && nextCh !== ' ' && nextCh !== '/' && nextCh !== '\t' && nextCh !== '\n') {
        result += src.slice(pos, start + openPrefix.length);
        pos = start + openPrefix.length;
        continue;
      }
      const openEnd = src.indexOf('>', start);
      if (openEnd < 0) {
        result += src.slice(pos);
        break;
      }
      result += src.slice(pos, start);
      if (src[openEnd - 1] === '/') {
        pos = openEnd + 1;
        continue;
      }
      let depth = 1;
      let scan = openEnd + 1;
      let foundEnd = -1;
      while (depth > 0 && scan < src.length) {
        const no = src.indexOf(openPrefix, scan);
        const nc = src.indexOf(closeTag, scan);
        if (nc < 0) break;
        if (no >= 0 && no < nc) {
          const ch = src[no + openPrefix.length];
          const gt = src.indexOf('>', no);
          if ((ch === '>' || ch === ' ' || ch === '/' || ch === '\t' || ch === '\n') && gt > 0 && src[gt - 1] !== '/') depth++;
          scan = gt > 0 ? gt + 1 : no + openPrefix.length;
        } else {
          depth--;
          if (depth === 0) foundEnd = nc;
          scan = nc + closeTag.length;
        }
      }
      if (foundEnd < 0) {
        result += src.slice(start);
        break;
      }
      const inner = src.slice(openEnd + 1, foundEnd);
      result += fn(inner);
      pos = foundEnd + closeTag.length;
    }
    return result;
  };

  cur = replaceTag(cur, 'm:f', (inner) => `\\frac{${ommlToLatex(firstChild(inner, 'm:num'))}}{${ommlToLatex(firstChild(inner, 'm:den'))}}`);
  cur = replaceTag(cur, 'm:rad', (inner) => {
    const deg = ommlToLatex(firstChild(inner, 'm:deg')).trim();
    const body = ommlToLatex(firstChild(inner, 'm:e'));
    return deg ? `\\sqrt[${deg}]{${body}}` : `\\sqrt{${body}}`;
  });
  cur = replaceTag(cur, 'm:sSubSup', (inner) => {
    const base = ommlToLatex(firstChild(inner, 'm:e'));
    const sub = ommlToLatex(firstChild(inner, 'm:sub'));
    const sup = ommlToLatex(firstChild(inner, 'm:sup'));
    return `${base}_{${sub}}^{${sup}}`;
  });
  cur = replaceTag(cur, 'm:sSup', (inner) => `${ommlToLatex(firstChild(inner, 'm:e'))}^{${ommlToLatex(firstChild(inner, 'm:sup'))}}`);
  cur = replaceTag(cur, 'm:sSub', (inner) => `${ommlToLatex(firstChild(inner, 'm:e'))}_{${ommlToLatex(firstChild(inner, 'm:sub'))}}`);
  cur = replaceTag(cur, 'm:d', (inner) => `(${ommlToLatex(firstChild(inner, 'm:e'))})`);

  // 提取所有残留的 <m:t> 文本（保留已转换的 LaTeX 片段）
  cur = cur.replace(/<m:t[^>]*>([\s\S]*?)<\/m:t>/g, (_, t: string) => decodeXmlEntities(t));
  cur = cur.replace(/<[^>]+>/g, '');
  return cur.replace(/\s+/g, ' ').trim();
}

function parseRelsMap(relsXml: string): Map<string, string> {
  const map = new Map<string, string>();
  const re = /<Relationship\b[^>]*>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(relsXml)) !== null) {
    const tag = m[0];
    const idM = tag.match(/\bId="([^"]+)"/);
    const targetM = tag.match(/\bTarget="([^"]+)"/);
    if (idM && targetM) {
      map.set(idM[1], targetM[1].replace(/^\/+/, ''));
    }
  }
  return map;
}

/** 解析 .docx / .doc 字节流：输出分块文本 + 已落盘的配图引用表。 */
export function parseDocxBuffer(buf: Uint8Array, opts: { repo: Repo; maxChunkChars?: number }): ParsedTextDocument {
  const docxBuf = isZipBuffer(buf) ? buf : convertLegacyDocToDocxBuffer(buf);
  const entries = unzipEntries(docxBuf);
  const docBytes = entries.get('word/document.xml');
  if (!docBytes) throw new Error('无效的 .docx 文件（缺少 word/document.xml）。');
  const decoder = new TextDecoder('utf-8');
  const rawDocXml = decoder.decode(docBytes);

  const relsBytes = entries.get('word/_rels/document.xml.rels');
  const rels = relsBytes ? parseRelsMap(decoder.decode(relsBytes)) : new Map<string, string>();

  const figures = new Map<string, ImportedFigureRef>();
  const rIdToRefKey = new Map<string, string>();
  const failedRIds = new Set<string>();
  let figSeq = 0;

  const ensureEmbedFigure = (rId: string): string | null => {
    const existing = rIdToRefKey.get(rId);
    if (existing) return existing;
    if (failedRIds.has(rId)) return null;
    const target = rels.get(rId);
    if (!target) {
      failedRIds.add(rId);
      return null;
    }
    const cleanTarget = target.replace(/^\.\//, '');
    const entryPath = cleanTarget.startsWith('word/') ? cleanTarget : `word/${cleanTarget}`;
    const media = entries.get(entryPath);
    if (!media) {
      failedRIds.add(rId);
      return null;
    }
    const refKey = `fig_${++figSeq}`;
    const saved = saveImportedFigureAsset(opts.repo, media, entryPath, refKey);
    if (!saved) {
      figSeq--;
      failedRIds.add(rId);
      return null;
    }
    figures.set(refKey, saved);
    rIdToRefKey.set(rId, refKey);
    return refKey;
  };

  // 去重 <mc:AlternateContent>：优先选择包含可转换图片的 Choice 分支，否则回退 Fallback 分支，避免同一张图重复插入两次
  const docXml = rawDocXml.replace(/<mc:AlternateContent\b[^>]*>([\s\S]*?)<\/mc:AlternateContent>/g, (_full, inner: string) => {
    const choice = extractTagBlocks(inner, 'mc:Choice')[0] ?? '';
    const fallback = extractTagBlocks(inner, 'mc:Fallback')[0] ?? '';
    const findFirstImageRId = (frag: string): string | null => {
      const m = frag.match(/<a:blip\b[^>]*\br:(?:embed|link)="([^"]+)"|<v:imagedata\b[^>]*\b(?:r:id|o:relid)="([^"]+)"/);
      return m ? (m[1] ?? m[2] ?? null) : null;
    };
    const choiceRId = findFirstImageRId(choice);
    const fallbackRId = findFirstImageRId(fallback);
    if (choiceRId && ensureEmbedFigure(choiceRId)) return choice;
    if (fallbackRId && ensureEmbedFigure(fallbackRId)) return fallback;
    return choice || fallback;
  });

  // 将所有 <m:oMath> 块预先转换为带特殊标记的 $...$，方便后续段落级提取
  const withMath = docXml.replace(/<m:oMath\b[^>]*>([\s\S]*?)<\/m:oMath>/g, (_, inner: string) => {
    const tex = ommlToLatex(inner);
    return tex ? `<w:t>$${tex}$</w:t>` : '';
  });

  // 按段落 <w:p> 依次提取文字、换行、内嵌图锚点
  const paragraphs = extractTagBlocks(withMath, 'w:p');
  const lines: string[] = [];
  const tokenRe =
    /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:br\b[^>]*\/>|<w:tab\b[^>]*\/>|<a:blip\b[^>]*\br:(?:embed|link)="([^"]+)"[^>]*\/?>|<v:imagedata\b[^>]*\b(?:r:id|o:relid)="([^"]+)"[^>]*\/?>/g;

  for (const p of paragraphs) {
    let line = '';
    let m: RegExpExecArray | null;
    tokenRe.lastIndex = 0;
    while ((m = tokenRe.exec(p)) !== null) {
      if (m[1] !== undefined) {
        line += decodeXmlEntities(m[1]);
      } else if (m[2] !== undefined || m[3] !== undefined) {
        const rId = m[2] ?? m[3];
        const refKey = ensureEmbedFigure(rId);
        if (refKey) line += `\n[图:${refKey}]\n`;
        else if (rels.has(rId)) line += '\n（此处原文档含未转换矢量配图，需配图）\n';
      } else if (m[0].startsWith('<w:br')) {
        line += '\n';
      } else if (m[0].startsWith('<w:tab')) {
        line += ' ';
      }
    }
    const clean = line.replace(/[ \t]+\n/g, '\n').trim();
    if (clean) lines.push(clean);
  }

  const fullText = lines.join('\n');
  const chunks = splitTextIntoChunks(fullText, opts.maxChunkChars ?? 4200);
  return { chunks, figures };
}
