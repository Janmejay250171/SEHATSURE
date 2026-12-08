import mongoose, { Schema } from 'mongoose';

export interface PurgeCertificateRecord {
  _id?: string;
  certificateId: string;
  organizationId: string;
  operator: string;
  purgedAt: string;
  deleted: {
    claimBundles: number;
    batchJobs: number;
    claims: number;
    savedDocuments: number;
    gridFsFiles: number;
    gridFsChunks: number;
    diskStorageFiles: number;
    tempUploadFiles: number;
    policies: number;
    llmCacheEntries: number;
  };
  accessLogsPreserved: number;
  verification: {
    claimBundlesRemaining: number;
    batchJobsRemaining: number;
    savedDocumentsRemaining: number;
    claimsRemaining: number;
    policiesRemaining: number;
    gridFsFilesRemaining: number;
    gridFsChunksRemaining: number;
    llmCacheEntriesRemaining: number;
    tempUploadFilesRemaining: number;
    allZero: boolean;
  };
}

const PurgeCertificateSchema = new Schema<PurgeCertificateRecord>(
  {
    _id: { type: String, required: true },
    certificateId: { type: String, required: true, unique: true, index: true },
    organizationId: { type: String, required: true, index: true },
    operator: { type: String, required: true },
    purgedAt: { type: String, required: true, index: true },
    deleted: { type: Schema.Types.Mixed, required: true },
    accessLogsPreserved: { type: Number, required: true, default: 0 },
    verification: { type: Schema.Types.Mixed, required: true }
  },
  {
    timestamps: false,
    _id: false
  }
);

export const PurgeCertificate = mongoose.model<PurgeCertificateRecord>(
  'PurgeCertificate',
  PurgeCertificateSchema
);
