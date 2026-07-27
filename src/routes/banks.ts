import { Router } from 'express';
import { asyncHandler } from '../lib/http';
import { requireAuth } from '../middleware/auth';
import { listNigerianBanks } from '../services/payments/flutterwavePayout';

const router = Router();
// Auth'd rather than public: it costs a live Flutterwave call, so there's no
// reason to expose it to unauthenticated traffic.
router.use(requireAuth);

/**
 * GET /banks — Nigerian banks with the codes Flutterwave transfers expect,
 * for the provider's payout-destination picker.
 */
router.get(
  '/',
  asyncHandler(async (_req, res) => {
    res.json(await listNigerianBanks());
  }),
);

export default router;
