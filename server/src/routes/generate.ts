import type { FastifyInstance } from 'fastify';
import { identify } from '../auth.js';
import { aiRouteTimeoutMs } from '../config.js';
import { ApiError } from '../errors.js';
import { generateVerifiedQuestion } from '../harness/questionLoop.js';
import { HarnessStore } from '../harness/store.js';
import { cancelJob, createJob, emit, findByKey, finish, type Job, type JobEvent } from '../jobs.js';
import { type BankRefPromptItem } from '../prompts.js';
import { generateRequestSchema, type GenerateRequest } from '../schemas.js';
import { subjectOf } from '../shared/subjects.js';
import { hitRate } from '../usage.js';
import { resolveTypePlan } from '../shared/typeMix.js';
import type { BankQuestionRecord, Repo } from '../storage/repo.js';
import { checkImageSize, ensureModelConfigured, parseBody } from './common.js';
import { attachFastifySse, type SseSetup } from './sse.js';

const TERMINAL = new Set(['done', 'error']);

function toBankPromptItem(r: BankQuestionRecord): BankRefPromptItem {
  const q = r.question as {
    stem?: unknown;
    options?: { label?: unknown; text?: unknown }[];
    knowledgePoints?: unknown;
    figure?: { image?: { ai?: { summary?: unknown } } };
  };
  const figSummary = typeof q.figure?.image?.ai?.summary === 'string' ? q.figure.image.ai.summary : undefined;
  return {
    type: r.type,
    difficulty: r.difficulty,
    grade: r.grade,
    stem: String(q.stem ?? '').slice(0, 2000),
    options: Array.isArray(q.options) ? q.options.slice(0, 6).map((o) => ({ label: String(o.label ?? ''), text: String(o.text ?? '').slice(0, 400) })) : [],
    knowledgePoints: Array.isArray(q.knowledgePoints) ? q.knowledgePoints.map(String).slice(0, 6) : [],
    ...(figSummary ? { figureSummary: figSummary.slice(0, 500) } : {}),
  };
}

async function runGenerate(job: Job, body: GenerateRequest, repo?: Repo) {
  const ctx = { identity: job.identity, signal: job.controller.signal };
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    cancelJob(job);
  }, aiRouteTimeoutMs());
  const total = body.params.count;
  // 多题型：每题的期望题型（优先按精确 typeMix 展开，兼容旧 types 轮转）
  const plan = resolveTypePlan(body.params, total);
  const avoid = [...(body.avoidStems ?? [])];
  const knownIds = new Set((body.confirmed?.regions ?? []).map((r) => r.id));
  let produced = 0;
  let totalRepaired = 0;
  let totalFigured = 0;

  const hasHarness = Boolean(
    repo?.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'teaching_contexts'").get(),
  );
  const hStore = hasHarness && repo ? new HarnessStore(repo) : null;
  const teachingCtx = hStore ? hStore.getActiveTeachingContext(subjectOf(body.params.subject)) : null;
  const runRec = hStore
    ? hStore.createRun({
        id: job.id,
        kind: 'generate',
        goal: `${body.params.subject} · ${body.params.difficulty} × ${total}${teachingCtx ? `（护栏：${teachingCtx.name}）` : ''}`,
      })
    : null;

  try {
    let bankSources: BankRefPromptItem[] = [];
    let bankRefs: BankRefPromptItem[] = [];

    if (body.bank) {
      const records = repo?.getBankQuestionsByIds(body.bank.ids) ?? [];
      if (!records.length) throw new ApiError('BAD_REQUEST', '选中的题库题目不存在或已被删除。', 400);
      bankSources = records.map(toBankPromptItem);
      repo?.bumpBankUsage(records.map((r) => r.id));
      for (const s of bankSources) avoid.push(s.stem.slice(0, 300));
      emit(job, 'progress', { stage: 'generating', index: 0, total, message: `已载入 ${bankSources.length} 道题库母题…` });
    } else if (repo) {
      const pts = body.compose?.points ?? body.confirmed?.topics ?? body.branch?.question.knowledgePoints ?? [];
      const records = body.bankRefs?.ids?.length
        ? repo.getBankQuestionsByIds(body.bankRefs.ids)
        : (body.bankRefs?.autoMatch ?? pts.length > 0)
          ? repo.findBankReferences({
              subject: body.params.subject,
              grade: body.params.grade,
              points: pts,
              type: plan[0] ?? body.params.type,
              difficulty: body.params.difficulty,
              limit: 2,
            })
          : [];
      if (records.length) {
        bankRefs = records.map(toBankPromptItem);
        for (const s of bankRefs) avoid.push(s.stem.slice(0, 300));
      }
    }

    for (let i = 0; i < total; i++) {
      const guardPrefix = teachingCtx && i === 0 ? `已挂载「${teachingCtx.name}」护栏，` : '';
      const refPrefix = bankRefs.length && i === 0 ? `匹配 ${bankRefs.length} 道题库母题参考，` : '';
      emit(job, 'progress', { stage: 'generating', index: i, total, message: `${guardPrefix}${refPrefix}正在生成第 ${i + 1}/${total} 题…` });

      let loopRes;
      try {
        loopRes = await generateVerifiedQuestion({
          llmCtx: ctx,
          body,
          index: i,
          total,
          expectedType: plan[i] ?? body.params.type,
          avoidStems: avoid,
          bankSources,
          bankRefs,
          teachingCtx,
          harnessStore: hStore,
          onProgress: (stage, message) => {
            emit(job, 'progress', { stage, index: i, total, message });
            if (runRec && (stage === 'repairing' || stage === 'figuring')) {
              hStore?.appendRunStep(runRec.id, { stage, message });
            }
          },
        });
      } catch (e) {
        if (e instanceof ApiError && e.code === 'SCHEMA_INVALID') {
          emit(job, 'warning', { index: i, message: `第 ${i + 1} 题两次输出都不符合结构要求，已丢弃。` });
          continue;
        }
        throw e;
      }

      const q = loopRes.question;
      totalRepaired += loopRes.repairedRounds;
      if (loopRes.autoFigure) totalFigured++;

      const question = {
        ...q,
        sourceRegionIds: q.sourceRegionIds.filter((id) => knownIds.has(id)),
      };
      emit(job, 'question', {
        index: i,
        question,
        ...(loopRes.autoFigure ? { autoFigure: loopRes.autoFigure } : {}),
      });
      produced++;
      avoid.push(q.stem.slice(0, 300));
    }
    if (produced === 0) throw new ApiError('SCHEMA_INVALID', '未能生成符合结构要求的题目，请调整参数或重试。', 502);
    emit(job, 'done', { count: produced, repaired: totalRepaired, figured: totalFigured });
    finish(job, 'done');
    if (runRec) {
      hStore?.finishRun(runRec.id, 'done', {
        stats: { produced, repairedCount: totalRepaired, figuredCount: totalFigured },
      });
    }
  } catch (e) {
    let err: ApiError;
    if (timedOut) err = new ApiError('JOB_TIMEOUT', `出题任务超时（>${Math.round(aiRouteTimeoutMs() / 1000)} 秒，WEDUBOARD_JOB_TIMEOUT_MS），已保留已生成的题目。`, 504);
    else if (job.status === 'cancelled' || (e instanceof ApiError && e.code === 'JOB_CANCELLED')) err = new ApiError('JOB_CANCELLED', '已取消出题。', 499);
    else if (e instanceof ApiError) err = e;
    else err = new ApiError('INTERNAL', '出题时发生内部错误。', 500);
    emit(job, 'error', err.toBody().error);
    const finalStatus = err.code === 'JOB_CANCELLED' ? 'cancelled' : 'failed';
    finish(job, finalStatus);
    if (runRec) {
      hStore?.finishRun(runRec.id, finalStatus, { stats: { produced, error: err.message } });
    }
  } finally {
    clearTimeout(timer);
  }
}

export function prepareGenerateSse(
  req: { headers: Record<string, string | string[] | undefined> },
  rawBody: unknown,
  repo?: Repo,
): SseSetup {
  ensureModelConfigured('reasoning');
  const identity = identify(req);
  const body = parseBody(generateRequestSchema, rawBody);
  checkImageSize(body.image);

  let job = findByKey(identity, 'generate', body.idempotencyKey);
  if (job && (job.status === 'cancelled' || job.status === 'failed'))
    throw new ApiError('JOB_CANCELLED', '该出题请求已结束，请重新点击生成。', 409);
  if (!job) {
    hitRate(identity);
    job = createJob(identity, 'generate', body.idempotencyKey);
    emit(job, 'job', { jobId: job.id });
    void runGenerate(job, body, repo);
  }
  const j = job;

  // SSE：重放已有事件，再订阅后续事件
  return (writer) => {
    const write = (e: JobEvent) => {
      writer.writeRaw(`event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`);
      if (TERMINAL.has(e.event)) writer.close();
    };
    const ping = setInterval(() => writer.writeRaw(': ping\n\n'), 15_000);
    writer.onClose(() => {
      clearInterval(ping);
      j.listeners.delete(write);
      // 无人再收听时立即停止计费侧调用
      if (j.listeners.size === 0 && j.status === 'running') cancelJob(j);
    });
    for (const e of j.events) {
      write(e);
      if (writer.isClosed) return;
    }
    j.listeners.add(write);
  };
}

export function registerGenerate(app: FastifyInstance, repo?: Repo) {
  app.post('/api/generate', async (req, reply) => {
    const setup = prepareGenerateSse(req, req.body, repo);
    attachFastifySse(reply, setup);
  });
}
