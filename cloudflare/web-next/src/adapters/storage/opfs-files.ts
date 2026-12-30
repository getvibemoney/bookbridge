// Origin Private File System (OPFS) binary storage with cross-browser IndexedDB ArrayBuffer fallback.

import { STORES, idbDelete, idbGet, idbPut } from "./local-db";

const OPFS_DIR = "bookbridge-files";

interface StoredBinaryRecord {
  buffer: ArrayBuffer;
  type: string;
  current?: true;
}

async function getOpfsRoot(): Promise<FileSystemDirectoryHandle | null> {
  try {
    if (typeof navigator === "undefined" || !navigator.storage?.getDirectory) return null;
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle(OPFS_DIR, { create: true });
  } catch {
    return null;
  }
}

export class OpfsFileStore {
  private resolvedKind: "opfs" | "idb" | null = null;

  async storageKind(): Promise<"opfs" | "idb"> {
    if (this.resolvedKind) return this.resolvedKind;
    const dir = await getOpfsRoot();
    this.resolvedKind = dir ? "opfs" : "idb";
    return this.resolvedKind;
  }

  async putFile(key: string, blob: Blob): Promise<void> {
    const dir = await getOpfsRoot();
    if (dir) {
      let writable: FileSystemWritableFileStream | undefined;
      try {
        const handle = await dir.getFileHandle(key, { create: true });
        if (typeof handle.createWritable === "function") {
          writable = await handle.createWritable();
          await writable.write(blob);
          await writable.close();
          this.resolvedKind = "opfs";
        }
      } catch {
        // OPFS commits on close. Leave the previous bytes untouched on any failure.
        await writable?.abort?.().catch(() => {});
        writable = undefined;
      }
      if (writable) {
        await idbDelete(STORES.BLOBS, key);
        return;
      }
    }
    const record: StoredBinaryRecord = {
      buffer: await blob.arrayBuffer(),
      type: blob.type || "application/octet-stream",
      current: true,
    };
    // Commit before retiring the old file. An interrupted cleanup must not shadow this replacement.
    await idbPut(STORES.BLOBS, record, key);
    this.resolvedKind = "idb";
    await dir?.removeEntry(key).catch(() => {});
  }

  async getFile(key: string): Promise<Blob | null> {
    const dir = await getOpfsRoot();
    let opfsBlob: Blob | null = null;
    if (dir) {
      try {
        const handle = await dir.getFileHandle(key, { create: false });
        opfsBlob = await handle.getFile();
      } catch {
        // OPFS is missing or temporarily unavailable.
      }
    }
    const stored = await idbGet<Blob | StoredBinaryRecord>(STORES.BLOBS, key).catch(error => {
      if (opfsBlob?.size) return undefined;
      throw error;
    });
    // Legacy records had no owner flag and gave priority to nonempty OPFS files.
    if (stored && !(stored instanceof Blob) && stored.current && stored.buffer.byteLength) {
      return new Blob([stored.buffer], { type: stored.type });
    }
    if (opfsBlob?.size || !stored) return opfsBlob;
    return stored instanceof Blob ? stored : new Blob([stored.buffer], { type: stored.type });
  }

  async deleteFile(key: string): Promise<void> {
    const dir = await getOpfsRoot();
    if (dir) {
      try {
        await dir.removeEntry(key);
      } catch (err) {
        if ((err as { name?: string })?.name !== "NotFoundError") {
          throw err;
        }
      }
    }
    await idbDelete(STORES.BLOBS, key);
  }

  async estimateUsage(): Promise<{ kind: "opfs" | "idb"; usedBytes: number; quotaBytes: number }> {
    const kind = await this.storageKind();
    try {
      if (navigator.storage?.estimate) {
        const est = await navigator.storage.estimate();
        return {
          kind,
          usedBytes: est.usage ?? 0,
          quotaBytes: est.quota ?? 512 * 1024 * 1024,
        };
      }
    } catch {
      // Ignore storage estimate failure.
    }
    return { kind, usedBytes: 0, quotaBytes: 512 * 1024 * 1024 };
  }
}

export const opfsFiles = new OpfsFileStore();
