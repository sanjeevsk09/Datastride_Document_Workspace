import path from 'path';
import crypto from 'crypto';
import multer from 'multer';
import { config } from './config';
import { storage } from './storage';
import { badRequest } from './errors';

/**
 * Multipart parser. Files stream straight to a temp directory under a random name (never the
 * client's filename). Size is capped while streaming, so a 5 GB upload is cut off at 5 MB.
 * Mounted only AFTER authentication + authorization, so unauthorised callers cannot fill the disk.
 */
export const uploadSingle = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, storage().tmpDir()),
    filename: (_req, _file, cb) => cb(null, `${crypto.randomUUID()}.part`),
  }),
  limits: { fileSize: config.maxFileBytes, files: 1, fields: 10 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!['.pdf', '.csv', '.txt'].includes(ext)) {
      cb(badRequest(`"${file.originalname}" is not a supported file type. Only PDF, CSV and TXT files up to 5 MB are allowed.`, 'UNSUPPORTED_TYPE'));
      return;
    }
    cb(null, true);
  },
}).single('file');
