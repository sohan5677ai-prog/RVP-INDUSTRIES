import express, { Router } from 'express';
import { asyncHandler } from '../lib/asyncHandler.js';
import { requireApmcHelper } from '../middleware/apmcHelperAuth.js';
import { helperPoll, helperGetJob, helperUpdateJob, helperSavePdf } from '../controllers/apmcPermit.controller.js';

// Endpoints for apmc-helper/ only (shared key, no session). See that folder.
const router = Router();
router.use(requireApmcHelper);

router.get('/poll', asyncHandler(helperPoll));
router.get('/jobs/:id', asyncHandler(helperGetJob));
router.post('/jobs/:id', asyncHandler(helperUpdateJob));
// Raw bytes, not base64 in JSON: a permit PDF is ~750 KB and the JSON limit is 1 MB.
router.post('/jobs/:id/pdf', express.raw({ type: 'application/pdf', limit: '8mb' }), asyncHandler(helperSavePdf));

export default router;
