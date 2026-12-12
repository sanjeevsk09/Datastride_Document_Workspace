export type Role = 'admin' | 'editor' | 'viewer';
export type FileType = 'pdf' | 'csv' | 'txt';

export interface Me {
  id: string;
  username: string;
  name: string;
  role: Role;
}

export interface Permissions {
  canView: boolean;
  canUploadVersion: boolean;
  canShare: boolean;
  canGrantEdit: boolean;
  canDelete: boolean;
  canRestore: boolean;
  canPurge: boolean;
  canManageLinks: boolean;
}

export interface UserRef {
  id: string;
  name: string;
}

export interface DocItem {
  id: string;
  filename: string;
  type: FileType;
  trashed: boolean;
  tombstone: boolean;
  deletedAt: string | null;
  deletedBy: UserRef | null;
  permissions: Permissions;
  size?: number;
  owner?: UserRef;
  myAccess?: string;
  currentVersionNo?: number;
  createdAt?: string;
  updatedAt?: string;
  purgeAt?: string | null;
}

export interface Version {
  versionNo: number;
  originalName: string;
  size: number;
  createdAt: string;
  uploadedBy: UserRef;
  current: boolean;
}

export interface Grant {
  principalType: 'user' | 'group';
  principalId: string;
  name: string;
  role: Role | null;
  level: 'view' | 'edit';
}

export interface LinkInfo {
  id: string;
  createdAt: string;
  expiresAt: string;
  createdBy: UserRef;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public code?: string,
  ) {
    super(message);
  }
}

/** Fired when the server says the session is gone, so the app can return to the login page. */
export const UNAUTHORIZED_EVENT = 'api:unauthorized';

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !(init.body instanceof FormData)) headers.set('Content-Type', 'application/json');
  let res: Response;
  try {
    res = await fetch(`/api${path}`, { ...init, headers, credentials: 'same-origin' });
  } catch {
    throw new ApiError(0, 'Cannot reach the server. Check your connection and try again.', 'NETWORK');
  }
  if (res.status === 401 && !path.startsWith('/auth/login') && !path.startsWith('/public')) {
    window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
  }
  const text = await res.text();
  const body = text ? safeJson(text) : null;
  if (!res.ok) {
    const err = (body as { error?: { message?: string; code?: string } } | null)?.error;
    throw new ApiError(res.status, err?.message ?? `Request failed (${res.status})`, err?.code);
  }
  return body as T;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export const json = (method: string, body?: unknown): RequestInit => ({
  method,
  body: body === undefined ? undefined : JSON.stringify(body),
});

/** Upload with progress (fetch has no upload progress). */
export function uploadFile(path: string, file: File, onProgress?: (pct: number) => void): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api${path}`);
    xhr.withCredentials = true;
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && onProgress) onProgress(Math.round((e.loaded / e.total) * 100));
    };
    xhr.onload = () => {
      const body = safeJson(xhr.responseText) as { error?: { message?: string; code?: string } } | null;
      if (xhr.status >= 200 && xhr.status < 300) resolve(body);
      else {
        if (xhr.status === 401) window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
        reject(new ApiError(xhr.status, body?.error?.message ?? `Upload failed (${xhr.status})`, body?.error?.code));
      }
    };
    xhr.onerror = () => reject(new ApiError(0, 'Upload failed: cannot reach the server.', 'NETWORK'));
    const fd = new FormData();
    fd.append('file', file);
    xhr.send(fd);
  });
}

export const MAX_BYTES = 5 * 1024 * 1024;
export const ALLOWED_EXT = ['pdf', 'csv', 'txt'];

/** Client-side pre-check for fast feedback. The server re-validates everything. */
export function precheckFile(file: File): string | null {
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  if (!ALLOWED_EXT.includes(ext)) return `"${file.name}" is not supported. Only PDF, CSV and TXT files are allowed.`;
  if (file.size > MAX_BYTES) return `"${file.name}" is larger than the 5 MB limit.`;
  if (file.size === 0) return `"${file.name}" is empty.`;
  return null;
}

export function formatBytes(n?: number) {
  if (n === undefined) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

export function formatDate(s?: string | null) {
  if (!s) return '—';
  return new Date(s).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}
