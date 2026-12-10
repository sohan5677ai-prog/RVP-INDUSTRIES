import { Router } from 'express';
import { asyncHandler } from '../lib/asyncHandler.js';
import {
  listManualHamaliCosts,
  createManualHamaliCost,
  deleteManualHamaliCost,
} from '../controllers/manualHamaliCost.controller.js';
import { approveHamaliWork, listHamaliWork, rejectHamaliWork, reopenHamaliWork } from '../controllers/hamaliWork.controller.js';
import { requireRole } from '../middleware/auth.js';

const router = Router();

router.get('/manual-hamali-costs', asyncHandler(listManualHamaliCosts));
router.post('/manual-hamali-costs', asyncHandler(createManualHamaliCost));
router.delete('/manual-hamali-costs/:id', asyncHandler(deleteManualHamaliCost));

// Crew work entries from the bay QR page - owners approve them into charges.
const canReview = requireRole('ADMIN', 'OWNER', 'DEVELOPER');
router.get('/hamali-work', asyncHandler(listHamaliWork));
router.post('/hamali-work/approve', canReview, asyncHandler(approveHamaliWork));
router.post('/hamali-work/:id/reject', canReview, asyncHandler(rejectHamaliWork));
router.post('/hamali-work/:id/reopen', canReview, asyncHandler(reopenHamaliWork));

export default router;
