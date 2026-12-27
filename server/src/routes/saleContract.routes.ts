import { Router } from 'express';
import { asyncHandler } from '../lib/asyncHandler.js';
import { messageLimiter } from '../middleware/rateLimit.js';
import {
  bookCurrentMonth,
  closeSaleContract,
  createSaleContract,
  deleteSaleContract,
  getSaleContract,
  getSaleContractTerms,
  getStandardSaleContractTerms,
  linkableSaleOrders,
  linkSaleOrders,
  listSaleContracts,
  reopenSaleContract,
  saleContractFlags,
  saleContractPdf,
  saveSaleContractTerms,
  sendMonthlyNow,
  sendConfirmationNow,
  unlinkSaleOrder,
  updateSaleContract,
} from '../controllers/saleContract.controller.js';

const router = Router();

router.get('/sale-contracts', asyncHandler(listSaleContracts));
router.get('/sale-contracts/flags', asyncHandler(saleContractFlags));
router.get('/sale-contracts/standard-terms', asyncHandler(getStandardSaleContractTerms));
router.post('/sale-contracts', asyncHandler(createSaleContract));
router.get('/sale-contracts/:id', asyncHandler(getSaleContract));
router.put('/sale-contracts/:id', asyncHandler(updateSaleContract));
router.delete('/sale-contracts/:id', asyncHandler(deleteSaleContract));

router.post('/sale-contracts/:id/close', asyncHandler(closeSaleContract));
router.post('/sale-contracts/:id/reopen', asyncHandler(reopenSaleContract));
router.post('/sale-contracts/:id/book-month', asyncHandler(bookCurrentMonth));

router.get('/sale-contracts/:id/linkable-orders', asyncHandler(linkableSaleOrders));
router.post('/sale-contracts/:id/link-orders', asyncHandler(linkSaleOrders));
router.delete('/sale-contracts/:id/orders/:orderId', asyncHandler(unlinkSaleOrder));

router.get('/sale-contracts/:id/terms', asyncHandler(getSaleContractTerms));
router.put('/sale-contracts/:id/terms', asyncHandler(saveSaleContractTerms));
router.get('/sale-contracts/:id/pdf', asyncHandler(saleContractPdf));
router.post('/sale-contracts/:id/send-whatsapp', messageLimiter, asyncHandler(sendMonthlyNow));
router.post('/sale-contracts/:id/send-confirmation', messageLimiter, asyncHandler(sendConfirmationNow));

export default router;
