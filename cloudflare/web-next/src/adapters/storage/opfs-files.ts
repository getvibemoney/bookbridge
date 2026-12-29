// Origin Private File System (OPFS) binary storage with cross-browser IndexedDB ArrayBuffer fallback.

import { STORES, idbDelete, idbGet, idbPut } from "./local-db";

const OPFS_DIR = "bookbridge-files";

interface StoredBinaryRecord {
  buffer: ArrayBuffer;
  type: string;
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
      let created = false;
      try {
        const handle = await dir.getFileHandle(key, { create: true });
        created = true;
        if (typeof handle.createWritable === "function") {
          const writable = await handle.createWritable();
          await writable.write(blob);
          await writable.close();
          this.resolvedKind = "opfs";
          await idbDelete(STORES.BLOBS, key).catch(() => {});
          return;
        }
      } catch {
        // Fallback to IDB ArrayBuffer when OPFS writable stream is unavailable or fails.
      }
      if (created) {
        await dir.removeEntry(key).catch(() => {});
      }
    }
    this.resolvedKind = "idb";
    const buffer = await blob.arrayBuffer();
    const record: StoredBinaryRecord = {
      buffer,
      type: blob.type || "application/octet-stream",
    };
    await idbPut(STORES.BLOBS, record, key);
  }

  async getFile(key: string): Promise<Blob | null> {
    let opfsBlob: Blob | null = null;
    const dir = await getOpfsRoot();
    if (dir) {
      try {
        const handle = await dir.getFileHandle(key, { create: false });
        opfsBlob = await handle.getFile();
        if (opfsBlob && opfsBlob.size > 0) return opfsBlob;
      } catch {
        // Try IDB fallback in case a file was written to IndexedDB.
      }
    }
    const stored = await idbGet<Blob | StoredBinaryRecord>(STORES.BLOBS, key);
    if (stored) {
      const idbBlob =
        stored instanceof Blob
          ? stored
          : stored.buffer
            ? new Blob([stored.buffer], { type: stored.type || "application/octet-stream" })
            : null;
      if (idbBlob && (idbBlob.size > 0 || !opfsBlob)) return idbBlob;
    }
    return opfsBlob;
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
