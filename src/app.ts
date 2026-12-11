import express, { type ErrorRequestHandler } from 'express';
import { AppError, type ErrorCode } from './errors.js';
import { topupsRouter, webhookRouter } from './topups/topups.js';
import { transfersRouter } from './transfers/transfers.js';
import { usersRouter } from './users/users.js';

export function createApp() {
  const app = express();

  // before express.json(): signature needs the raw body
  app.use(webhookRouter);

  app.use(express.json({ limit: '16kb' }));
  app.use(usersRouter);
  app.use(transfersRouter);
  app.use(topupsRouter);

  app.use((_req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Route not found.' } });
  });

  const onError: ErrorRequestHandler = (err, _req, res, _next) => {
    if (err instanceof AppError) {
      res.set(err.headers).status(err.status).json(err.toBody());
      return;
    }
    if ((err as { type?: string }).type === 'entity.parse.failed') {
      res.status(400).json({ error: { code: 'INVALID_JSON', message: 'Request body is not valid JSON.' } });
      return;
    }
    // body-parser / router errors (too large, bad encoding, bad %-escape) carry a 4xx status
    const status = (err as { status?: unknown }).status;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      const code: ErrorCode = status === 413 ? 'PAYLOAD_TOO_LARGE' : status === 415 ? 'UNSUPPORTED_MEDIA_TYPE' : 'BAD_REQUEST';
      res.status(status).json({ error: { code, message: (err as Error).message } });
      return;
    }
    console.error(err);
    res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Something went wrong.' } });
  };
  app.use(onError);

  return app;
}
