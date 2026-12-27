import { Router, type RequestHandler } from 'express';
import { asyncHandler } from '../lib/asyncHandler.js';
import { aiLimiter, messageLimiter } from '../middleware/rateLimit.js';
import {
  approveQualityInspection,
  createQualityInspection,
  deleteQualityInspection,
  getQualityInspection,
  getQualityOptions,
  getQualityParameters,
  getQualitySummary,
  listQualityInspections,
  rejectQualityInspection,
  renewQualityLink,
  requestReshoot,
  reviewQualityInspection,
  saveQualityParameters,
  previewReportCard,
  previewReportPdf,
  sendToParty,
  sendOwnerVideos,
  setKeepMedia,
  rerunAiCheck,
  getBayQr,
  getSupplierQuality,
  getSupplierQualityOne,
  getInspectionForStockIn,
} from '../controllers/qualityInspection.controller.js';

const router = Router();

// Responses carry signed URLs for the private quality-media bucket; keep the
// global /api/files rewrite away from them (see middleware/fileUrlRewrite.ts).
const ownUrls: RequestHandler = (_req, res, next) => { res.locals.skipFileUrlRewrite = true; next(); };
router.use('/quality-inspections', ownUrls);

router.get('/quality-inspections', asyncHandler(listQualityInspections));
router.get('/quality-inspections/options', asyncHandler(getQualityOptions));
router.get('/quality-inspections/summary', asyncHandler(getQualitySummary));
router.get('/quality-inspections/bay-qr', asyncHandler(getBayQr));
router.get('/quality-inspections/suppliers', asyncHandler(getSupplierQuality));
router.get('/quality-inspections/suppliers/:partyId', asyncHandler(getSupplierQualityOne));
router.get('/quality-inspections/for-stockin/:stockInId', asyncHandler(getInspectionForStockIn));
router.post('/quality-inspections', asyncHandler(createQualityInspection));
router.get('/quality-inspections/:id', asyncHandler(getQualityInspection));
router.patch('/quality-inspections/:id', asyncHandler(reviewQualityInspection));
router.post('/quality-inspections/:id/link', asyncHandler(renewQualityLink));
router.post('/quality-inspections/:id/reshoot', asyncHandler(requestReshoot));
router.post('/quality-inspections/:id/ai-check', aiLimiter, asyncHandler(rerunAiCheck));
router.post('/quality-inspections/:id/keep', asyncHandler(setKeepMedia));
router.post('/quality-inspections/:id/card', asyncHandler(previewReportCard));
router.post('/quality-inspections/:id/report-pdf', asyncHandler(previewReportPdf));
router.post('/quality-inspections/:id/send-to-party', messageLimiter, asyncHandler(sendToParty));
router.post('/quality-inspections/:id/send-videos-to-owners', messageLimiter, asyncHandler(sendOwnerVideos));
router.post('/quality-inspections/:id/approve', asyncHandler(approveQualityInspection));
router.post('/quality-inspections/:id/reject', asyncHandler(rejectQualityInspection));
router.delete('/quality-inspections/:id', asyncHandler(deleteQualityInspection));
router.get('/quality-parameters', asyncHandler(getQualityParameters));
router.put('/quality-parameters', asyncHandler(saveQualityParameters));

export default router;
