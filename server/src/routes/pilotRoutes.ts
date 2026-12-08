import { Router, Request, Response } from 'express';
import { getCurrentOrgId } from '../middleware/orgContext.js';
import { getAiTierStatus } from '../services/aiPrivacyGate.js';
import { pilotAccessLogService } from '../services/pilotAccessLogService.js';
import { purgeOrganizationPilotData, verifyOrgPurged } from '../services/pilotPurgeService.js';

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

router.delete('/purge', async (req: Request, res: Response) => {
  try {
    const organizationId = getCurrentOrgId(req.organizationId);
    const receipt = await purgeOrganizationPilotData(organizationId);
    res.status(200).json({
      status: 'success',
      data: receipt
    });
  } catch (err: any) {
    res.status(500).json({
      error: {
        code: 'PILOT_PURGE_FAILED',
        message: err?.message || 'Failed to purge pilot organization data.'
      }
    });
  }
});

router.get('/purge/verify', async (req: Request, res: Response) => {
  const organizationId = getCurrentOrgId(req.organizationId);
  const verification = await verifyOrgPurged(organizationId);
  res.status(200).json({
    status: 'success',
    data: verification
  });
});

export default router;
