import fsp from 'fs/promises';
import path from 'path';
import { FileType } from './models';
import { badRequest } from './errors';

export const MIME: Record<FileType, string> = {
  pdf: 'application/pdf',
  csv: 'text/csv',
  txt: 'text/plain',
};

const REJECT_MSG = 'Only PDF, CSV and TXT files up to 5 MB are allowed.';

/**
 * Decide the file type from the extension AND check the content agrees with it.
 * The browser-supplied MIME type is ignored: it is trivially spoofed.
 */
export async function detectFileType(originalName: string, filePath: string): Promise<FileType> {
  const ext = path.extname(originalName).toLowerCase().replace('.', '');
  if (ext !== 'pdf' && ext !== 'csv' && ext !== 'txt') {
    throw badRequest(`"${originalName}" is not a supported file type. ${REJECT_MSG}`, 'UNSUPPORTED_TYPE');
  }
  const fh = await fsp.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(8192);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const head = buf.subarray(0, bytesRead);
    if (bytesRead === 0) throw badRequest('The file is empty.', 'EMPTY_FILE');
    if (ext === 'pdf') {
      if (head.subarray(0, 5).toString('latin1') !== '%PDF-') {
        throw badRequest(`"${originalName}" does not look like a real PDF file.`, 'CONTENT_MISMATCH');
      }
    } else if (head.includes(0)) {
      // NUL bytes => binary content renamed to .csv/.txt
      throw badRequest(`"${originalName}" is not a plain text file.`, 'CONTENT_MISMATCH');
    }
  } finally {
    await fh.close();
  }
  return ext;
}

/** Strip path components and control characters from a client-supplied filename. */
export function safeFilename(name: string): string {
  const base = path.basename(name.replace(/\\/g, '/'));
  const cleaned = base.replace(/[\u0000-\u001f\u007f"<>|]/g, '').trim();
  return (cleaned || 'file').slice(0, 200);
}
