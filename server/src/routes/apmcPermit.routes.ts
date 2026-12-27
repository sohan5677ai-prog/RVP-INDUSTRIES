import { Router } from 'express';
import { asyncHandler } from '../lib/asyncHandler.js';
import { messageLimiter } from '../middleware/rateLimit.js';
import {
  listPermits,
  permitStatus,
  permitSources,
  createPermit,
  connectPortal,
  retryPermit,
  answerCaptcha,
  cancelPermit,
  permitPdf,
  whatsappPermit,
} from '../controllers/apmcPermit.controller.js';

const router = Router();

router.get('/', asyncHandler(listPermits));
router.get('/status', asyncHandler(permitStatus));
router.get('/sources', asyncHandler(permitSources));
router.post('/', asyncHandler(createPermit));
router.post('/connect', asyncHandler(connectPortal));
router.get('/:id/pdf', asyncHandler(permitPdf));
router.post('/:id/retry', asyncHandler(retryPermit));
router.post('/:id/captcha', asyncHandler(answerCaptcha));
router.post('/:id/cancel', asyncHandler(cancelPermit));
router.post('/:id/whatsapp', messageLimiter, asyncHandler(whatsappPermit));

export default router;
