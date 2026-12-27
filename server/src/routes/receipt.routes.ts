import { Router } from 'express';
import { asyncHandler } from '../lib/asyncHandler.js';
import { aiLimiter } from '../middleware/rateLimit.js';
import { memoryUpload } from '../lib/upload.js';
import {
  listReceipts,
  createReceipt,
  updateReceipt,
  deleteReceipt,
  extractReceiptScreenshot,
} from '../controllers/receipt.controller.js';

const router = Router();

router.get('/receipts', asyncHandler(listReceipts));
// Read a receipt screenshot for pre-fill (in-memory, not persisted).
router.post('/receipts/extract', aiLimiter, memoryUpload.single('screenshot'), asyncHandler(extractReceiptScreenshot));
router.post('/receipts', asyncHandler(createReceipt));
router.patch('/receipts/:id', asyncHandler(updateReceipt));
router.delete('/receipts/:id', asyncHandler(deleteReceipt));

export default router;
