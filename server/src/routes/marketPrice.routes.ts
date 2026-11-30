import { Router } from 'express';
import { asyncHandler } from '../lib/asyncHandler.js';
import {
  clearEstimatedPrices,
  createPriceEvent,
  deletePriceEvent,
  estimateMarketPrices,
  getMarketPrices,
  getMarketInsights,
  getMarketOutlook,
  createPriceAlert,
  updatePriceAlert,
  deletePriceAlert,
  previewDigest,
  sendDigestNow,
  getMarketReference,
  importMarketPrices,
  remindNow,
  saveMarketPriceDay,
} from '../controllers/marketPrice.controller.js';

const router = Router();

router.get('/market-prices', asyncHandler(getMarketPrices));
router.get('/market-prices/insights', asyncHandler(getMarketInsights));
router.get('/market-prices/outlook', asyncHandler(getMarketOutlook));
router.get('/market-prices/reference', asyncHandler(getMarketReference));
router.post('/market-prices/alerts', asyncHandler(createPriceAlert));
router.put('/market-prices/alerts/:id', asyncHandler(updatePriceAlert));
router.delete('/market-prices/alerts/:id', asyncHandler(deletePriceAlert));
router.post('/market-prices/digest/preview', asyncHandler(previewDigest));
router.post('/market-prices/digest/send', asyncHandler(sendDigestNow));
router.post('/market-prices/import', asyncHandler(importMarketPrices));
router.post('/market-prices/estimate', asyncHandler(estimateMarketPrices));
router.delete('/market-prices/estimates', asyncHandler(clearEstimatedPrices));
router.post('/market-prices/events', asyncHandler(createPriceEvent));
router.delete('/market-prices/events/:id', asyncHandler(deletePriceEvent));
router.post('/market-prices/remind-now', asyncHandler(remindNow));
router.put('/market-prices/:day', asyncHandler(saveMarketPriceDay));

export default router;
