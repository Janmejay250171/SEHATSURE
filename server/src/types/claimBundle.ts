import { MoneyMinor } from './claim.js';

export type ClaimBundleStatus =
  | 'UPLOADED'
  | 'EXTRACTED'
  | 'NEEDS_REVIEW'
  | 'AUDITED'
  | 'CALIBRATED'
  | 'FAILED';

export type BatchJobStatus =
  | 'QUEUED'
  | 'PROCESSING'
  | 'COMPLETED'
  | 'COMPLETED_WITH_ERRORS'
  | 'FAILED';

export type DeductionReasonCode =
  | 'IRDAI_NON_PAYABLE'
  | 'ROOM_RENT_EXCESS'
  | 'PROPORTIONATE_DEDUCTION'
  | 'PACKAGE_EXCEEDED'
  | 'TARIFF_EXCESS'
  | 'SUBLIMIT_CAP'
  | 'COPAY_DEDUCTION'
  | 'DEDUCTIBLE_APPLIED'
  | 'POLICY_EXCLUSION'
  | 'DOCUMENTATION_DEFICIENCY'
  | 'MEDICAL_NECESSITY_DISALLOWED'
  | 'OTHER_UNCLASSIFIED';

export interface BundleDocumentSlot {
  documentId?: string | null;
  filename: string;
  mimeType: string;
  contentHashSha256?: string | null;
  uploadedAt: string;
}

export interface BundleDocumentsMap {
  bill?: BundleDocumentSlot | null;
  preAuthLetter?: BundleDocumentSlot | null;
  queryLetters: BundleDocumentSlot[];
  settlementLetter?: BundleDocumentSlot | null;
  dischargeSummary?: BundleDocumentSlot | null;
  policyDocument?: BundleDocumentSlot | null;
}

export interface BundleStatusHistoryEntry {
  status: ClaimBundleStatus;
  timestamp: string;
  note?: string | null;
}

export interface ActualDeductionLine {
  lineId?: string;
  itemDescription: string;
  deductedAmountPaise: MoneyMinor;
  rawReasonText: string;
  reasonCode?: DeductionReasonCode;
  isDisputable?: boolean;
}

export interface DeductionLineMatch {
  matchId: string;
  reasonCode: DeductionReasonCode;
  predictedDescription: string | null;
  actualDescription: string | null;
  predictedDeductionPaise: MoneyMinor;
  actualDeductionPaise: MoneyMinor;
  variancePaise: MoneyMinor;
  matchStatus: 'MATCHED' | 'MISSED_BY_ENGINE' | 'OVER_PREDICTED_BY_ENGINE';
  similarityScore: number;
  isPotentiallyAvoidable: boolean;
}

export interface DeductionReconciliationSummary {
  reconciledAt: string;
  totalPredictedDeductionsPaise: MoneyMinor;
  totalActualDeductionsPaise: MoneyMinor;
  matchedCount: number;
  missedByEngineCount: number;
  overPredictedByEngineCount: number;
  potentiallyAvoidablePaise: MoneyMinor;
  breakdownByReasonCode: Record<
    string,
    {
      predictedPaise: MoneyMinor;
      actualPaise: MoneyMinor;
      count: number;
    }
  >;
  lineMatches: DeductionLineMatch[];
}

export interface ClaimBundleRecord {
  bundleId: string;
  organizationId: string;
  batchId?: string | null;
  ownerUserId?: string | null;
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
  status: ClaimBundleStatus;
  statusHistory: BundleStatusHistoryEntry[];
  documents: BundleDocumentsMap;
  claimId?: string | null;
  actualDeductions: ActualDeductionLine[];
  deductionReconciliation?: DeductionReconciliationSummary | null;
  errorMessage?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface BatchAuditJobRecord {
  batchId: string;
  organizationId: string;
  ownerUserId?: string | null;
  hospitalName: string;
  status: BatchJobStatus;
  totalBundles: number;
  processedBundles: number;
  succeededBundles: number;
  failedBundles: number;
  bundleIds: string[];
  errors: Array<{ bundleId: string; message: string }>;
  createdAt: string;
  startedAt?: string | null;
  completedAt?: string | null;
  updatedAt: string;
}
