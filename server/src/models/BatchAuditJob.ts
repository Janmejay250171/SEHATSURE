import mongoose, { Schema } from 'mongoose';
import { BatchAuditJobRecord } from '../types/claimBundle.js';

export interface BatchAuditJobModelType extends Omit<BatchAuditJobRecord, '_id'> {
  _id: string;
}

const BatchAuditJobSchema = new Schema<BatchAuditJobModelType>(
  {
    _id: { type: String, required: true },
    batchId: { type: String, required: true, unique: true, index: true },
    organizationId: { type: String, required: true, default: 'org_default_public', index: true },
    ownerUserId: { type: String, default: null, index: true },
    hospitalName: { type: String, required: true },
    status: {
      type: String,
      enum: ['QUEUED', 'PROCESSING', 'COMPLETED', 'COMPLETED_WITH_ERRORS', 'FAILED'],
      required: true,
      default: 'QUEUED',
      index: true
    },
    totalBundles: { type: Number, required: true, default: 0 },
    processedBundles: { type: Number, required: true, default: 0 },
    succeededBundles: { type: Number, required: true, default: 0 },
    failedBundles: { type: Number, required: true, default: 0 },
    bundleIds: { type: [String], default: [] },
    errors: {
      type: [
        {
          bundleId: String,
          message: String
        }
      ],
      default: []
    },
    startedAt: { type: String, default: null },
    completedAt: { type: String, default: null }
  },
  {
    timestamps: true,
    _id: false,
    suppressReservedKeysWarning: true
  }
);

export const BatchAuditJob = mongoose.model<BatchAuditJobModelType>('BatchAuditJob', BatchAuditJobSchema);
