import type { Express, Request, Response } from 'express';

export function registerHealthRoutes(app: Express): void {
  app.get('/healthz', (req: Request, res: Response) => {
    req.log.debug({ health: 'ok' }, 'health check served');
    res.status(200).json({ status: 'ok' });
  });
}
