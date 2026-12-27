import { Router } from 'express';
import { asyncHandler } from '../lib/asyncHandler.js';
import { messageLimiter } from '../middleware/rateLimit.js';
import {
  cancelFixing,
  contractPdf,
  getContractTerms,
  getTermsTemplate,
  saveContractTerms,
  saveTermsTemplate,
  createUnfixedContract,
  deleteUnfixedContract,
  fixContract,
  getUnfixedContract,
  linkablePos,
  linkPurchaseOrders,
  listUnfixedContracts,
  markDeliveryComplete,
  previewFixing,
  reopenDelivery,
  sendStatement,
  sendConfirmation,
  setMarketRate,
  unfixedFlags,
  unlinkPurchaseOrder,
  updateUnfixedContract,
  listMarketRates,
  saveMarketRateForDay,
  listProvisions,
  previewProvision,
  bookProvision,
  cancelProvision,
} from '../controllers/unfixedContract.controller.js';

const router = Router();

router.get('/unfixed-contracts', asyncHandler(listUnfixedContracts));
router.get('/unfixed-contracts/flags', asyncHandler(unfixedFlags));
router.put('/unfixed-contracts/market-rate', asyncHandler(setMarketRate));
router.get('/unfixed-contracts/market-rates', asyncHandler(listMarketRates));
router.put('/unfixed-contracts/market-rates/:day', asyncHandler(saveMarketRateForDay));
router.get('/unfixed-contracts/provisions', asyncHandler(listProvisions));
router.get('/unfixed-contracts/provisions/preview', asyncHandler(previewProvision));
router.post('/unfixed-contracts/provisions', asyncHandler(bookProvision));
router.post('/unfixed-contracts/provisions/:id/cancel', asyncHandler(cancelProvision));
router.get('/unfixed-contracts/terms-template', asyncHandler(getTermsTemplate));
router.put('/unfixed-contracts/terms-template', asyncHandler(saveTermsTemplate));
router.post('/unfixed-contracts', asyncHandler(createUnfixedContract));
router.get('/unfixed-contracts/:id', asyncHandler(getUnfixedContract));
router.put('/unfixed-contracts/:id', asyncHandler(updateUnfixedContract));
router.delete('/unfixed-contracts/:id', asyncHandler(deleteUnfixedContract));

router.get('/unfixed-contracts/:id/linkable-pos', asyncHandler(linkablePos));
router.post('/unfixed-contracts/:id/link-pos', asyncHandler(linkPurchaseOrders));
router.delete('/unfixed-contracts/:id/pos/:poId', asyncHandler(unlinkPurchaseOrder));
router.post('/unfixed-contracts/:id/delivery-complete', asyncHandler(markDeliveryComplete));
router.post('/unfixed-contracts/:id/reopen-delivery', asyncHandler(reopenDelivery));

router.get('/unfixed-contracts/:id/fix-preview', asyncHandler(previewFixing));
router.post('/unfixed-contracts/:id/fix', asyncHandler(fixContract));
router.post('/unfixed-contracts/:id/cancel-fix', asyncHandler(cancelFixing));
router.post('/unfixed-contracts/:id/send-statement', messageLimiter, asyncHandler(sendStatement));
router.post('/unfixed-contracts/:id/send-confirmation', messageLimiter, asyncHandler(sendConfirmation));
router.get('/unfixed-contracts/:id/pdf', asyncHandler(contractPdf));
router.get('/unfixed-contracts/:id/terms', asyncHandler(getContractTerms));
router.put('/unfixed-contracts/:id/terms', asyncHandler(saveContractTerms));

export default router;
