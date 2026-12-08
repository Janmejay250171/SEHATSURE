import { Router } from 'express';
import multer from 'multer';
import {
  uploadBill,
  createClaim,
  getClaim,
  getClaimLedger,
  getClaimEvidence,
  updateBillItem,
  registerAmendment,
  reassessClaim,
  compareAssessments,
  getDemoScenarios,
  recordSettlement,
  getCalibrationAnalytics
} from '../controllers/claimController.js';
import {
  createBundle,
  listBundles,
  getBundle,
  updateBundleStatus,
  auditBundle,
  reconcileBundleDeductions,
  enqueueBatchAudit,
  getBatchJobStatus,
  exportBundlesCsv
} from '../controllers/claimBundleController.js';
import { createRateLimiter } from '../middleware/rateLimit.js';

const router = Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 15 * 1024 * 1024 // 15MB limit
  }
});

const billUploadLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: 'Too many bill uploads from this IP. Please try again in 15 minutes.'
});

// 1. Upload & Extract Itemized Bill (Multipart PDF or Phone Photo OCR)
router.post('/bills/upload', billUploadLimiter, upload.single('file'), uploadBill);

// 2. Create Claim Assessment
router.post('/assess', createClaim);

// 2b. FIN-01 Demonstration Scenarios
router.get('/scenarios', getDemoScenarios);
router.get('/demo/scenarios', getDemoScenarios);

// 2c. Pilot Settlement Calibration & Accuracy Analytics
router.get('/analytics/calibration', getCalibrationAnalytics);

// 2d. Claim Bundle Workflow, Batch Audit Queue & Excel/CSV Export
router.get('/bundles/export/csv', exportBundlesCsv);
router.post('/bundles/batch', billUploadLimiter, upload.array('files', 100), enqueueBatchAudit);
router.get('/bundles/batch/:batchId', getBatchJobStatus);
router.get('/bundles/batch/:batchId/export/csv', exportBundlesCsv);
router.post('/bundles', createBundle);
router.get('/bundles', listBundles);
router.get('/bundles/:bundleId', getBundle);
router.patch('/bundles/:bundleId/status', updateBundleStatus);
router.post('/bundles/:bundleId/audit', auditBundle);
router.post('/bundles/:bundleId/reconcile-deductions', reconcileBundleDeductions);

// 3. Get Claim Assessment State
router.get('/:claimId', getClaim);

// 4. Get Itemized Ledger & Calculation Trace
router.get('/:claimId/ledger', getClaimLedger);

// 5. Get Policy Version Selection & Supporting Evidence
router.get('/:claimId/evidence', getClaimEvidence);

// 6. Update / Correct Bill Line Item (Human in the loop)
router.put('/:claimId/items/:itemId', updateBillItem);

// 7. Register Policy Amendment
router.post('/:claimId/amendments', registerAmendment);

// 8. Reassess Claim
router.post('/:claimId/reassess', reassessClaim);

// 9. Compare Assessment Versions
router.get('/:claimId/compare', compareAssessments);

// 10. Record Actual TPA Settlement Ground Truth for Calibration
router.post('/:claimId/settlement', recordSettlement);

export default router;
