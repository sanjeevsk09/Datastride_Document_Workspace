import express, { NextFunction, Request, Response } from 'express';
import cookieParser from 'cookie-parser';
import multer from 'multer';
import mongoose from 'mongoose';
import { HttpError } from './errors';
import { authenticate } from './auth';
import { authRouter } from './routes/authRoutes';
import { documentRouter } from './routes/documentRoutes';
import { adminRouter } from './routes/adminRoutes';
import { directoryRouter } from './routes/directoryRoutes';
import { publicRouter } from './routes/publicRoutes';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '100kb' }));
  app.use(cookieParser());
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    // Temporary-link tokens live in the URL: never leak them through the Referer header.
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  app.get('/api/health', (_req, res) => res.json({ ok: true, db: mongoose.connection.readyState === 1 }));

  // ---- Unauthenticated surface: login/logout/me and temporary links. Nothing else.
  app.use('/api/auth', authRouter);
  app.use('/api/public', publicRouter);

  // ---- Everything mounted on `secured` passes `authenticate` first. New routers go here,
  // so a route cannot be added without authentication; document routes additionally obtain
  // documents only through loadDocForActor() (authz/docAccess.ts).
  const secured = express.Router();
  secured.use(authenticate);
  secured.use('/documents', documentRouter);
  secured.use('/directory', directoryRouter);
  secured.use('/admin', adminRouter);
  app.use('/api', secured);

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Not found' } });
  });

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      return res.status(err.status).json({ error: { code: err.code ?? 'ERROR', message: err.message } });
    }
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ error: { code: 'FILE_TOO_LARGE', message: 'File is larger than the 5 MB limit.' } });
      }
      return res.status(400).json({ error: { code: 'UPLOAD_ERROR', message: `Upload rejected: ${err.message}` } });
    }
    if (err instanceof mongoose.Error.CastError) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Not found' } });
    }
    if (typeof err === 'object' && err && 'type' in err && (err as { type: string }).type === 'entity.parse.failed') {
      return res.status(400).json({ error: { code: 'BAD_JSON', message: 'Malformed JSON body' } });
    }
    console.error(err);
    return res.status(500).json({ error: { code: 'INTERNAL', message: 'Something went wrong. Please try again.' } });
  });

  return app;
}
