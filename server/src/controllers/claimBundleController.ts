import { Request, Response } from 'express';
import { z } from 'zod';
import { batchAuditService } from '../services/batchAuditService.js';
import { getUserFromRequest } from './authController.js';
import { ClaimBundleStatus } from '../types/claimBundle.js';

const ActualDeductionLineZod = z.object({
  lineId: z.string().optional(),
  itemDescription: z.string().min(1),
  deductedAmountPaise: z.number().int().nonnegative().optional(),
  deductedAmountRupees: z.number().nonnegative().optional(),
  rawReasonText: z.string().min(1),
  reasonCode: z
    .enum([
      'IRDAI_NON_PAYABLE',
      'ROOM_RENT_EXCESS',
      'PROPORTIONATE_DEDUCTION',
      'PACKAGE_EXCEEDED',
      'TARIFF_EXCESS',
      'SUBLIMIT_CAP',
      'COPAY_DEDUCTION',
      'DEDUCTIBLE_APPLIED',
      'POLICY_EXCLUSION',
      'DOCUMENTATION_DEFICIENCY',
      'MEDICAL_NECESSITY_DISALLOWED',
      'OTHER_UNCLASSIFIED'
    ])
    .optional(),
  isDisputable: z.boolean().optional()
});

const CreateBundleZod = z.object({
  hospitalName: z.string().min(1),
  claimReferenceNumber: z.string().optional().nullable(),
  tpaName: z.string().optional().nullable(),
  insurerName: z.string().optional().nullable(),
  procedureName: z.string().optional().nullable(),
  policyFamilyId: z.string().optional().nullable(),
  policyId: z.string().optional().nullable(),
  admissionDate: z.string().optional().nullable(),
  dischargeDate: z.string().optional().nullable(),
  treatmentDate: z.string().optional().nullable(),
  bill: z.any().optional(),
  actualApprovedRupees: z.number().nonnegative().optional(),
  actualDeductions: z.array(ActualDeductionLineZod).optional()
});

const BatchCreateZod = z.object({
  hospitalName: z.string().min(1),
  bundles: z.array(CreateBundleZod).min(1).max(250)
});

function normalizeActualLines(lines: Array<z.infer<typeof ActualDeductionLineZod>>) {
  return lines.map((l) => ({
    lineId: l.lineId,
    itemDescription: l.itemDescription,
    deductedAmountPaise:
      l.deductedAmountPaise !== undefined
        ? l.deductedAmountPaise
        : Math.round((l.deductedAmountRupees || 0) * 100),
    rawReasonText: l.rawReasonText,
    reasonCode: l.reasonCode,
    isDisputable: l.isDisputable
  }));
}

export async function createBundle(req: Request, res: Response): Promise<void> {
  try {
    const parsed = CreateBundleZod.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: { code: 'VALIDATION_ERROR', message: 'Invalid claim bundle payload.', details: parsed.error.format() }
      });
      return;
    }

    const user = await getUserFromRequest(req);
    const data = parsed.data;
    const bundle = await batchAuditService.createBundle({
      ...data,
      actualDeductions: data.actualDeductions ? normalizeActualLines(data.actualDeductions) : [],
      ownerUserId: user?._id?.toString() || null
    });

    res.status(201).json({ status: 'success', data: bundle });
  } catch (err: any) {
    res.status(500).json({ error: { code: 'BUNDLE_CREATE_FAILED', message: err.message } });
  }
}

export async function listBundles(req: Request, res: Response): Promise<void> {
  try {
    const batchId = typeof req.query.batchId === 'string' ? req.query.batchId : undefined;
    const status = typeof req.query.status === 'string' ? (req.query.status as ClaimBundleStatus) : undefined;
    const bundles = await batchAuditService.listBundles({ batchId, status });
    res.status(200).json({ status: 'success', data: bundles });
  } catch (err: any) {
    res.status(500).json({ error: { code: 'BUNDLE_LIST_FAILED', message: err.message } });
  }
}

export async function getBundle(req: Request, res: Response): Promise<void> {
  try {
    const bundle = await batchAuditService.getBundle(String(req.params.bundleId || ''));
    if (!bundle) {
      res.status(404).json({ error: { code: 'BUNDLE_NOT_FOUND', message: 'Claim bundle not found.' } });
      return;
    }
    res.status(200).json({ status: 'success', data: bundle });
  } catch (err: any) {
    res.status(500).json({ error: { code: 'BUNDLE_GET_FAILED', message: err.message } });
  }
}

export async function updateBundleStatus(req: Request, res: Response): Promise<void> {
  try {
    const status = req.body?.status as ClaimBundleStatus;
    const note = typeof req.body?.note === 'string' ? req.body.note : undefined;
    if (!status) {
      res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Target status is required.' } });
      return;
    }
    const updated = await batchAuditService.transitionStatus(String(req.params.bundleId || ''), status, note);
    res.status(200).json({ status: 'success', data: updated });
  } catch (err: any) {
    const code = err.statusCode || (err.message?.includes('not found') ? 404 : 400);
    res.status(code).json({ error: { code: err.code || 'BUNDLE_STATUS_FAILED', message: err.message } });
  }
}

export async function auditBundle(req: Request, res: Response): Promise<void> {
  try {
    const bundleId = String(req.params.bundleId || '');
    const updated = await batchAuditService.auditBundle(bundleId, req.body?.bill);
    res.status(200).json({ status: 'success', data: updated });
  } catch (err: any) {
    const code = err.statusCode || (err.message?.includes('not found') ? 404 : 400);
    res.status(code).json({ error: { code: err.code || 'BUNDLE_AUDIT_FAILED', message: err.message } });
  }
}

export async function reconcileBundleDeductions(req: Request, res: Response): Promise<void> {
  try {
    const parsed = z
      .object({
        actualApprovedRupees: z.number().nonnegative().optional(),
        actualDeductions: z.array(ActualDeductionLineZod)
      })
      .safeParse(req.body);

    if (!parsed.success) {
      res.status(400).json({
        error: { code: 'VALIDATION_ERROR', message: 'Invalid deduction reconciliation payload.', details: parsed.error.format() }
      });
      return;
    }

    const updated = await batchAuditService.reconcileActualDeductions(
      String(req.params.bundleId || ''),
      normalizeActualLines(parsed.data.actualDeductions),
      parsed.data.actualApprovedRupees
    );
    res.status(200).json({ status: 'success', data: updated });
  } catch (err: any) {
    const code = err.statusCode || (err.message?.includes('not found') ? 404 : 400);
    res.status(code).json({ error: { code: err.code || 'DEDUCTION_RECONCILE_FAILED', message: err.message } });
  }
}

export async function enqueueBatchAudit(req: Request, res: Response): Promise<void> {
  try {
    const user = await getUserFromRequest(req);
    const files = (req.files as Express.Multer.File[]) || [];

    // Support both multipart file batch upload and JSON batch manifest
    if (files.length > 0) {
      const hospitalName = String(req.body?.hospitalName || 'Hospital Pilot Batch');
      const policyFamilyId = req.body?.policyFamilyId ? String(req.body.policyFamilyId) : 'syn_fam_health_01';
      const policyId = req.body?.policyId ? String(req.body.policyId) : null;
      const tpaName = req.body?.tpaName ? String(req.body.tpaName) : null;
      const insurerName = req.body?.insurerName ? String(req.body.insurerName) : null;

      const inputs = files.map((file, idx) => ({
        hospitalName,
        claimReferenceNumber: `BATCH_${idx + 1}_${file.originalname.replace(/\.[^.]+$/, '')}`,
        tpaName,
        insurerName,
        policyFamilyId,
        policyId,
        billFileBuffer: file.buffer,
        billFilename: file.originalname,
        billMimeType: file.mimetype
      }));

      const job = await batchAuditService.enqueueBatchAudit(hospitalName, inputs, user?._id?.toString() || null);
      res.status(202).json({ status: 'success', data: job });
      return;
    }

    const parsed = BatchCreateZod.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: { code: 'VALIDATION_ERROR', message: 'Provide uploaded bill files or a valid bundles JSON array.', details: parsed.error.format() }
      });
      return;
    }

    const inputs = parsed.data.bundles.map((b) => ({
      ...b,
      actualDeductions: b.actualDeductions ? normalizeActualLines(b.actualDeductions) : []
    }));

    const job = await batchAuditService.enqueueBatchAudit(
      parsed.data.hospitalName,
      inputs,
      user?._id?.toString() || null
    );
    res.status(202).json({ status: 'success', data: job });
  } catch (err: any) {
    res.status(500).json({ error: { code: 'BATCH_ENQUEUE_FAILED', message: err.message } });
  }
}

export async function getBatchJobStatus(req: Request, res: Response): Promise<void> {
  try {
    const job = await batchAuditService.getBatchJob(String(req.params.batchId || ''));
    if (!job) {
      res.status(404).json({ error: { code: 'BATCH_NOT_FOUND', message: 'Batch audit job not found.' } });
      return;
    }
    res.status(200).json({ status: 'success', data: job });
  } catch (err: any) {
    res.status(500).json({ error: { code: 'BATCH_STATUS_FAILED', message: err.message } });
  }
}

export async function exportBundlesCsv(req: Request, res: Response): Promise<void> {
  try {
    const batchId =
      typeof req.params.batchId === 'string'
        ? req.params.batchId
        : typeof req.query.batchId === 'string'
          ? req.query.batchId
          : undefined;
    const csv = await batchAuditService.exportBundlesCsv(batchId);
    const filename = batchId
      ? `sehatsure_batch_audit_${batchId}.csv`
      : `sehatsure_audit_export_${new Date().toISOString().substring(0, 10)}.csv`;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.status(200).send(csv);
  } catch (err: any) {
    const code = err.statusCode || (err.message?.includes('not found') ? 404 : 500);
    res.status(code).json({ error: { code: err.code || 'CSV_EXPORT_FAILED', message: err.message } });
  }
}
