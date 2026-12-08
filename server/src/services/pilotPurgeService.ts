import fs from 'fs';
import os from 'os';
import path from 'path';
import mongoose from 'mongoose';
import { fileURLToPath } from 'url';
import { ClaimBundle } from '../models/ClaimBundle.js';
import { BatchAuditJob } from '../models/BatchAuditJob.js';
import { SavedDocument } from '../models/SavedDocument.js';
import { ClaimAssessment } from '../models/Claim.js';
import { PilotAccessLog } from '../models/PilotAccessLog.js';
import { Policy } from '../models/Policy.js';
import { batchAuditService } from './batchAuditService.js';
import { claimWorkflowService } from './claimWorkflowService.js';
import { documentStorageService } from './documentStorageService.js';
import { pilotAccessLogService } from './pilotAccessLogService.js';
import { orgLlmOutputCache } from './aiPrivacyGate.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_UPLOADS_DIR = path.resolve(__dirname, '../../uploads');

export interface OrgPurgeVerification {
  organizationId: string;
  claimBundlesRemaining: number;
  batchJobsRemaining: number;
  savedDocumentsRemaining: number;
  claimsRemaining: number;
  policiesRemaining: number;
  accessLogsRemaining: number;
  gridFsFilesRemaining: number;
  gridFsChunksRemaining: number;
  llmCacheEntriesRemaining: number;
  tempUploadFilesRemaining: number;
  allZero: boolean;
}

export interface OrgPurgeReceipt {
  organizationId: string;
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
    accessLogs: number;
  };
  verification: OrgPurgeVerification;
}

function purgeOrgTempFiles(organizationId: string, linkedPolicyIds: string[]): number {
  let deleted = 0;
  const safePrefix = `${organizationId.replace(/[^a-zA-Z0-9._-]/g, '_')}__`;

  if (fs.existsSync(SERVER_UPLOADS_DIR)) {
    for (const file of fs.readdirSync(SERVER_UPLOADS_DIR)) {
      const matchesPrefix = file.startsWith(safePrefix);
      const matchesPolicy = linkedPolicyIds.some((pid) => file.startsWith(`${pid}.`) || file.includes(pid));
      if (matchesPrefix || matchesPolicy) {
        try {
          fs.unlinkSync(path.join(SERVER_UPLOADS_DIR, file));
          deleted += 1;
        } catch {
          // ignore
        }
      }
    }
  }

  const orgTmpDir = path.join(os.tmpdir(), `sehatsure_pilot_${organizationId.replace(/[^a-zA-Z0-9._-]/g, '_')}`);
  if (fs.existsSync(orgTmpDir)) {
    fs.rmSync(orgTmpDir, { recursive: true, force: true });
    deleted += 1;
  }

  return deleted;
}

function countRemainingOrgTempFiles(organizationId: string): number {
  let count = 0;
  const safePrefix = `${organizationId.replace(/[^a-zA-Z0-9._-]/g, '_')}__`;
  if (fs.existsSync(SERVER_UPLOADS_DIR)) {
    for (const file of fs.readdirSync(SERVER_UPLOADS_DIR)) {
      if (file.startsWith(safePrefix)) count += 1;
    }
  }
  const orgTmpDir = path.join(os.tmpdir(), `sehatsure_pilot_${organizationId.replace(/[^a-zA-Z0-9._-]/g, '_')}`);
  if (fs.existsSync(orgTmpDir)) count += 1;
  return count;
}

export async function verifyOrgPurged(organizationId: string): Promise<OrgPurgeVerification> {
  const bundlesInList = (await batchAuditService.listBundles({ organizationId })).length;

  let claimBundlesRemaining = bundlesInList;
  let batchJobsRemaining = 0;
  let savedDocumentsRemaining = 0;
  let claimsRemaining = 0;
  let policiesRemaining = 0;
  let accessLogsRemaining = await pilotAccessLogService.countForOrg(organizationId);
  let gridFsFilesRemaining = 0;
  let gridFsChunksRemaining = 0;

  if (mongoose.connection.readyState === 1) {
    claimBundlesRemaining = Math.max(
      claimBundlesRemaining,
      await ClaimBundle.countDocuments({ organizationId })
    );
    batchJobsRemaining = await BatchAuditJob.countDocuments({ organizationId });
    savedDocumentsRemaining = await SavedDocument.countDocuments({ organizationId });
    claimsRemaining = await ClaimAssessment.countDocuments({ organizationId });
    policiesRemaining = await Policy.countDocuments({ organizationId });
    accessLogsRemaining = Math.max(
      accessLogsRemaining,
      await PilotAccessLog.countDocuments({ organizationId })
    );

    const db = mongoose.connection.db;
    if (db) {
      const files = await db
        .collection('documents.files')
        .find({ 'metadata.organizationId': organizationId }, { projection: { _id: 1 } })
        .toArray();
      gridFsFilesRemaining = files.length;
      if (files.length > 0) {
        gridFsChunksRemaining = await db
          .collection('documents.chunks')
          .countDocuments({ files_id: { $in: files.map((f) => f._id) } });
      }
    }
  }

  const llmCacheEntriesRemaining = orgLlmOutputCache.countForOrg(organizationId);
  const tempUploadFilesRemaining = countRemainingOrgTempFiles(organizationId);

  const allZero =
    claimBundlesRemaining === 0 &&
    batchJobsRemaining === 0 &&
    savedDocumentsRemaining === 0 &&
    claimsRemaining === 0 &&
    policiesRemaining === 0 &&
    accessLogsRemaining === 0 &&
    gridFsFilesRemaining === 0 &&
    gridFsChunksRemaining === 0 &&
    llmCacheEntriesRemaining === 0 &&
    tempUploadFilesRemaining === 0;

  return {
    organizationId,
    claimBundlesRemaining,
    batchJobsRemaining,
    savedDocumentsRemaining,
    claimsRemaining,
    policiesRemaining,
    accessLogsRemaining,
    gridFsFilesRemaining,
    gridFsChunksRemaining,
    llmCacheEntriesRemaining,
    tempUploadFilesRemaining,
    allZero
  };
}

/**
 * Executes a full hard-purge across Mongo collections, GridFS files/chunks,
 * disk temp/storage files, queued batch payloads, cached LLM outputs, and org access logs.
 */
export async function purgeOrganizationPilotData(organizationId: string): Promise<OrgPurgeReceipt> {
  if (!organizationId || !organizationId.trim()) {
    throw new Error('organizationId is required to purge pilot data.');
  }
  const cleanOrg = organizationId.trim();

  // Collect policyIds linked to org before deleting policies/bundles
  const linkedPolicyIds: string[] = [];
  if (mongoose.connection.readyState === 1) {
    const orgPolicies = await Policy.find({ organizationId: cleanOrg }, { _id: 1 }).lean();
    for (const p of orgPolicies) linkedPolicyIds.push(String(p._id));
  }

  const bundleRes = await batchAuditService.purgeForOrg(cleanOrg);
  const claimsDeleted = await claimWorkflowService.purgeForOrg(cleanOrg, bundleRes.linkedClaimIds);
  const docRes = await documentStorageService.purgeForOrg(cleanOrg);
  const tempUploadFilesDeleted = purgeOrgTempFiles(cleanOrg, linkedPolicyIds);

  let policiesDeleted = 0;
  if (mongoose.connection.readyState === 1) {
    const pRes = await Policy.deleteMany({ organizationId: cleanOrg });
    policiesDeleted = pRes.deletedCount || 0;
  }

  const llmCacheEntriesDeleted = orgLlmOutputCache.purgeOrg(cleanOrg);
  const accessLogsDeleted = await pilotAccessLogService.purgeForOrg(cleanOrg);

  const verification = await verifyOrgPurged(cleanOrg);

  return {
    organizationId: cleanOrg,
    purgedAt: new Date().toISOString(),
    deleted: {
      claimBundles: bundleRes.deletedBundles,
      batchJobs: bundleRes.deletedBatchJobs,
      claims: claimsDeleted,
      savedDocuments: docRes.deletedDocuments,
      gridFsFiles: docRes.deletedGridFsFiles,
      gridFsChunks: docRes.deletedGridFsChunks,
      diskStorageFiles: docRes.deletedDiskFiles,
      tempUploadFiles: tempUploadFilesDeleted,
      policies: policiesDeleted,
      llmCacheEntries: llmCacheEntriesDeleted,
      accessLogs: accessLogsDeleted
    },
    verification
  };
}
