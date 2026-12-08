import mongoose, { Schema } from 'mongoose';
import { ClaimBundleRecord } from '../types/claimBundle.js';

export interface ClaimBundleModelType extends Omit<ClaimBundleRecord, '_id'> {
  _id: string;
}

const BundleDocumentSlotSchema = new Schema(
  {
    documentId: { type: String, default: null },
    filename: { type: String, required: true },
    mimeType: { type: String, required: true },
    contentHashSha256: { type: String, default: null },
    uploadedAt: { type: String, required: true }
  },
  { _id: false }
);

const BundleStatusHistorySchema = new Schema(
  {
    status: {
      type: String,
      enum: ['UPLOADED', 'EXTRACTED', 'NEEDS_REVIEW', 'AUDITED', 'CALIBRATED', 'FAILED'],
      required: true
    },
    timestamp: { type: String, required: true },
    note: { type: String, default: null }
  },
  { _id: false }
);

const ActualDeductionLineSchema = new Schema(
  {
    lineId: { type: String, default: null },
    itemDescription: { type: String, required: true },
    deductedAmountPaise: { type: Number, required: true },
    rawReasonText: { type: String, required: true },
    reasonCode: { type: String, default: 'OTHER_UNCLASSIFIED' },
    isDisputable: { type: Boolean, default: false }
  },
  { _id: false }
);

const ClaimBundleSchema = new Schema<ClaimBundleModelType>(
  {
    _id: { type: String, required: true },
    bundleId: { type: String, required: true, unique: true, index: true },
    organizationId: { type: String, required: true, default: 'org_default_public', index: true },
    batchId: { type: String, default: null, index: true },
    ownerUserId: { type: String, default: null, index: true },
    hospitalName: { type: String, required: true },
    claimReferenceNumber: { type: String, default: null, index: true },
    tpaName: { type: String, default: null },
    insurerName: { type: String, default: null },
    procedureName: { type: String, default: null },
    policyFamilyId: { type: String, default: null },
    policyId: { type: String, default: null },
    admissionDate: { type: String, default: null },
    dischargeDate: { type: String, default: null },
    treatmentDate: { type: String, default: null },
    status: {
      type: String,
      enum: ['UPLOADED', 'EXTRACTED', 'NEEDS_REVIEW', 'AUDITED', 'CALIBRATED', 'FAILED'],
      required: true,
      default: 'UPLOADED',
      index: true
    },
    statusHistory: { type: [BundleStatusHistorySchema], default: [] },
    documents: {
      type: {
        bill: { type: BundleDocumentSlotSchema, default: null },
        preAuthLetter: { type: BundleDocumentSlotSchema, default: null },
        queryLetters: { type: [BundleDocumentSlotSchema], default: [] },
        settlementLetter: { type: BundleDocumentSlotSchema, default: null },
        dischargeSummary: { type: BundleDocumentSlotSchema, default: null },
        policyDocument: { type: BundleDocumentSlotSchema, default: null }
      },
      default: () => ({ queryLetters: [] })
    },
    claimId: { type: String, default: null, index: true },
    actualDeductions: { type: [ActualDeductionLineSchema], default: [] },
    deductionReconciliation: { type: Schema.Types.Mixed, default: null },
    errorMessage: { type: String, default: null }
  },
  {
    timestamps: true,
    _id: false
  }
);

export const ClaimBundle = mongoose.model<ClaimBundleModelType>('ClaimBundle', ClaimBundleSchema);
