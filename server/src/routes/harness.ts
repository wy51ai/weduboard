// 教研编排台（⌘K Orchestrator & Pedagogical Skills）HTTP + SSE 接口。
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { identify } from '../auth.js';
import { aiRouteTimeoutMs } from '../config.js';
import { ApiError } from '../errors.js';
import { runOrchestratorTask } from '../harness/orchestrator.js';
import { listMergedSkills } from '../harness/skills.js';
import type { HarnessStore } from '../harness/store.js';
import { cancelJob, createJob, emit, findByKey, finish, type JobEvent } from '../jobs.js';
import type { Repo } from '../storage/repo.js';
import { hitRate } from '../usage.js';
import { ensureModelConfigured, parseBody } from './common.js';
import { attachFastifySse, type SseSetup } from './sse.js';

const TERMINAL = new Set(['done', 'error']);

const orchestrateReqSchema = z.object({
  idempotencyKey: z.string().min(8).max(64).regex(/^[A-Za-z0-9_-]+$/),
  goal: z.string().min(2).max(500),
  skillId: z.string().max(80).optional(),
  boardId: z.string().max(120).optional(),
  subject: z.string().max(20).default('math'),
  grade: z.string().max(20).optional(),
  selectedCardIds: z.array(z.string().max(120)).max(20).optional(),
  autoFigure: z.boolean().optional(),
});

const customSkillSchema = z.object({
  id: z.string().max(80).optional(),
  name: z.string().min(1).max(50),
  subject: z.enum(['all', 'math', 'physics', 'chemistry']).optional().default('all'),
  description: z.string().max(120).optional().default(''),
  promptRules: z.string().min(2).max(600),
  requireFigure: z.boolean().optional().default(false),
});

export function prepareOrchestrateSse(
  req: { headers: Record<string, string | string[] | undefined> },
  rawBody: unknown,
  repo: Repo,
  store: HarnessStore,
): SseSetup {
  ensureModelConfigured('reasoning');
  const identity = identify(req);
  const body = parseBody(orchestrateReqSchema, rawBody);

  let job = findByKey(identity, 'orchestrate', body.idempotencyKey);
  if (!job) {
    hitRate(identity);
    job = createJob(identity, 'orchestrate', body.idempotencyKey);
    const runRec = store.createRun({
      id: job.id,
      kind: body.skillId ? 'skill' : 'orchestrate',
      skillId: body.skillId,
      goal: body.goal,
    });

    const jRef = job;
    const timer = setTimeout(() => cancelJob(jRef), aiRouteTimeoutMs());

    void (async () => {
      try {
        const proposal = await runOrchestratorTask({
          llmCtx: { identity, signal: jRef.controller.signal },
          req: body,
          repo,
          store,
          onStep: (stage, message) => {
            const step = { at: Date.now(), stage, message };
            store.appendRunStep(runRec.id, step);
            emit(jRef, 'step', step);
          },
        });

        // 转换前端友好的 HarnessProposal 结构
        const wireProposal =
          proposal.kind === 'paper_blueprint'
            ? {
                kind: 'paper_blueprint' as const,
                summary: proposal.summary,
                paperDraft: {
                  title: proposal.paperMeta?.title ?? '随堂小测',
                  subtitle: proposal.paperMeta?.subtitle ?? '',
                  durationMinutes: proposal.paperMeta?.durationMinutes ?? 45,
                  items: proposal.items.map((it) => ({
                    question: it.question,
                    autoFigure: it.autoFigure,
                    score: it.score ?? 10,
                    sourceLabel: it.sourceLabel ?? 'Harness',
                  })),
                },
                stats: proposal.stats,
              }
            : {
                kind: proposal.kind,
                summary: proposal.summary,
                questions: proposal.items.map((it) => ({
                  ...it.question,
                  ...(it.autoFigure ? { _autoFigure: it.autoFigure } : {}),
                })),
                stats: proposal.stats,
              };

        store.finishRun(runRec.id, 'done', { proposal: wireProposal, stats: proposal.stats });
        emit(jRef, 'proposal', wireProposal);
        emit(jRef, 'done', { jobId: jRef.id });
        finish(jRef, 'done');
      } catch (e) {
        const err =
          jRef.status === 'cancelled' || (e instanceof ApiError && e.code === 'JOB_CANCELLED')
            ? new ApiError('JOB_CANCELLED', '已取消教研编排任务。', 499)
            : e instanceof ApiError
              ? e
              : new ApiError('INTERNAL', e instanceof Error ? e.message : '任务执行失败。', 500);
        const status = err.code === 'JOB_CANCELLED' ? 'cancelled' : 'failed';
        store.finishRun(runRec.id, status, { stats: { error: err.message } });
        emit(jRef, 'error', err.toBody().error);
        finish(jRef, status);
      } finally {
        clearTimeout(timer);
      }
    })();
  }

  const activeJob = job;
  return (writer) => {
    const write = (e: JobEvent) => {
      writer.writeRaw(`event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`);
      if (TERMINAL.has(e.event)) writer.close();
    };
    const ping = setInterval(() => writer.writeRaw(': ping\n\n'), 15_000);
    writer.onClose(() => {
      clearInterval(ping);
      activeJob.listeners.delete(write);
      if (activeJob.listeners.size === 0 && activeJob.status === 'running') cancelJob(activeJob);
    });
    for (const e of activeJob.events) {
      write(e);
      if (writer.isClosed) return;
    }
    activeJob.listeners.add(write);
  };
}

export function registerHarness(app: FastifyInstance, repo: Repo, store: HarnessStore) {
  app.get<{ Querystring: { subject?: string } }>('/api/harness/catalog', async (req) => {
    identify(req);
    const subject = req.query.subject?.trim();
    return {
      skills: listMergedSkills(store, subject),
      recentRuns: store.listRecentRuns(10),
    };
  });

  app.put('/api/harness/skills', async (req) => {
    identify(req);
    const body = parseBody(customSkillSchema, req.body);
    const saved = store.upsertCustomSkill({
      id: body.id,
      name: body.name,
      subject: body.subject,
      description: body.description,
      spec: {
        promptRules: body.promptRules,
        requireFigure: body.requireFigure,
      },
    });
    return { ok: true, skill: saved };
  });

  app.delete<{ Params: { id: string } }>('/api/harness/skills/:id', async (req) => {
    identify(req);
    const ok = store.deleteCustomSkill(req.params.id);
    return { ok };
  });

  app.post('/api/harness/orchestrate', async (req, reply) => {
    const setup = prepareOrchestrateSse(req, req.body, repo, store);
    attachFastifySse(reply, setup);
  });
}
