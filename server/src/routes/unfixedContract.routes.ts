import { Router } from 'express';
import { asyncHandler } from '../lib/asyncHandler.js';
import {
  cancelFixing,
  contractPdf,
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
  setMarketRate,
  unfixedFlags,
  unlinkPurchaseOrder,
  updateUnfixedContract,
} from '../controllers/unfixedContract.controller.js';

const router = Router();

router.get('/unfixed-contracts', asyncHandler(listUnfixedContracts));
router.get('/unfixed-contracts/flags', asyncHandler(unfixedFlags));
router.put('/unfixed-contracts/market-rate', asyncHandler(setMarketRate));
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
router.post('/unfixed-contracts/:id/send-statement', asyncHandler(sendStatement));
router.get('/unfixed-contracts/:id/pdf', asyncHandler(contractPdf));

export default router;
