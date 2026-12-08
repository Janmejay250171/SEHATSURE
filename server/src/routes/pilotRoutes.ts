import { Router, Request, Response } from 'express';
import { getCurrentOrgId } from '../middleware/orgContext.js';
import { getAiTierStatus } from '../services/aiPrivacyGate.js';
import { pilotAccessLogService } from '../services/pilotAccessLogService.js';

const router = Router();

router.get('/status', async (req: Request, res: Response) => {
  const organizationId = getCurrentOrgId(req.organizationId);
  res.status(200).json({
    status: 'success',
    data: {
      organizationId,
      aiPrivacy: getAiTierStatus(),
      accessLogCount: await pilotAccessLogService.countForOrg(organizationId)
    }
  });
});

router.get('/logs', async (req: Request, res: Response) => {
  const organizationId = getCurrentOrgId(req.organizationId);
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
  const logs = await pilotAccessLogService.listForOrg(organizationId, limit);
  res.status(200).json({
    status: 'success',
    data: logs
  });
});

export default router;
