import { Router } from 'express';
import { asyncHandler } from '../lib/asyncHandler.js';
import { messageLimiter } from '../middleware/rateLimit.js';
import {
  clearEstimatedPrices,
  createPriceEvent,
  deletePriceEvent,
  estimateMarketPrices,
  getMarketPrices,
  getMarketInsights,
  importMarketPrices,
  remindNow,
  saveMarketPriceDay,
} from '../controllers/marketPrice.controller.js';

const router = Router();

router.get('/market-prices', asyncHandler(getMarketPrices));
router.get('/market-prices/insights', asyncHandler(getMarketInsights));
router.post('/market-prices/import', asyncHandler(importMarketPrices));
router.post('/market-prices/estimate', asyncHandler(estimateMarketPrices));
router.delete('/market-prices/estimates', asyncHandler(clearEstimatedPrices));
router.post('/market-prices/events', asyncHandler(createPriceEvent));
router.delete('/market-prices/events/:id', asyncHandler(deletePriceEvent));
router.post('/market-prices/remind-now', messageLimiter, asyncHandler(remindNow));
router.put('/market-prices/:day', asyncHandler(saveMarketPriceDay));

export default router;
