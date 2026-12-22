// 凭据加解密（AES-256-GCM，Node 内置 node:crypto，零外部依赖）。
// 密钥链优先级：
// 1. 桌面端 / 外部密钥管理：通过 WEDUBOARD_MASTER_KEY 注入进程内存，主密钥不明文落盘；
// 2. 纯服务端 / 开发模式：在数据目录生成 0600 权限的本机主密钥文件 weduboard.secret；
// 3. 内存数据库测试（:memory:）：使用进程内临时随机密钥。
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

let ephemeralKey: Buffer | null = null;
let runtimeMasterKey: Buffer | null = null;
const cachedKeys = new Map<string, Buffer>();

/** 在无本地磁盘的云端环境（如 Cloudflare Durable Object）注入持久主密钥。 */
export function setRuntimeMasterKey(raw: string | Buffer | null) {
  if (!raw) {
    runtimeMasterKey = null;
    return;
  }
  runtimeMasterKey = typeof raw === 'string' ? derive32Bytes(raw) : raw;
}

function derive32Bytes(raw: string): Buffer {
  const trimmed = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  return createHash('sha256').update(trimmed, 'utf8').digest();
}

export function resolveMasterKey(dbPath?: string): Buffer {
  const envKey = process.env.WEDUBOARD_MASTER_KEY?.trim();
  if (envKey) return derive32Bytes(envKey);
  if (runtimeMasterKey) return runtimeMasterKey;

  if (!dbPath || dbPath === ':memory:' || dbPath === ':durable-object:') {
    if (!ephemeralKey) ephemeralKey = randomBytes(32);
    return ephemeralKey;
  }

  const secretPath = join(dirname(dbPath), 'weduboard.secret');
  const hit = cachedKeys.get(secretPath);
  if (hit) return hit;

  if (existsSync(secretPath)) {
    const raw = readFileSync(secretPath, 'utf8').trim();
    if (raw) {
      const k = derive32Bytes(raw);
      cachedKeys.set(secretPath, k);
      return k;
    }
  }

  mkdirSync(dirname(secretPath), { recursive: true });
  const generated = randomBytes(32).toString('hex');
  writeFileSync(secretPath, generated, { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(secretPath, 0o600);
  } catch {
    /* Windows 忽略 POSIX 权限 */
  }
  const k = Buffer.from(generated, 'hex');
  cachedKeys.set(secretPath, k);
  return k;
}

export function encryptSecret(plain: string, key: Buffer): string {
  if (!plain) return '';
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${enc.toString('base64')}`;
}

export function decryptSecret(cipherText: string, key: Buffer): string {
  if (!cipherText) return '';
  const parts = cipherText.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('凭据密文格式不受支持');
  }
  const iv = Buffer.from(parts[1], 'base64');
  const tag = Buffer.from(parts[2], 'base64');
  const data = Buffer.from(parts[3], 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

export function maskApiKey(plain: string, allowEmpty = false): string {
  const v = plain.trim();
  if (!v) return allowEmpty ? '无需密钥（本地服务）' : '';
  if (v.length <= 8) return `${v.slice(0, 2)}••••`;
  const prefix = v.slice(0, Math.min(5, v.indexOf('-') > 0 ? v.indexOf('-') + 1 : 4));
  return `${prefix}••••${v.slice(-4)}`;
}
