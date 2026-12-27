import { isIP } from 'node:net';
import type { NextFunction, Request, Response } from 'express';
import { logger } from '../lib/logger.js';

/**
 * Make `req.ip` the visitor's own address on Render.
 *
 * Render puts Cloudflare and then its own proxy in front of this process, so
 * the last hop - what `trust proxy: 1` reports - is an internal 10.x address
 * shared by strangers. Every per-address limit, the login records and the IP
 * allow-list were working from that.
 *
 * Cloudflare names the visitor in CF-Connecting-IP and refuses any request that
 * arrives with one already set, so it cannot be made up. That is only true
 * behind Cloudflare, so the header is ignored everywhere but Render. The left
 * end of X-Forwarded-For is NOT a substitute: the caller can write that.
 */
let warned = false;

export function clientIp(req: Request, _res: Response, next: NextFunction) {
  if (process.env.RENDER) {
    const visitor = req.get('cf-connecting-ip')?.trim();
    if (visitor && isIP(visitor)) {
      Object.defineProperty(req, 'ip', { value: visitor, configurable: true, enumerable: true });
    } else if (!warned && !req.path.startsWith('/api/health')) {
      // Render's own health check has no visitor; anything else should.
      warned = true;
      logger.warn('[client-ip] no CF-Connecting-IP on a request; limits fall back to the proxy address');
    }
  }
  next();
}
