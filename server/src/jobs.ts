// 任务注册表：取消（AbortController）与幂等去重（同一幂等键不重复调用模型）。
// 只存在内存中，保存事件用于重放；不落盘。
import { randomBytes } from 'node:crypto';

export type JobStatus = 'running' | 'done' | 'failed' | 'cancelled';

export interface JobEvent {
  event: string;
  data: unknown;
}

export interface Job {
  id: string;
  kind: 'recognize' | 'generate' | 'figure' | 'bank_extract' | 'orchestrate';
  identity: string;
  key: string;
  status: JobStatus;
  controller: AbortController;
  events: JobEvent[];
  listeners: Set<(e: JobEvent) => void>;
  createdAt: number;
  result?: unknown;
}

const TTL = 30 * 60_000;
const SWEEP_INTERVAL = 60_000;
const byId = new Map<string, Job>();
const byKey = new Map<string, Job>();
let lastSweepAt = 0;

function maybeSweep() {
  const now = Date.now();
  if (now - lastSweepAt < SWEEP_INTERVAL) return;
  lastSweepAt = now;
  for (const [id, j] of byId) {
    if (j.status !== 'running' && now - j.createdAt > TTL) {
      byId.delete(id);
      byKey.delete(`${j.identity}:${j.kind}:${j.key}`);
    }
  }
}

export function findByKey(identity: string, kind: Job['kind'], key: string) {
  maybeSweep();
  return byKey.get(`${identity}:${kind}:${key}`);
}

export function createJob(identity: string, kind: Job['kind'], key: string, id?: string): Job {
  maybeSweep();
  const job: Job = {
    id: id ?? `job_${randomBytes(8).toString('hex')}`,
    kind,
    identity,
    key,
    status: 'running',
    controller: new AbortController(),
    events: [],
    listeners: new Set(),
    createdAt: Date.now(),
  };
  byId.set(job.id, job);
  byKey.set(`${identity}:${kind}:${key}`, job);
  return job;
}

export function getJob(id: string) {
  maybeSweep();
  return byId.get(id);
}

export function emit(job: Job, event: string, data: unknown) {
  const e = { event, data };
  job.events.push(e);
  for (const l of job.listeners) l(e);
}

export function finish(job: Job, status: Exclude<JobStatus, 'running'>) {
  if (job.status === 'running') job.status = status;
}

export function cancelJob(job: Job) {
  if (job.status === 'running') {
    job.status = 'cancelled';
    job.controller.abort();
  }
}
