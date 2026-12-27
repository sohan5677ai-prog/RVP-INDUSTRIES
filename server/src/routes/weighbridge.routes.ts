import { Router } from 'express';
import { asyncHandler } from '../lib/asyncHandler.js';
import { requireRole, requireScaleManager } from '../middleware/auth.js';
import { messageLimiter } from '../middleware/rateLimit.js';
import { checkWeighbridgeInput } from '../lib/weighbridgeInput.js';
import { findInwardEwbsForVehicle, maybeSyncInwardEwb, resolveScannedCode, runInwardEwbSync } from '../services/inwardEwb.service.js';
import {
  getNextTicketNumberHandler,
  getTicketsHandler,
  matchTicketHandler,
  getPendingSecondWeightHandler,
  createTicketHandler,
  completeSecondWeightHandler,
  updateTicketHandler,
  cancelTicketHandler,
  deleteTicketHandler,
  streamCctvHandler,
  snapshotCctvHandler,
  broadcastCctvHandler,
  getCctvStatusHandler,
  getCctvDemandHandler,
  getStoredSnapshotHandler,
  queuePrintJobHandler,
  getPendingPrintJobsHandler,
  completePrintJobHandler,
  getPrintAgentStatusHandler,
  remindSecondWeightHandler,
  verifyTicketPaymentHandler,
  sendTicketSlipWhatsappHandler,
  recordInternalWeightHandler,
  matchInternalWeightHandler,
  listInternalWeightsHandler,
} from '../controllers/weighbridge.controller.js';

const router = Router();

router.use(checkWeighbridgeInput);

router.get('/cctv/stream', asyncHandler(streamCctvHandler));
router.get('/cctv/snapshot', asyncHandler(snapshotCctvHandler));
router.post('/cctv/broadcast', asyncHandler(broadcastCctvHandler));
router.get('/cctv/demand', asyncHandler(getCctvDemandHandler));
router.get('/cctv/status', asyncHandler(getCctvStatusHandler));
router.get('/snapshots/:filename', asyncHandler(getStoredSnapshotHandler));

// Scale serial live streaming routes
router.get('/scale/live', (req, res, next) => {
  import('../controllers/weighbridge.controller.js').then((m) => m.getLiveScaleHandler(req, res)).catch(next);
});
router.get('/scale/stream', (req, res, next) => {
  import('../controllers/weighbridge.controller.js').then((m) => m.streamLiveScaleHandler(req, res)).catch(next);
});
router.get('/scale/ports', (req, res, next) => {
  import('../controllers/weighbridge.controller.js').then((m) => m.listScalePortsHandler(req, res)).catch(next);
});
router.post('/scale/config', requireScaleManager, (req, res, next) => {
  import('../controllers/weighbridge.controller.js').then((m) => m.configScalePortHandler(req, res)).catch(next);
});
router.post('/scale/broadcast', (req, res, next) => {
  import('../controllers/weighbridge.controller.js').then((m) => m.broadcastScaleReadingHandler(req, res)).catch(next);
});

router.get('/next-number', asyncHandler(getNextTicketNumberHandler));
router.get('/tickets/next-number', asyncHandler(getNextTicketNumberHandler));
router.get('/tickets', asyncHandler(getTicketsHandler));
router.get('/tickets/match', asyncHandler(matchTicketHandler));
router.post('/internal-weight', asyncHandler(recordInternalWeightHandler));
router.get('/internal-weight/match', asyncHandler(matchInternalWeightHandler));
router.get('/internal-weights', asyncHandler(listInternalWeightsHandler));
// Inward e-way bills: unused EWBs whose Part-B vehicle is this lorry, for
// filling the party at the first weight. Nudges a due sync in the background.
router.get('/inward-ewb/match', asyncHandler(async (req, res) => {
  maybeSyncInwardEwb();
  res.json(await findInwardEwbsForVehicle(String(req.query.vehicle ?? '')));
}));
// QR scanned off the driver's e-way bill / e-invoice at the kata. An EWB not
// yet held costs one GetEwayBill credit; works for bills raised today.
router.post('/inward-ewb/scan', asyncHandler(async (req, res) => {
  const code = typeof req.body?.code === 'string' ? req.body.code.slice(0, 4000) : '';
  res.json(await resolveScannedCode(code));
}));
// Pull now (spends TaxPro credits). force=true re-pulls even fresh days.
router.post('/inward-ewb/sync', requireRole('ADMIN', 'OWNER', 'DEVELOPER'), asyncHandler(async (req, res) => {
  res.json(await runInwardEwbSync({ force: req.body?.force === true }));
}));
router.get('/pending', asyncHandler(getPendingSecondWeightHandler));
router.get('/tickets/pending', asyncHandler(getPendingSecondWeightHandler));
router.post('/tickets', asyncHandler(createTicketHandler));
router.patch('/tickets/:id', asyncHandler(updateTicketHandler));
router.post('/tickets/:id/second-weight', asyncHandler(completeSecondWeightHandler));
router.patch('/tickets/:id/second-weight', asyncHandler(completeSecondWeightHandler));
router.post('/tickets/:id/remind-second-weight', messageLimiter, asyncHandler(remindSecondWeightHandler));
router.post('/tickets/:id/verify-payment', asyncHandler(verifyTicketPaymentHandler));
router.post('/tickets/:id/send-whatsapp-slip', messageLimiter, asyncHandler(sendTicketSlipWhatsappHandler));
router.patch('/tickets/:id/cancel', asyncHandler(cancelTicketHandler));
router.delete('/tickets/:id', asyncHandler(deleteTicketHandler));

// Print queue routes (for cabin print agent)
router.post('/print-queue', asyncHandler(queuePrintJobHandler));
router.get('/print-queue/pending', asyncHandler(getPendingPrintJobsHandler));
router.patch('/print-queue/:id/complete', asyncHandler(completePrintJobHandler));
router.get('/print-queue/status', asyncHandler(getPrintAgentStatusHandler));

export default router;
