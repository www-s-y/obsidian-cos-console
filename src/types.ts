export const PROTOCOL = 1 as const;
export const MAX_FILE_SIZE = 100 * 1024 * 1024;
export const EXPORT_FOLDER = 'COS 本地导出';

export interface Connection {
  bucket: string;
  region: string;
  prefix: string;
  vaultId: string;
  secretId: string;
  secretRef: string;
}

export interface Settings extends Connection {
  enabled: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  bucket: '', region: 'ap-shanghai', prefix: 'obsidian', vaultId: '',
  secretId: '', secretRef: '', enabled: false,
};

export interface Revision {
  id: string;
  entityId: string;
  parents: string[];
  kind: 'file' | 'folder';
  path: string;
  deleted: boolean;
  hash: string | null;
  size: number;
  author: string;
  createdAt: string;
  supersedes?: string[];
}

export interface Journal {
  schema: typeof PROTOCOL;
  deviceId: string;
  sequence: number;
  revision: Revision;
}

export interface Device {
  schema: typeof PROTOCOL;
  id: string;
  name: string;
  createdAt: string;
}

export interface Baseline {
  entityId: string;
  revisionId: string;
  path: string;
  kind: 'file' | 'folder';
  hash: string | null;
  size: number;
  mtime: number;
}

export interface FileEntry {
  path: string;
  kind: 'file' | 'folder';
  size: number;
  mtime: number;
}

export interface ApplyJob {
  entityId: string;
  revisionId: string;
  previous: Baseline | null;
}

export interface StageItem {
  revision: Revision;
  bytes?: Uint8Array;
  baseline?: Baseline;
  applyPrevious?: Baseline;
}

export interface ObjectEntry { key: string; size: number }
export interface ObjectPage { entries: ObjectEntry[]; next?: string }

export interface ObjectStorage {
  get(key: string): Promise<Uint8Array | null>;
  put(key: string, data: Uint8Array): Promise<void>;
  head(key: string): Promise<{ size: number } | null>;
  list(prefix: string, marker?: string): Promise<ObjectPage>;
}

export interface LocalVault {
  list(): Promise<FileEntry[]>;
  stat(path: string): Promise<FileEntry | null>;
  read(path: string): Promise<Uint8Array>;
  mkdir(path: string): Promise<void>;
  move(from: string, to: string, expectedHash: string | null, kind: 'file' | 'folder'): Promise<void>;
  write(path: string, data: Uint8Array, expectedHash: string | null): Promise<void>;
  remove(path: string, expectedHash: string | null, kind: 'file' | 'folder'): Promise<void>;
}

export interface Issue { key: string; message: string; path?: string }
export interface Conflict {
  key: string;
  entityIds: string[];
  revisions: Revision[];
  reason: string;
}

export interface SyncStatus {
  phase: string;
  pendingUploads: number;
  pendingDownloads: number;
  progress?: { current: number; total: number };
  conflicts: number;
  issues: Issue[];
  lastSuccess?: string;
  error?: string;
  busy: boolean;
}

export interface Trace {
  time: string;
  event: string;
  detail?: string;
}
