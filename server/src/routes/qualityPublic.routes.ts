import { Router } from 'express';
import { asyncHandler } from '../lib/asyncHandler.js';
import { qualityPublicLimiter } from '../middleware/rateLimit.js';
import {
  completeInspectorUpload,
  createInspectorUpload,
  deleteInspectorUpload,
  getInspectorView,
  getPartyReport,
  getBayList,
  openFromBay,
  submitInspection,
} from '../controllers/qualityInspection.controller.js';
import { approveFromWhatsapp, deleteBayWork, listBayWork, saveBayDay, submitBayWork } from '../controllers/hamaliWork.controller.js';

/**
 * The hamali team's inspection page. No session: the unguessable link token
 * (stored hashed, one lorry, 24 h) is the authorization. Mounted ahead of the
 * global requireAuth. Media never passes through here - these calls only hand
 * out signed upload URLs and confirm uploads.
 */
const router = Router();
router.use(qualityPublicLimiter);
// Signed upload/read URLs for the private quality-media bucket must reach the
// phone untouched (see middleware/fileUrlRewrite.ts).
router.use((_req, res, next) => { res.locals.skipFileUrlRewrite = true; next(); });

router.get('/:token', asyncHandler(getInspectorView));
router.post('/:token/uploads', asyncHandler(createInspectorUpload));
router.post('/:token/uploads/:mediaId/complete', asyncHandler(completeInspectorUpload));
router.delete('/:token/uploads/:mediaId', asyncHandler(deleteInspectorUpload));
router.post('/:token/submit', asyncHandler(submitInspection));

/**
 * The party gallery (/qr/:token on the client). Same limiter and the same
 * rewrite opt-out, on its own router so its path cannot collide with /:token.
 */
export const qualityReportRouter = Router();
qualityReportRouter.use(qualityPublicLimiter);
qualityReportRouter.use((_req, res, next) => { res.locals.skipFileUrlRewrite = true; next(); });
qualityReportRouter.get('/:token', asyncHandler(getPartyReport));

/**
 * The unloading-bay QR page (/qc/bay/:key on the client). The bay key in the
 * printed QR is the access; it lists waiting lorries and opens one with a 12 h
 * signed link.
 */
export const qualityBayRouter = Router();
qualityBayRouter.use(qualityPublicLimiter);
qualityBayRouter.get('/:key', asyncHandler(getBayList));
qualityBayRouter.post('/:key/open/:id', asyncHandler(openFromBay));
// Work tab: the crew's daily piece-work, held for owner approval.
qualityBayRouter.get('/:key/work', asyncHandler(listBayWork));
qualityBayRouter.post('/:key/work', asyncHandler(submitBayWork));
qualityBayRouter.put('/:key/work/day', asyncHandler(saveBayDay));
qualityBayRouter.delete('/:key/work/:id', asyncHandler(deleteBayWork));

/** One-press approval of the crew's work from the owner's WhatsApp alert. */
export const hamaliApproveRouter = Router();
hamaliApproveRouter.use(qualityPublicLimiter);
hamaliApproveRouter.post('/:token', asyncHandler(approveFromWhatsapp));

export default router;
