import { generateStream } from '../ai/api';
import { viewBox } from '../ai/composeOps';
import { prefs, startBankGen, startCompose } from '../ai/genSession';
import { normalizeKnowledgePoints } from '../ai/knowledge';
import type { Difficulty, GenParams, Question, QuestionType } from '../ai/types';
import { store, type Board } from '../board/store';
import { placeNew } from '../cards/arrange';
import { estimateCardHeight, makeCardsAt } from '../cards/cardOps';
import { GAP_Y } from '../cards/layout';
import { locateCard } from '../cards/locate';
import type { QuestionCard } from '../cards/types';
import { addBankItems, addDirectQuestions, createPaper, initPapers, paperStore } from '../exam/paperStore';
import { cardsAssetIds, landQuestion } from '../figures/model';
import { decodeBlob, persistAssetIds } from '../images/assets';
import { describeUnsupported, ImageImportError, MAX_FILE_BYTES, sniffKind } from '../images/imageFormat';
import { autoIngestKnowledge } from '../knowledge/knowledgeStore';
import { downloadBlob } from '../export/download';
import { uid } from '../lib/id';
import { QUESTION_TYPES, subjectOf, type SubjectId } from '../subjects/subjects';
import { bumpBankUsage, pickBank, putBankQuestion } from './api';
import type { BankExportBundle, BankGenMode, BankOrigin, BankQuestion } from './types';

type Notify = (m: string, k?: 'info' | 'error') => void;

export function cardToBankQuestion(card: QuestionCard, board: Board, tags: string[] = []): BankQuestion {
  const now = Date.now();
  const params = card.gen?.params ?? card.source?.params;
  const subject = subjectOf(params?.subject ?? board.subject);
  const grade = (params?.grade ?? '').trim();
  const difficulty = (params?.difficulty ?? '中等') as Difficulty;
  const origin: BankOrigin = card.gen || card.source ? 'ai' : 'own';
  return {
    id: uid('bk_'),
    origin,
    subject,
    grade,
    type: card.question.type,
    difficulty,
    reviewed: !!card.reviewed,
    tags,
    source: {
      origin: 'board',
      boardId: board.id,
      boardTitle: board.title || '未命名板书',
      cardId: card.id,
    },
    question: JSON.parse(JSON.stringify(card.question)) as Question,
    usageCount: 0,
    createdAt: now,
    updatedAt: now,
  };
}

export async function saveCardToBank(card: QuestionCard, board: Board, notify?: Notify, tags: string[] = []): Promise<BankQuestion | null> {
  if (card.demo || card.tutorial || board.tutorial) {
    notify?.('演示题或教程题不能收入题库', 'error');
    return null;
  }
  await persistAssetIds(cardsAssetIds([card]));
  const item = cardToBankQuestion(card, board, tags);
  await putBankQuestion(item);
  notify?.('已收入题库');
  return item;
}

export async function saveCardsToBank(cards: QuestionCard[], board: Board, notify?: Notify): Promise<number> {
  const valid = cards.filter((c) => !c.demo && !c.tutorial);
  if (!valid.length) {
    notify?.('没有可收入题库的题卡（演示/教程题不可入库）', 'error');
    return 0;
  }
  await persistAssetIds(cardsAssetIds(valid));
  let count = 0;
  for (const c of valid) {
    await putBankQuestion(cardToBankQuestion(c, board));
    count++;
  }
  notify?.(`已将 ${count} 道题收入题库`);
  return count;
}

export function placeBankQuestionsOnBoard(
  items: BankQuestion[],
  notify?: Notify,
  at?: { x: number; y: number },
): QuestionCard[] {
  if (!items.length) return [];
  if (store.board.tutorial) {
    notify?.('演示教程中不能从题库放题到白板', 'error');
    return [];
  }
  const heights = items.map((it) => estimateCardHeight(it.question));
  let coords: { x: number; y: number }[];
  if (at) {
    let cy = at.y;
    coords = heights.map((h) => {
      const p = { x: at.x, y: cy };
      cy += h + GAP_Y;
      return p;
    });
  } else {
    const vb = viewBox();
    const anchor = {
      minX: vb.minX + (vb.maxX - vb.minX) * 0.08,
      minY: vb.minY + (vb.maxY - vb.minY) * 0.16,
      maxX: vb.minX + (vb.maxX - vb.minX) * 0.12,
      maxY: vb.minY + (vb.maxY - vb.minY) * 0.28,
    };
    const slots = placeNew(anchor, heights);
    coords = items.map((_, i) => ({
      x: slots[i]?.x ?? anchor.maxX + 48,
      y: slots[i]?.y ?? anchor.minY + i * 260,
    }));
  }
  const cards = makeCardsAt(
    items.map((it, i) => ({
      question: JSON.parse(JSON.stringify(it.question)) as Question,
      reviewed: !!it.reviewed,
      x: coords[i].x,
      y: coords[i].y,
    })),
    {},
  ).map((c) => (at ? { ...c, pinned: true } : c));
  store.addCards(cards);
  void bumpBankUsage(items.map((it) => it.id)).catch(() => undefined);
  if (!at && cards[0]) void locateCard(cards[0]);
  notify?.(at ? `已将 ${cards.length} 道题拖放到白板` : `已将 ${cards.length} 道题库题目放到白板`);
  return cards;
}

export async function addBankQuestionsToPaper(items: BankQuestion[], notify?: Notify): Promise<void> {
  if (!items.length) return;
  if (store.board.tutorial) {
    notify?.('演示教程中不能加入试卷', 'error');
    return;
  }
  await initPapers();
  if (!paperStore.get().paper) await createPaper();
  addBankItems(items);
  void bumpBankUsage(items.map((it) => it.id)).catch(() => undefined);
  notify?.(`已将 ${items.length} 道题库题目加入当前试卷`);
}

export function generateFromBank(
  items: BankQuestion[],
  mode: BankGenMode,
  params: GenParams,
  extra = '',
  notify?: Notify,
): boolean {
  if (!items.length) return false;
  if (store.board.tutorial) {
    notify?.('演示教程中不支持从题库出题', 'error');
    return false;
  }
  const ids = items.slice(0, 6).map((it) => it.id);
  const labels = items.slice(0, 6).map((it) => it.question.stem.slice(0, 24) || it.type);
  return startBankGen({ ids, mode, labels, params, extra, view: viewBox() });
}

export interface SmartPickOptions {
  origin?: BankOrigin | '';
  subject: SubjectId;
  grade: string;
  points: string[];
  types: QuestionType[];
  typeMix?: Partial<Record<QuestionType, number>>;
  difficulty: Difficulty;
  count: number;
  reviewedOnly: boolean;
  strategy: 'prefer_bank' | 'adapt_all';
  target: 'board' | 'paper';
  extra: string;
}

export async function smartPickAndFill(opts: SmartPickOptions, notify: Notify, signal?: AbortSignal): Promise<void> {
  const picked = await pickBank({
    origin: opts.origin || undefined,
    subject: opts.subject,
    grade: opts.grade,
    points: opts.points,
    types: opts.types,
    typeMix: opts.typeMix,
    difficulty: opts.difficulty,
    count: opts.count,
    reviewedOnly: opts.reviewedOnly,
  });

  const baseParams: GenParams = {
    ...prefs.params(),
    subject: opts.subject,
    grade: opts.grade,
    type: opts.types[0] ?? '单选',
    types: opts.types,
    ...(opts.typeMix ? { typeMix: opts.typeMix } : {}),
    difficulty: opts.difficulty,
    count: opts.count,
  };

  if (opts.strategy === 'prefer_bank') {
    if (picked.picked.length) {
      if (opts.target === 'board') placeBankQuestionsOnBoard(picked.picked, notify);
      else await addBankQuestionsToPaper(picked.picked, notify);
    }
    if (!picked.missingTypes.length) {
      if (!picked.picked.length) notify('未抽到匹配题目', 'error');
      return;
    }
    // 单次 AI 生成接口上限 5 题，精确按缺口题型频次组装 typeMix
    const missingPlan = picked.missingTypes.slice(0, 5);
    const missingCount = missingPlan.length;
    const missingMix: Partial<Record<QuestionType, number>> = {};
    for (const mt of missingPlan) missingMix[mt] = (missingMix[mt] ?? 0) + 1;
    const missingTypesUniq = Object.keys(missingMix) as QuestionType[];
    if (opts.target === 'board') {
      const pts = opts.points.length ? opts.points : ['综合应用'];
      const ok = startCompose({
        req: { kind: 'knowledge', points: pts, sources: [] },
        cardIds: [],
        sourceKeys: [],
        labels: [],
        params: { ...baseParams, types: missingTypesUniq, type: missingTypesUniq[0], typeMix: missingMix, count: missingCount },
        extra: opts.extra,
        view: viewBox(),
        ...(picked.referenceIds.length ? { bankRefs: { ids: picked.referenceIds } } : { bankRefs: { autoMatch: true } }),
      });
      if (ok) notify(`题库已命中 ${picked.picked.length} 道，正在 AI 补齐剩余 ${missingCount} 道…`);
      return;
    }

    // target === 'paper'：流式生成后直接加入试卷
    const ac = signal ? undefined : new AbortController();
    const generated: Question[] = [];
    const pts = opts.points.length ? opts.points : ['综合应用'];
    notify(`题库已命中 ${picked.picked.length} 道，正在 AI 补齐剩余 ${missingCount} 道入卷…`);
    await generateStream(
      {
        idempotencyKey: uid('ik'),
        compose: { kind: 'knowledge', points: pts, sources: [] },
        ...(picked.referenceIds.length ? { bankRefs: { ids: picked.referenceIds } } : { bankRefs: { autoMatch: true } }),
        params: { ...baseParams, types: missingTypesUniq, type: missingTypesUniq[0], typeMix: missingMix, count: missingCount, extra: opts.extra },
        avoidStems: picked.picked.map((p) => p.question.stem.slice(0, 300)),
      },
      signal ?? ac!.signal,
      (ev) => {
        if (ev.event === 'question') {
          const q = landQuestion(ev.data.question);
          generated.push(q);
          if (q.knowledgePoints.length) {
            void autoIngestKnowledge({ points: q.knowledgePoints, subject: opts.subject, grade: opts.grade, source: 'ai_generate' });
          }
        }
      },
    );
    if (generated.length) {
      await initPapers();
      if (!paperStore.get().paper) await createPaper();
      addDirectQuestions(generated, false);
      notify(`已补齐 ${generated.length} 道 AI 新题加入试卷（待审核）`);
    }
    return;
  }

  // strategy === 'adapt_all'：全部基于题库母题改编
  if (!picked.referenceIds.length && !opts.points.length) {
    notify('题库中暂无匹配母题，请先录入或至少填写 1 个知识点', 'error');
    return;
  }

  if (opts.target === 'board') {
    if (picked.referenceIds.length) {
      const ok = startBankGen({
        ids: picked.referenceIds,
        mode: 'style',
        labels: picked.picked.map((p) => p.question.stem.slice(0, 20)),
        params: baseParams,
        extra: opts.extra,
        view: viewBox(),
      });
      if (ok) notify(`已匹配 ${picked.referenceIds.length} 道题库母题，正在全部 AI 改编…`);
    } else {
      startCompose({
        req: { kind: 'knowledge', points: opts.points, sources: [] },
        cardIds: [],
        sourceKeys: [],
        labels: [],
        params: baseParams,
        extra: opts.extra,
        view: viewBox(),
        bankRefs: { autoMatch: true },
      });
    }
    return;
  }

  const ac = signal ? undefined : new AbortController();
  const generated: Question[] = [];
  notify('正在基于题库母题 AI 全部改编入卷…');
  await generateStream(
    {
      idempotencyKey: uid('ik'),
      ...(picked.referenceIds.length
        ? { bank: { ids: picked.referenceIds, mode: 'style' as const } }
        : { compose: { kind: 'knowledge' as const, points: opts.points, sources: [] }, bankRefs: { autoMatch: true } }),
      params: { ...baseParams, extra: opts.extra },
    },
    signal ?? ac!.signal,
    (ev) => {
      if (ev.event === 'question') {
        const q = landQuestion(ev.data.question);
        generated.push(q);
        if (q.knowledgePoints.length) {
          void autoIngestKnowledge({ points: q.knowledgePoints, subject: opts.subject, grade: opts.grade, source: 'ai_generate' });
        }
      }
    },
  );
  if (generated.length) {
    await initPapers();
    if (!paperStore.get().paper) await createPaper();
    addDirectQuestions(generated, false);
    notify(`已将 ${generated.length} 道 AI 改编题加入试卷（待审核）`);
  }
}

/** 解析批量导入文本（支持 JSON bundle/array 或简易纯文本分段导入）。 */
export function parseBankImportText(
  raw: string,
  defaults: { subject: SubjectId; grade: string; type: QuestionType; difficulty: Difficulty; reviewed?: boolean },
): { items: BankQuestion[]; error?: string } {
  const text = raw.trim();
  if (!text) return { items: [], error: '请输入要导入的内容' };
  const now = Date.now();

  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text) as unknown;
      const arr = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as BankExportBundle).items)
          ? (parsed as BankExportBundle).items
          : [parsed];
      const items: BankQuestion[] = [];
      for (const it of arr) {
        if (!it || typeof it !== 'object') continue;
        const o = it as Record<string, unknown>;
        const qRaw = (o.question && typeof o.question === 'object' ? o.question : o) as Record<string, unknown>;
        const stem = typeof qRaw.stem === 'string' ? qRaw.stem.trim() : '';
        if (!stem) continue;
        const type = (QUESTION_TYPES.includes(qRaw.type as QuestionType) ? qRaw.type : QUESTION_TYPES.includes(o.type as QuestionType) ? o.type : defaults.type) as QuestionType;
        const options = Array.isArray(qRaw.options)
          ? qRaw.options
              .filter((x): x is { label: string; text: string } => !!x && typeof x === 'object' && typeof (x as { text?: unknown }).text === 'string')
              .slice(0, 6)
              .map((x, idx) => ({ label: String(x.label || String.fromCharCode(65 + idx)), text: String(x.text) }))
          : [];
        items.push({
          id: typeof o.id === 'string' && /^[\w-]{1,120}$/.test(o.id) ? o.id : uid('bk_'),
          origin: o.origin === 'ai' ? 'ai' : 'own',
          subject: subjectOf(typeof o.subject === 'string' ? o.subject : defaults.subject),
          grade: typeof o.grade === 'string' ? o.grade : defaults.grade,
          type,
          difficulty: (['基础', '中等', '提高'].includes(String(o.difficulty)) ? o.difficulty : defaults.difficulty) as Difficulty,
          reviewed: typeof o.reviewed === 'boolean' ? o.reviewed : !!defaults.reviewed,
          tags: Array.isArray(o.tags) ? o.tags.filter((t): t is string => typeof t === 'string').slice(0, 10) : [],
          source: { origin: 'import' },
          usageCount: 0,
          createdAt: now,
          updatedAt: now,
          question: {
            type,
            stem,
            options,
            answer: typeof qRaw.answer === 'string' ? qRaw.answer : '略',
            explanation: typeof qRaw.explanation === 'string' ? qRaw.explanation : '略',
            sourceRegionIds: [],
            checks: [],
            knowledgePoints: normalizeKnowledgePoints(qRaw.knowledgePoints, 4),
            needsFigure: !!qRaw.needsFigure,
          },
        });
      }
      if (!items.length) return { items: [], error: 'JSON 中未找到有效题目（需包含 stem 字段）' };
      return { items };
    } catch {
      return { items: [], error: 'JSON 格式解析失败' };
    }
  }

  // 简易文本格式：按 --- 或空行分块，支持 题干/答案/解析/知识点 前缀
  const blocks = text.split(/\n\s*---+\s*\n|\n{2,}/).map((b) => b.trim()).filter(Boolean);
  const items: BankQuestion[] = [];
  for (const blk of blocks) {
    const lines = blk.split('\n').map((l) => l.trim()).filter(Boolean);
    if (!lines.length) continue;
    let stem = '';
    let answer = '';
    let explanation = '';
    let kps: string[] = [];
    const options: { label: string; text: string }[] = [];
    for (const line of lines) {
      const opt = line.match(/^([A-F])[.．、\s]+(.+)$/);
      if (/^答案[:：]/.test(line)) answer = line.replace(/^答案[:：]\s*/, '').trim();
      else if (/^解析[:：]/.test(line)) explanation = line.replace(/^解析[:：]\s*/, '').trim();
      else if (/^知识点[:：]/.test(line)) kps = normalizeKnowledgePoints(line.replace(/^知识点[:：]\s*/, '').split(/[,，、;；]/), 4);
      else if (opt) options.push({ label: opt[1], text: opt[2].trim() });
      else stem = stem ? `${stem}\n${line}` : line;
    }
    if (!stem) continue;
    const type: QuestionType = options.length >= 3 ? (answer.length > 1 && /^[A-F]+$/i.test(answer) ? '多选' : '单选') : defaults.type;
    items.push({
      id: uid('bk_'),
      origin: 'own',
      subject: defaults.subject,
      grade: defaults.grade,
      type,
      difficulty: defaults.difficulty,
      reviewed: !!defaults.reviewed,
      tags: ['文本导入'],
      source: { origin: 'import' },
      usageCount: 0,
      createdAt: now,
      updatedAt: now,
      question: {
        type,
        stem,
        options,
        answer: answer || '略',
        explanation: explanation || '略',
        sourceRegionIds: [],
        checks: [],
        knowledgePoints: kps,
        needsFigure: false,
      },
    });
  }
  if (!items.length) return { items: [], error: '未能从文本中解析出题目' };
  return { items };
}

export function exportBankJson(items: BankQuestion[]) {
  const bundle: BankExportBundle = { schema: 1, exportedAt: Date.now(), items };
  const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
  void downloadBlob(blob, `weduboard-bank-${new Date().toISOString().slice(0, 10)}.json`);
}

/** 校验、缩放并转成白底 JPEG dataUrl（长边 ≤ 1600px，自动去 EXIF），供 AI 识别题目使用。 */
export async function prepareBankImage(file: File): Promise<{ dataUrl: string; width: number; height: number }> {
  if (file.size > MAX_FILE_BYTES) throw new ImageImportError(`图片过大（超过 ${Math.round(MAX_FILE_BYTES / 1024 / 1024)} MB）。`);
  const head = new Uint8Array(await file.slice(0, 512).arrayBuffer());
  if (!sniffKind(head)) throw new ImageImportError(describeUnsupported(file.name || '图片', file.type || '', head));

  const src = await decodeBlob(file);
  try {
    const rawW = 'width' in src ? src.width : 0;
    const rawH = 'height' in src ? src.height : 0;
    if (!rawW || !rawH) throw new ImageImportError('无法读取图片尺寸。');
    const maxSide = 1600;
    const scale = Math.min(1, maxSide / Math.max(rawW, rawH));
    const width = Math.max(1, Math.round(rawW * scale));
    const height = Math.max(1, Math.round(rawH * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new ImageImportError('浏览器不支持画布渲染。');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(src, 0, 0, width, height);
    return { dataUrl: canvas.toDataURL('image/jpeg', 0.88), width, height };
  } finally {
    if ('close' in src && typeof src.close === 'function') src.close();
  }
}
