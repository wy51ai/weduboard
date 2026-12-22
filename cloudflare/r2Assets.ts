// 可选 Cloudflare R2 图片二进制存储适配层。
// 按工作区前缀隔离对象键（tenants/<tenant>/assets/<id>），支持单删与清空。
import type { AssetBlobStore } from '../server/src/storage/dbInterface.js';

export class R2AssetBlobStore implements AssetBlobStore {
  private readonly prefix: string;

  constructor(
    private readonly bucket: R2Bucket,
    tenantId = 'default',
  ) {
    const safeTenant = tenantId.replace(/[^a-zA-Z0-9_-]/g, '_') || 'default';
    this.prefix = `tenants/${safeTenant}/assets/`;
  }

  private keyOf(id: string): string {
    return `${this.prefix}${id}`;
  }

  async get(id: string): Promise<Uint8Array | null> {
    const obj = await this.bucket.get(this.keyOf(id));
    if (!obj) return null;
    const buf = await obj.arrayBuffer();
    return new Uint8Array(buf);
  }

  async put(id: string, data: Uint8Array, mime: string): Promise<void> {
    await this.bucket.put(this.keyOf(id), data, {
      httpMetadata: {
        contentType: mime,
        cacheControl: 'private, max-age=31536000, immutable',
      },
    });
  }

  async delete(id: string): Promise<void> {
    await this.bucket.delete(this.keyOf(id));
  }

  async deleteAll(): Promise<void> {
    let cursor: string | undefined;
    do {
      const listed = await this.bucket.list({ prefix: this.prefix, cursor, limit: 500 });
      if (listed.objects.length > 0) {
        await this.bucket.delete(listed.objects.map((o) => o.key));
      }
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
  }
}
