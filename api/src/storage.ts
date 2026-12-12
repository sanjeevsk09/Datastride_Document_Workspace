import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { config } from './config';

/**
 * Blob storage abstraction. Only this module touches the filesystem layout, so swapping in an
 * S3-compatible implementation would not change any route.
 *
 * Keys are random UUIDs — never derived from user input — so path traversal is impossible.
 */
export interface BlobStorage {
  /** Directory multer writes in-flight uploads to. */
  tmpDir(): string;
  /** Moves a fully-received temp file into permanent storage and returns its key. */
  commitFromTemp(tempPath: string): Promise<string>;
  open(key: string): fs.ReadStream;
  remove(key: string): Promise<void>;
  listKeys(): Promise<{ key: string; modifiedAt: Date }[]>;
}

const KEY_RE = /^[0-9a-f-]{36}$/;

export class LocalDiskStorage implements BlobStorage {
  private objectsDir: string;
  private tempDir: string;

  constructor(root: string) {
    this.objectsDir = path.join(root, 'objects');
    this.tempDir = path.join(root, 'tmp');
    fs.mkdirSync(this.objectsDir, { recursive: true });
    fs.mkdirSync(this.tempDir, { recursive: true });
  }

  tmpDir() {
    return this.tempDir;
  }

  private pathFor(key: string) {
    if (!KEY_RE.test(key)) throw new Error('Invalid storage key');
    return path.join(this.objectsDir, key);
  }

  async commitFromTemp(tempPath: string): Promise<string> {
    const key = crypto.randomUUID();
    // Same filesystem => rename is atomic: the object either fully exists or not at all.
    await fsp.rename(tempPath, this.pathFor(key));
    return key;
  }

  open(key: string) {
    return fs.createReadStream(this.pathFor(key));
  }

  async remove(key: string) {
    await fsp.rm(this.pathFor(key), { force: true });
  }

  async listKeys() {
    const names = await fsp.readdir(this.objectsDir);
    const out: { key: string; modifiedAt: Date }[] = [];
    for (const name of names) {
      if (!KEY_RE.test(name)) continue;
      const st = await fsp.stat(path.join(this.objectsDir, name));
      out.push({ key: name, modifiedAt: st.mtime });
    }
    return out;
  }
}

let instance: BlobStorage | null = null;
export function storage(): BlobStorage {
  if (!instance) instance = new LocalDiskStorage(config.storageDir);
  return instance;
}
export function setStorage(s: BlobStorage) {
  instance = s;
}
