export interface BookLocation {
  type: "epub_cfi" | "pdf_page" | string;
  value: string | number;
}

export interface BookRecord {
  id: string;
  sha256: string;
  title: string;
  author: string;
  name: string;
  format: string;
  pages: number | null;
  characters: number | null;
  added: number; // unix seconds
  opened: number; // unix seconds
  position: number;
  progress: number; // 0..1
  location: BookLocation | null;
  trashed: boolean;
  origin: "source" | "output" | string;
  workKey?: string;
  outputs?: Array<{ id: string; format: string; mode?: string }>;
  sizeBytes?: number;
  uploaded?: boolean;
  hasCover?: boolean;
}

export interface ShelfRecord {
  id: string;
  name: string;
  description: string;
  position: number;
  bookIds: string[];
  count: number;
}

export interface BookEditionGroup {
  key: string;
  primary: BookRecord;
  editions: BookRecord[];
}

export interface AppearanceState {
  values: Record<string, unknown>;
  overrides: Record<string, unknown>;
  tokens: Record<string, Record<string, string>>;
}

export interface AiConfigState {
  provider: "workers_ai" | "openai_compatible";
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  sourceLang: string;
  targetLang: string;
  languages: Record<string, string>;
}

export interface StorageUsage {
  kind: "opfs" | "idb" | "cloud";
  usedBytes: number;
  quotaBytes: number;
  label: string;
}

export interface ApiRequestOptions {
  method?: string;
  contentType?: string;
  keepalive?: boolean;
}

export interface StorageAdapter {
  readonly mode: "local" | "cloud";
  listBooks(opts?: { trash?: boolean; query?: string }): Promise<BookRecord[]>;
  getBook(id: string): Promise<BookRecord | null>;
  addFile(file: File, opts?: { title?: string; author?: string; coverUrl?: string }): Promise<BookRecord>;
  updateDetails(id: string, title: string, author: string): Promise<BookRecord>;
  setTrashed(id: string, trashed: boolean): Promise<BookRecord>;
  deletePermanently(id: string): Promise<void>;
  getOriginalBlob(id: string): Promise<Blob | null>;
  getCoverBlob?(id: string): Promise<Blob | null>;
  saveCover?(id: string, blob: Blob): Promise<boolean>;
  ensureReadable(book: BookRecord): Promise<boolean>;
  savePosition(id: string, page: number, pages?: number): Promise<void>;
  saveProgress(id: string, progress: number): Promise<void>;
  getAppearance(): Promise<AppearanceState>;
  saveAppearance(overrides: Record<string, unknown>): Promise<AppearanceState>;
  getAiConfig(): Promise<AiConfigState>;
  saveAiConfig(payload: {
    provider: "workers_ai" | "openai_compatible";
    baseUrl: string;
    model: string;
    sourceLang: string;
    targetLang: string;
    apiKey?: string;
  }): Promise<AiConfigState>;
  probeTranslation(payload: {
    text: string;
    source?: string;
    target?: string;
  }): Promise<{ translation: string; model: string; seconds: number }>;
  getStorageUsage(): Promise<StorageUsage>;
  apiJson<T = unknown>(path: string, body?: unknown, opts?: ApiRequestOptions): Promise<T>;
  handleApiRequest?(pathWithQuery: string, init?: RequestInit): Promise<Response>;
}
