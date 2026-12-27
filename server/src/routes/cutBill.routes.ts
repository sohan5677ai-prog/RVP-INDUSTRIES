import { Router } from 'express';
import { asyncHandler } from '../lib/asyncHandler.js';
import { messageLimiter } from '../middleware/rateLimit.js';
import {
  listCutBills,
  getCutBill,
  createCutBill,
  updateCutBill,
  cancelCutBill,
  generateCutBillEwb,
  cancelCutBillEwb,
  getCutBillInvoicePdf,
  getCutBillEwbPdf,
  getCutBillPackPdf,
  getNextCutBillNumber,
  getCutBillDistance,
  whatsappCutBill,
} from '../controllers/cutBill.controller.js';

const router = Router();

router.get('/', asyncHandler(listCutBills));
router.get('/next-number', asyncHandler(getNextCutBillNumber));
router.get('/distance', asyncHandler(getCutBillDistance));
router.get('/:id', asyncHandler(getCutBill));
router.get('/:id/pdf', asyncHandler(getCutBillInvoicePdf));
router.get('/:id/ewb/pdf', asyncHandler(getCutBillEwbPdf));
router.get('/:id/pack/pdf', asyncHandler(getCutBillPackPdf));
router.post('/', asyncHandler(createCutBill));
router.put('/:id', asyncHandler(updateCutBill));
router.post('/:id/cancel', asyncHandler(cancelCutBill));
router.post('/:id/ewb', asyncHandler(generateCutBillEwb));
router.post('/:id/ewb/cancel', asyncHandler(cancelCutBillEwb));
router.post('/:id/whatsapp', messageLimiter, asyncHandler(whatsappCutBill));

export default router;
