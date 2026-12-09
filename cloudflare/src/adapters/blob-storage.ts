// Platform-agnostic BlobStorageAdapter port & Cloudflare R2 implementation.
// Compatible with R2, S3-compatible buckets, and local filesystem directories on VPS.

export interface BlobHead {
  size: number;
  contentType?: string;
}

export interface BlobObject extends BlobHead {
  body: ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
}

export interface BlobListResult {
  keys: string[];
  truncated: boolean;
  cursor?: string;
}

export interface BlobStorageAdapter {
  head(key: string): Promise<BlobHead | null>;
  get(key: string, opts?: { range?: { offset: number; length: number } }): Promise<BlobObject | null>;
  put(
    key: string,
    body: ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array | string,
    opts?: { contentType?: string; sha256?: string },
  ): Promise<void>;
  delete(key: string | string[]): Promise<void>;
  list(opts: { prefix: string; cursor?: string; limit?: number }): Promise<BlobListResult>;
}

export function createR2BlobAdapter(bucket: R2Bucket): BlobStorageAdapter {
  return {
    async head(key: string) {
      const obj = await bucket.head(key);
      if (!obj) return null;
      return { size: obj.size, contentType: obj.httpMetadata?.contentType };
    },
    async get(key: string, opts?: { range?: { offset: number; length: number } }) {
      const obj = opts?.range ? await bucket.get(key, { range: opts.range }) : await bucket.get(key);
      if (!obj) return null;
      return {
        size: obj.size,
        contentType: obj.httpMetadata?.contentType,
        body: obj.body,
        text: () => obj.text(),
      };
    },
    async put(key, body, opts) {
      await bucket.put(key, body, {
        ...(opts?.sha256 ? { sha256: opts.sha256 } : {}),
        ...(opts?.contentType ? { httpMetadata: { contentType: opts.contentType } } : {}),
      });
    },
    async delete(key) {
      await bucket.delete(key);
    },
    async list(opts) {
      const res = await bucket.list({ prefix: opts.prefix, cursor: opts.cursor, limit: opts.limit });
      return {
        keys: res.objects.map((o) => o.key),
        truncated: res.truncated,
        cursor: res.truncated ? res.cursor : undefined,
      };
    },
  };
}
