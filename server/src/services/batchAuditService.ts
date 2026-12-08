import crypto from 'crypto';
import mongoose from 'mongoose';
import { ClaimBundle } from '../models/ClaimBundle.js';
import { BatchAuditJob } from '../models/BatchAuditJob.js';
import {
  ActualDeductionLine,
  BatchAuditJobRecord,
  BundleDocumentsMap,
  ClaimBundleRecord,
  ClaimBundleStatus
} from '../types/claimBundle.js';
import { BillDocument, paiseToRupees } from '../types/claim.js';
import { billExtractionService } from './billExtractionService.js';
import { claimWorkflowService } from './claimWorkflowService.js';
import { documentStorageService } from './documentStorageService.js';
import {
  extractPredictedDeductionsFromClaim,
  matchPredictedVsActualDeductions,
  normalizeDeductionReason
} from './deductionTaxonomyService.js';
import {
  assertSameOrgOr404,
  getCurrentOrgId,
  getOrgContext,
  runWithOrgContext
} from '../middleware/orgContext.js';
import { maskPiiInObject, sanitizeLogMessage } from './piiMaskingService.js';

export interface CreateBundleInput {
  hospitalName: string;
  claimReferenceNumber?: string | null;
  tpaName?: string | null;
  insurerName?: string | null;
  procedureName?: string | null;
  policyFamilyId?: string | null;
  policyId?: string | null;
  admissionDate?: string | null;
  dischargeDate?: string | null;
  treatmentDate?: string | null;
  documents?: Partial<BundleDocumentsMap>;
  bill?: Partial<BillDocument>;
  billFileBuffer?: Buffer;
  billFilename?: string;
  billMimeType?: string;
  actualApprovedRupees?: number;
  actualDeductions?: ActualDeductionLine[];
  ownerUserId?: string | null;
  organizationId?: string | null;
  batchId?: string | null;
}

const VALID_TRANSITIONS: Record<ClaimBundleStatus, ClaimBundleStatus[]> = {
  UPLOADED: ['EXTRACTED', 'NEEDS_REVIEW', 'AUDITED', 'FAILED'],
  EXTRACTED: ['AUDITED', 'NEEDS_REVIEW', 'FAILED'],
  NEEDS_REVIEW: ['EXTRACTED', 'AUDITED', 'CALIBRATED', 'FAILED'],
  AUDITED: ['CALIBRATED', 'NEEDS_REVIEW', 'AUDITED', 'FAILED'],
  CALIBRATED: ['AUDITED', 'CALIBRATED', 'FAILED'],
  FAILED: ['UPLOADED', 'EXTRACTED', 'NEEDS_REVIEW']
};

function csvEscape(val: unknown): string {
  const s = val === null || val === undefined ? '' : String(val);
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export class BatchAuditService {
  private memoryBundles = new Map<string, ClaimBundleRecord>();
  private memoryJobs = new Map<string, BatchAuditJobRecord>();
  private stagedBillPayloads = new Map<
    string,
    {
      bill?: Partial<BillDocument>;
      billFileBuffer?: Buffer;
      billFilename?: string;
      billMimeType?: string;
      actualApprovedRupees?: number;
    }
  >();

  private async persistBundle(bundle: ClaimBundleRecord): Promise<void> {
    const maskedBundle = maskPiiInObject(bundle, { organizationId: bundle.organizationId });
    this.memoryBundles.set(maskedBundle.bundleId, maskedBundle);
    if (mongoose.connection.readyState === 1) {
      try {
        await ClaimBundle.findOneAndUpdate(
          { _id: maskedBundle.bundleId },
          { ...maskedBundle, _id: maskedBundle.bundleId },
          { upsert: true }
        );
      } catch (err: any) {
        console.warn('[BatchAuditService] Bundle Mongo save notice:', sanitizeLogMessage(err?.message || '', maskedBundle.organizationId));
      }
    }
  }

  private async persistJob(job: BatchAuditJobRecord): Promise<void> {
    const maskedJob = maskPiiInObject(job, { organizationId: job.organizationId });
    this.memoryJobs.set(maskedJob.batchId, maskedJob);
    if (mongoose.connection.readyState === 1) {
      try {
        await BatchAuditJob.findOneAndUpdate(
          { _id: maskedJob.batchId },
          { ...maskedJob, _id: maskedJob.batchId },
          { upsert: true }
        );
      } catch (err: any) {
        console.warn('[BatchAuditService] Batch job Mongo save notice:', sanitizeLogMessage(err?.message || '', maskedJob.organizationId));
      }
    }
  }

  public async createBundle(input: CreateBundleInput): Promise<ClaimBundleRecord> {
    const now = new Date().toISOString();
    const organizationId = getCurrentOrgId(input.organizationId);
    const bundleId = `bnd_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

    const documents: BundleDocumentsMap = {
      bill: input.documents?.bill || null,
      preAuthLetter: input.documents?.preAuthLetter || null,
      queryLetters: input.documents?.queryLetters || [],
      settlementLetter: input.documents?.settlementLetter || null,
      dischargeSummary: input.documents?.dischargeSummary || null,
      policyDocument: input.documents?.policyDocument || null
    };

    if (input.billFileBuffer && input.billFilename && !documents.bill) {
      documents.bill = {
        filename: input.billFilename,
        mimeType: input.billMimeType || 'application/pdf',
        contentHashSha256: crypto.createHash('sha256').update(input.billFileBuffer).digest('hex'),
        uploadedAt: now
      };
    }

    const normalizedActuals: ActualDeductionLine[] = (input.actualDeductions || []).map((line, i) => ({
      lineId: line.lineId || `act_${i + 1}`,
      itemDescription: line.itemDescription,
      deductedAmountPaise: line.deductedAmountPaise,
      rawReasonText: line.rawReasonText,
      reasonCode: normalizeDeductionReason(`${line.rawReasonText} ${line.itemDescription}`, line.reasonCode),
      isDisputable: Boolean(line.isDisputable)
    }));

    const bundle: ClaimBundleRecord = {
      bundleId,
      organizationId,
      batchId: input.batchId || null,
      ownerUserId: input.ownerUserId || null,
      hospitalName: input.hospitalName || 'Hospital Provider',
      claimReferenceNumber: input.claimReferenceNumber || null,
      tpaName: input.tpaName || null,
      insurerName: input.insurerName || null,
      procedureName: input.procedureName || null,
      policyFamilyId: input.policyFamilyId || 'syn_fam_health_01',
      policyId: input.policyId || null,
      admissionDate: input.admissionDate || null,
      dischargeDate: input.dischargeDate || null,
      treatmentDate: input.treatmentDate || input.admissionDate || now.substring(0, 10),
      status: 'UPLOADED',
      statusHistory: [{ status: 'UPLOADED', timestamp: now, note: 'Claim bundle created' }],
      documents,
      claimId: null,
      actualDeductions: normalizedActuals,
      deductionReconciliation: null,
      errorMessage: null,
      createdAt: now,
      updatedAt: now
    };

    if (input.bill || input.billFileBuffer || input.actualApprovedRupees !== undefined) {
      this.stagedBillPayloads.set(bundleId, {
        bill: input.bill ? maskPiiInObject(input.bill, { organizationId }) : undefined,
        billFileBuffer: input.billFileBuffer,
        billFilename: input.billFilename,
        billMimeType: input.billMimeType,
        actualApprovedRupees: input.actualApprovedRupees
      });
    }

    await this.persistBundle(bundle);
    return this.memoryBundles.get(bundleId)!;
  }

  public async getBundle(bundleId: string, organizationId?: string | null): Promise<ClaimBundleRecord | null> {
    const targetOrg = getCurrentOrgId(organizationId);
    if (this.memoryBundles.has(bundleId)) {
      const mem = this.memoryBundles.get(bundleId)!;
      return mem.organizationId === targetOrg ? mem : null;
    }
    if (mongoose.connection.readyState === 1) {
      const doc = await ClaimBundle.findOne({ bundleId, organizationId: targetOrg }).lean();
      if (doc) {
        this.memoryBundles.set(bundleId, doc as any);
        return doc as any;
      }
    }
    return null;
  }

  public async listBundles(filters?: {
    batchId?: string;
    status?: ClaimBundleStatus;
    organizationId?: string | null;
  }): Promise<ClaimBundleRecord[]> {
    const targetOrg = getCurrentOrgId(filters?.organizationId);
    const map = new Map<string, ClaimBundleRecord>();
    for (const [id, b] of this.memoryBundles.entries()) {
      if ((b.organizationId || 'org_default_public') === targetOrg) {
        map.set(id, b);
      }
    }
    if (mongoose.connection.readyState === 1) {
      const q: any = { organizationId: targetOrg };
      if (filters?.batchId) q.batchId = filters.batchId;
      if (filters?.status) q.status = filters.status;
      const docs = await ClaimBundle.find(q).sort({ createdAt: -1 }).limit(500).lean();
      for (const d of docs) {
        if (!map.has(d.bundleId)) {
          map.set(d.bundleId, d as any);
        }
      }
    }
    let list = Array.from(map.values()).filter(
      (b) => (b.organizationId || 'org_default_public') === targetOrg
    );
    if (filters?.batchId) list = list.filter((b) => b.batchId === filters.batchId);
    if (filters?.status) list = list.filter((b) => b.status === filters.status);
    return list.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  public async transitionStatus(
    bundleId: string,
    targetStatus: ClaimBundleStatus,
    note?: string,
    organizationId?: string | null
  ): Promise<ClaimBundleRecord> {
    const bundle = assertSameOrgOr404(await this.getBundle(bundleId, organizationId), 'Claim bundle', organizationId);
    const allowed = VALID_TRANSITIONS[bundle.status] || [];
    if (!allowed.includes(targetStatus)) {
      throw new Error(`Invalid status transition from '${bundle.status}' to '${targetStatus}'.`);
    }
    const now = new Date().toISOString();
    bundle.status = targetStatus;
    bundle.updatedAt = now;
    bundle.statusHistory.push({
      status: targetStatus,
      timestamp: now,
      note: note ? sanitizeLogMessage(note, bundle.organizationId) : null
    });
    await this.persistBundle(bundle);
    return bundle;
  }

  /**
   * Executes extraction + deterministic adjudication (+ deduction matching if actual deductions exist) for one bundle.
   */
  public async auditBundle(
    bundleId: string,
    inlineBill?: Partial<BillDocument>,
    organizationId?: string | null
  ): Promise<ClaimBundleRecord> {
    const bundle = assertSameOrgOr404(await this.getBundle(bundleId, organizationId), 'Claim bundle', organizationId);

    const staged = this.stagedBillPayloads.get(bundleId);
    let billDoc: BillDocument | null = null;

    if (inlineBill || staged?.bill) {
      const sourceBill = inlineBill || staged!.bill!;
      billDoc = billExtractionService.ingestStructuredBill({
        ...sourceBill,
        hospitalName: sourceBill.hospitalName || bundle.hospitalName
      });
    } else if (staged?.billFileBuffer) {
      const isImage =
        (staged.billMimeType && staged.billMimeType.startsWith('image/')) ||
        /\.(png|jpe?g|webp)$/i.test(staged.billFilename || '');
      const extracted = isImage
        ? await billExtractionService.extractBillWithVision(
            staged.billFileBuffer,
            staged.billMimeType || 'image/jpeg',
            staged.billFilename || 'bill.jpg'
          )
        : await billExtractionService.extractBillFromPdf(
            staged.billFileBuffer,
            staged.billFilename || 'bill.pdf'
          );

      try {
        const saved = await documentStorageService.saveDocument({
          fileBuffer: staged.billFileBuffer,
          originalFilename: staged.billFilename || 'bill.pdf',
          mimeType: staged.billMimeType || 'application/pdf',
          category: isImage ? 'bill_image' : 'bill',
          userId: bundle.ownerUserId || 'anonymous',
          organizationId: bundle.organizationId,
          relatedEntityId: bundle.bundleId,
          analysisSnapshot: extracted,
          modelVersion: '1.0.0'
        });
        if (bundle.documents.bill) {
          bundle.documents.bill.documentId = saved.documentId;
        }
      } catch {
        // continue even if storage metadata fails
      }

      const now = new Date().toISOString();
      billDoc = {
        billId: extracted.billId,
        hospitalName: extracted.hospitalName || bundle.hospitalName,
        sourceDocumentRef: extracted.sourceDocumentRef,
        billDate: extracted.billDate || bundle.treatmentDate || now.substring(0, 10),
        admissionDate: extracted.admissionDate || bundle.admissionDate || null,
        dischargeDate: extracted.dischargeDate || bundle.dischargeDate || null,
        originalBillTotalPaise: extracted.originalBillTotalPaise,
        calculatedItemsTotalPaise: extracted.calculatedItemsTotalPaise,
        reconciliationDifferencePaise: extracted.reconciliationDifferencePaise,
        reconciliationStatus: extracted.reconciliationStatus,
        currency: 'INR',
        lineItems: extracted.lineItems,
        uploadedAt: now,
        extractedAt: now
      };
    }

    if (!billDoc) {
      throw new Error('No bill PDF, image, or structured line items attached to bundle.');
    }

    if (bundle.status === 'UPLOADED') {
      await this.transitionStatus(bundleId, 'EXTRACTED', `Extracted ${billDoc.lineItems.length} bill items`);
    }

    if (billDoc.lineItems.length === 0) {
      return this.transitionStatus(bundleId, 'NEEDS_REVIEW', 'Zero itemized lines extracted; manual entry required');
    }

    const treatmentDate = bundle.treatmentDate || billDoc.billDate || new Date().toISOString().substring(0, 10);
    const claimState = await claimWorkflowService.createClaimAssessment(
      {
        organizationId: bundle.organizationId,
        policyFamilyId: bundle.policyFamilyId || 'syn_fam_health_01',
        policyId: bundle.policyId || null,
        treatmentDate,
        bill: billDoc
      },
      bundle.ownerUserId
    );

    bundle.claimId = claimState.claimId;
    bundle.treatmentDate = treatmentDate;
    await this.persistBundle(bundle);

    const nextStatus: ClaimBundleStatus =
      claimState.reviewStatus !== 'NOT_REQUIRED' && billDoc.reconciliationStatus !== 'RECONCILED'
        ? 'NEEDS_REVIEW'
        : 'AUDITED';
    await this.transitionStatus(bundleId, nextStatus, `Adjudicated claim ${claimState.claimId}`);

    if (bundle.actualDeductions.length > 0 || staged?.actualApprovedRupees !== undefined) {
      return this.reconcileActualDeductions(
        bundleId,
        bundle.actualDeductions,
        staged?.actualApprovedRupees
      );
    }

    return (await this.getBundle(bundleId))!;
  }

  /**
   * Matches predicted ledger deductions against actual TPA deductions line-by-line and transitions bundle to CALIBRATED.
   */
  public async reconcileActualDeductions(
    bundleId: string,
    actualLines: ActualDeductionLine[],
    actualApprovedRupees?: number,
    organizationId?: string | null
  ): Promise<ClaimBundleRecord> {
    const bundle = assertSameOrgOr404(await this.getBundle(bundleId, organizationId), 'Claim bundle', organizationId);
    if (!bundle.claimId) {
      throw new Error(`Bundle '${bundleId}' must be audited before reconciling deductions.`);
    }

    const claim = await claimWorkflowService.getClaim(bundle.claimId);
    if (!claim) {
      throw new Error(`Linked claim '${bundle.claimId}' not found.`);
    }

    const normalizedActuals: ActualDeductionLine[] = actualLines.map((line, i) => ({
      lineId: line.lineId || `act_${i + 1}`,
      itemDescription: line.itemDescription,
      deductedAmountPaise: line.deductedAmountPaise,
      rawReasonText: line.rawReasonText,
      reasonCode: normalizeDeductionReason(`${line.rawReasonText} ${line.itemDescription}`, line.reasonCode),
      isDisputable: Boolean(line.isDisputable)
    }));

    const predicted = extractPredictedDeductionsFromClaim(claim);
    const reconciliation = matchPredictedVsActualDeductions(predicted, normalizedActuals);

    bundle.actualDeductions = normalizedActuals;
    bundle.deductionReconciliation = reconciliation;
    await this.persistBundle(bundle);

    const totalClaimedPaise = claim.ledger?.totalClaimedPaise ?? claim.bill.originalBillTotalPaise ?? 0;
    const derivedApprovedPaise =
      actualApprovedRupees !== undefined
        ? Math.round(actualApprovedRupees * 100)
        : Math.max(0, totalClaimedPaise - reconciliation.totalActualDeductionsPaise);

    await claimWorkflowService.recordActualSettlement(
      claim.claimId,
      {
        actualApprovedPaise: derivedApprovedPaise,
        actualDeductedPaise: reconciliation.totalActualDeductionsPaise,
        avoidableDeductionPreventedPaise: reconciliation.potentiallyAvoidablePaise,
        tpaQueryRaised: normalizedActuals.some((a) => a.reasonCode === 'DOCUMENTATION_DEFICIENCY'),
        insurerName: bundle.insurerName || null,
        tpaName: bundle.tpaName || null
      },
      bundle.ownerUserId
    );

    return this.transitionStatus(
      bundleId,
      'CALIBRATED',
      `Reconciled ${reconciliation.matchedCount} matched / ${reconciliation.missedByEngineCount} missed deduction lines`
    );
  }

  /**
   * Enqueues a batch retrospective audit job backed by MongoDB and executes it asynchronously.
   */
  public async enqueueBatchAudit(
    hospitalName: string,
    bundlesInput: CreateBundleInput[],
    ownerUserId?: string | null,
    explicitOrganizationId?: string | null
  ): Promise<BatchAuditJobRecord> {
    const now = new Date().toISOString();
    const organizationId = getCurrentOrgId(explicitOrganizationId);
    const batchId = `batch_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const bundleIds: string[] = [];

    for (const item of bundlesInput) {
      const created = await this.createBundle({
        ...item,
        organizationId,
        hospitalName: item.hospitalName || hospitalName,
        ownerUserId: ownerUserId || item.ownerUserId || null,
        batchId
      });
      bundleIds.push(created.bundleId);
    }

    const job: BatchAuditJobRecord = {
      batchId,
      organizationId,
      ownerUserId: ownerUserId || null,
      hospitalName,
      status: 'QUEUED',
      totalBundles: bundleIds.length,
      processedBundles: 0,
      succeededBundles: 0,
      failedBundles: 0,
      bundleIds,
      errors: [],
      createdAt: now,
      startedAt: null,
      completedAt: null,
      updatedAt: now
    };

    await this.persistJob(job);

    const activeCtx = getOrgContext() || {
      organizationId,
      actorUserId: ownerUserId || null,
      isPilotRoute: true
    };

    // Process asynchronously via microtask/event-loop queue while preserving org context
    setImmediate(() => {
      runWithOrgContext(activeCtx, () =>
        this.processBatchJob(batchId, organizationId).catch((err) => {
          console.error(
            `[BatchAuditService] Unhandled batch error (${batchId}):`,
            sanitizeLogMessage(err?.message || String(err), organizationId)
          );
        })
      );
    });

    return job;
  }

  public async processBatchJob(batchId: string, organizationId?: string | null): Promise<BatchAuditJobRecord> {
    const targetOrg = getCurrentOrgId(organizationId);
    const job = assertSameOrgOr404(await this.getBatchJob(batchId, targetOrg), 'Batch audit job', targetOrg);

    job.status = 'PROCESSING';
    job.startedAt = new Date().toISOString();
    job.updatedAt = job.startedAt;
    await this.persistJob(job);

    for (const bId of job.bundleIds) {
      try {
        await this.auditBundle(bId, undefined, targetOrg);
        job.succeededBundles += 1;
      } catch (err: any) {
        const msg = sanitizeLogMessage(err?.message || 'Audit processing failed', targetOrg);
        job.failedBundles += 1;
        job.errors.push({ bundleId: bId, message: msg });
        const bundle = await this.getBundle(bId, targetOrg);
        if (bundle && bundle.status !== 'FAILED') {
          bundle.errorMessage = msg;
          await this.transitionStatus(bId, 'FAILED', msg, targetOrg).catch(() => {});
        }
      } finally {
        job.processedBundles += 1;
        job.updatedAt = new Date().toISOString();
        await this.persistJob(job);
      }
    }

    job.completedAt = new Date().toISOString();
    job.updatedAt = job.completedAt;
    if (job.failedBundles === 0) {
      job.status = 'COMPLETED';
    } else if (job.succeededBundles > 0) {
      job.status = 'COMPLETED_WITH_ERRORS';
    } else {
      job.status = 'FAILED';
    }

    await this.persistJob(job);
    return job;
  }

  public async getBatchJob(batchId: string, organizationId?: string | null): Promise<BatchAuditJobRecord | null> {
    const targetOrg = getCurrentOrgId(organizationId);
    if (this.memoryJobs.has(batchId)) {
      const mem = this.memoryJobs.get(batchId)!;
      return (mem.organizationId || 'org_default_public') === targetOrg ? mem : null;
    }
    if (mongoose.connection.readyState === 1) {
      const doc = await BatchAuditJob.findOne({ batchId, organizationId: targetOrg }).lean();
      if (doc) {
        this.memoryJobs.set(batchId, doc as any);
        return doc as any;
      }
    }
    return null;
  }

  /**
   * Generates an Excel-ready UTF-8 BOM CSV export of claim bundles, predicted vs actual payouts, and deduction codes.
   */
  public async exportBundlesCsv(batchId?: string, organizationId?: string | null): Promise<string> {
    const targetOrg = getCurrentOrgId(organizationId);
    if (batchId) {
      assertSameOrgOr404(await this.getBatchJob(batchId, targetOrg), 'Batch audit job', targetOrg);
    }
    const bundles = await this.listBundles({
      ...(batchId ? { batchId } : {}),
      organizationId: targetOrg
    });
    const headers = [
      'Bundle ID',
      'Batch ID',
      'Claim Reference',
      'Hospital Name',
      'TPA',
      'Insurer',
      'Procedure',
      'Admission Date',
      'Discharge Date',
      'Bundle Status',
      'Linked Claim ID',
      'Total Billed (INR)',
      'Predicted Insurer Payable (INR)',
      'Predicted Non-Payables (INR)',
      'Predicted Proportionate Disallowance (INR)',
      'Predicted Deductible (INR)',
      'Predicted Co-Pay (INR)',
      'Actual TPA Approved (INR)',
      'Prediction Error (%)',
      'Matched Deduction Lines',
      'Missed Deduction Lines',
      'Avoidable / Disputable Deductions (INR)',
      'Deduction Reason Codes',
      'Review Reasons'
    ];

    const rows: string[] = [headers.map(csvEscape).join(',')];

    for (const b of bundles) {
      const claim = b.claimId ? await claimWorkflowService.getClaim(b.claimId) : null;
      const led = claim?.ledger;
      const act = claim?.actualSettlement;
      const rec = b.deductionReconciliation;
      const codes = rec
        ? Object.keys(rec.breakdownByReasonCode || {}).join('; ')
        : (b.actualDeductions || []).map((d) => d.reasonCode).filter(Boolean).join('; ');

      rows.push(
        [
          b.bundleId,
          b.batchId || '',
          b.claimReferenceNumber || '',
          b.hospitalName,
          b.tpaName || '',
          b.insurerName || '',
          b.procedureName || '',
          b.admissionDate || '',
          b.dischargeDate || '',
          b.status,
          b.claimId || '',
          led ? paiseToRupees(led.totalClaimedPaise) : '',
          led ? paiseToRupees(led.finalInsurerPayablePaise) : '',
          led ? paiseToRupees(led.totalExcludedNonPayablePaise) : '',
          led ? paiseToRupees(led.totalProportionateDisallowancePaise) : '',
          led ? paiseToRupees(led.appliedDeductiblePaise) : '',
          led ? paiseToRupees(led.appliedCopayPaise) : '',
          act ? paiseToRupees(act.actualApprovedPaise) : '',
          act ? act.predictionErrorPercent : '',
          rec ? rec.matchedCount : '',
          rec ? rec.missedByEngineCount : '',
          rec ? paiseToRupees(rec.potentiallyAvoidablePaise) : '',
          codes,
          (claim?.reviewReasons || []).join('; ')
        ]
          .map(csvEscape)
          .join(',')
      );
    }

    return '\uFEFF' + rows.join('\r\n');
  }

  /**
   * Purges all ClaimBundle, BatchAuditJob, and staged bill queue payloads belonging to an organization.
   */
  public async purgeForOrg(organizationId: string): Promise<{
    deletedBundles: number;
    deletedBatchJobs: number;
    clearedStagedPayloads: number;
    linkedClaimIds: string[];
  }> {
    const linkedClaimIds: string[] = [];
    let memBundlesDeleted = 0;
    for (const [bId, bundle] of Array.from(this.memoryBundles.entries())) {
      if ((bundle.organizationId || 'org_default_public') === organizationId) {
        if (bundle.claimId) linkedClaimIds.push(bundle.claimId);
        this.memoryBundles.delete(bId);
        if (this.stagedBillPayloads.has(bId)) {
          this.stagedBillPayloads.delete(bId);
        }
        memBundlesDeleted += 1;
      }
    }

    let memJobsDeleted = 0;
    for (const [jobId, job] of Array.from(this.memoryJobs.entries())) {
      if ((job.organizationId || 'org_default_public') === organizationId) {
        for (const bId of job.bundleIds || []) {
          this.stagedBillPayloads.delete(bId);
        }
        this.memoryJobs.delete(jobId);
        memJobsDeleted += 1;
      }
    }

    let dbBundlesDeleted = 0;
    let dbJobsDeleted = 0;
    if (mongoose.connection.readyState === 1) {
      const dbBundles = await ClaimBundle.find({ organizationId }, { claimId: 1, bundleId: 1 }).lean();
      for (const d of dbBundles) {
        if (d.claimId && !linkedClaimIds.includes(d.claimId)) {
          linkedClaimIds.push(d.claimId);
        }
        this.stagedBillPayloads.delete(d.bundleId);
      }
      const bRes = await ClaimBundle.deleteMany({ organizationId });
      const jRes = await BatchAuditJob.deleteMany({ organizationId });
      dbBundlesDeleted = bRes.deletedCount || 0;
      dbJobsDeleted = jRes.deletedCount || 0;
    }

    return {
      deletedBundles: Math.max(memBundlesDeleted, dbBundlesDeleted),
      deletedBatchJobs: Math.max(memJobsDeleted, dbJobsDeleted),
      clearedStagedPayloads: this.stagedBillPayloads.size === 0 ? memBundlesDeleted : 0,
      linkedClaimIds
    };
  }
}

export const batchAuditService = new BatchAuditService();
