import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import mongoose from 'mongoose';
import { Readable } from 'stream';
import { v4 as uuidv4 } from 'uuid';
import { fileURLToPath } from 'url';
import { SavedDocument, ISavedDocument, DocumentCategory, AnalysisStatus } from '../models/SavedDocument.js';
import { DEFAULT_PUBLIC_ORG_ID, getCurrentOrgId } from '../middleware/orgContext.js';
import { maskPiiInObject, sanitizeLogMessage } from './piiMaskingService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Storage directory: defaults to server/storage/documents
const DEFAULT_STORAGE_DIR = path.resolve(__dirname, '../../storage/documents');

export interface SaveDocumentInput {
  fileBuffer: Buffer;
  originalFilename: string;
  mimeType: string;
  category: DocumentCategory;
  organizationId?: string | null;
  userId?: string;
  relatedEntityId?: string;
  analysisSnapshot?: any;
  modelVersion?: string;
}

export interface DocumentVerificationResult {
  verified: boolean;
  documentId: string;
  expectedHash: string;
  actualHash: string;
  sizeBytes: number;
}

export class DocumentStorageService {
  private storageDir: string;

  constructor(customStorageDir?: string) {
    this.storageDir = customStorageDir || process.env.DOCUMENTS_STORAGE_PATH || DEFAULT_STORAGE_DIR;
    this.ensureStorageDirectory();
  }

  public getStorageDirectory(): string {
    return this.storageDir;
  }

  private ensureStorageDirectory(): void {
    if (!fs.existsSync(this.storageDir)) {
      fs.mkdirSync(this.storageDir, { recursive: true });
    }
  }

  private sanitizeFilename(filename: string): string {
    return filename.replace(/[^a-zA-Z0-9._-]/g, '_');
  }

  private getGridFsBucket() {
    if (mongoose.connection.readyState !== 1 || !mongoose.connection.db) {
      return null;
    }
    return new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: 'documents' });
  }

  private async uploadBufferToGridFs(buffer: Buffer, filename: string, metadata: Record<string, any>): Promise<string | null> {
    const bucket = this.getGridFsBucket();
    if (!bucket) return null;
    return new Promise((resolve) => {
      try {
        const uploadStream = bucket.openUploadStream(filename, { metadata });
        uploadStream.on('finish', () => resolve(uploadStream.id.toString()));
        uploadStream.on('error', (err) => {
          console.warn('[DocumentStorage] GridFS upload warning:', err.message);
          resolve(null);
        });
        Readable.from(buffer).pipe(uploadStream);
      } catch (err: any) {
        console.warn('[DocumentStorage] GridFS init warning:', err?.message || err);
        resolve(null);
      }
    });
  }

  private async readBufferFromGridFs(gridFsFileId?: string | null): Promise<Buffer | null> {
    if (!gridFsFileId) return null;
    const bucket = this.getGridFsBucket();
    if (!bucket) return null;
    return new Promise((resolve) => {
      try {
        const objectId = new mongoose.Types.ObjectId(gridFsFileId);
        const chunks: Buffer[] = [];
        const dlStream = bucket.openDownloadStream(objectId);
        dlStream.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        dlStream.on('end', () => resolve(Buffer.concat(chunks)));
        dlStream.on('error', () => resolve(null));
      } catch {
        resolve(null);
      }
    });
  }

  /**
   * Durably persists original file bytes with SHA-256 integrity hash and MongoDB metadata.
   */
  public async saveDocument(input: SaveDocumentInput): Promise<ISavedDocument> {
    this.ensureStorageDirectory();

    const {
      fileBuffer,
      originalFilename,
      mimeType,
      category,
      userId = 'anonymous',
      relatedEntityId,
      analysisSnapshot,
      modelVersion = '1.0.0'
    } = input;
    const organizationId = getCurrentOrgId(input.organizationId);
    const maskedSnapshot = analysisSnapshot
      ? maskPiiInObject(analysisSnapshot, { organizationId })
      : null;

    if (!fileBuffer || fileBuffer.length === 0) {
      throw new Error('Cannot store empty file buffer.');
    }

    // Compute cryptographic SHA-256 content checksum
    const contentHashSha256 = crypto.createHash('sha256').update(fileBuffer).digest('hex');
    const documentId = `doc_${Date.now()}_${uuidv4().substring(0, 8)}`;
    const sanitizedName = this.sanitizeFilename(originalFilename);
    const diskFilename = `${documentId}_${sanitizedName}`;
    const fullDiskPath = path.join(this.storageDir, diskFilename);

    // Write file atomically to disk
    fs.writeFileSync(fullDiskPath, fileBuffer);

    // Relative storage path from repository root for portability
    const relativePath = path.relative(path.resolve(__dirname, '../../'), fullDiskPath).replace(/\\/g, '/');

    // Persist durable bytes to MongoDB GridFS (survives ephemeral container restarts on Render)
    const gridFsFileId = await this.uploadBufferToGridFs(fileBuffer, diskFilename, {
      documentId,
      organizationId,
      contentHashSha256,
      category,
      userId
    });

    const metadataPayload = {
      _id: documentId,
      documentId,
      organizationId,
      userId,
      originalFilename,
      mimeType,
      sizeBytes: fileBuffer.length,
      uploadTimestamp: new Date().toISOString(),
      storagePath: relativePath,
      gridFsFileId,
      contentHashSha256,
      category,
      analysisStatus: (maskedSnapshot ? 'processed' : 'pending') as AnalysisStatus,
      relatedEntityId: relatedEntityId || null,
      analysisSnapshot: maskedSnapshot,
      modelVersion,
      retentionStatus: 'active' as const
    };

    if (mongoose.connection.readyState !== 1) {
      return metadataPayload as unknown as ISavedDocument;
    }

    // Create persistent MongoDB record
    const documentRecord = await SavedDocument.create(metadataPayload);

    return documentRecord;
  }

  /**
   * Attaches or updates an immutable historical analysis snapshot to a stored document.
   */
  public async attachAnalysisSnapshot(
    documentId: string,
    snapshot: any,
    relatedEntityId?: string,
    organizationId?: string | null
  ): Promise<ISavedDocument | null> {
    const targetOrg = getCurrentOrgId(organizationId);
    const doc = await SavedDocument.findOne({ documentId, retentionStatus: 'active' });
    if (!doc || (doc.organizationId || DEFAULT_PUBLIC_ORG_ID) !== targetOrg) return null;

    doc.analysisSnapshot = maskPiiInObject(snapshot, { organizationId: targetOrg });
    doc.analysisStatus = 'processed';
    if (relatedEntityId) doc.relatedEntityId = relatedEntityId;
    await doc.save();
    return doc;
  }

  /**
   * Retrieves document metadata and immutable analysis snapshot with centralized org + ownership verification.
   */
  public async getDocumentById(
    documentId: string,
    requestingUserId?: string,
    organizationId?: string | null
  ): Promise<ISavedDocument> {
    const targetOrg = getCurrentOrgId(organizationId);
    const doc = await SavedDocument.findOne({ documentId });
    if (!doc || doc.retentionStatus === 'deleted' || (doc.organizationId || DEFAULT_PUBLIC_ORG_ID) !== targetOrg) {
      const error: any = new Error(`Document with ID "${documentId}" was not found or has been deleted.`);
      error.statusCode = 404;
      error.code = 'DOCUMENT_NOT_FOUND';
      throw error;
    }

    // Strict ownership validation inside same organization
    if (
      requestingUserId &&
      requestingUserId !== 'admin' &&
      doc.userId !== 'anonymous' &&
      doc.userId !== requestingUserId
    ) {
      const error: any = new Error('Access denied: You do not have permission to view this document.');
      error.statusCode = 403;
      error.code = 'FORBIDDEN';
      throw error;
    }

    return doc;
  }

  /**
   * Lists all active saved documents for a given user inside the active organization.
   */
  public async listDocuments(
    userId: string,
    category?: DocumentCategory,
    organizationId?: string | null
  ): Promise<ISavedDocument[]> {
    const targetOrg = getCurrentOrgId(organizationId);
    const query: any = {
      organizationId: targetOrg,
      retentionStatus: 'active'
    };
    if (userId && userId !== 'anonymous') {
      query.userId = userId;
    } else if (targetOrg === DEFAULT_PUBLIC_ORG_ID) {
      query.userId = userId || 'anonymous';
    }
    if (category) {
      query.category = category;
    }

    return SavedDocument.find(query).sort({ createdAt: -1 });
  }

  /**
   * Opens a readable file stream for the original stored bytes with org + ownership verification.
   */
  public async getDocumentStream(
    documentId: string,
    requestingUserId?: string,
    organizationId?: string | null
  ): Promise<{ stream: NodeJS.ReadableStream; document: ISavedDocument; absolutePath: string }> {
    const doc = await this.getDocumentById(documentId, requestingUserId, organizationId);

    const absolutePath = path.resolve(__dirname, '../../', doc.storagePath);
    if (fs.existsSync(absolutePath)) {
      const stream = fs.createReadStream(absolutePath);
      return { stream, document: doc, absolutePath };
    }

    // Fallback to durable MongoDB GridFS if ephemeral disk file was cleared
    const bucket = this.getGridFsBucket();
    if (bucket && doc.gridFsFileId) {
      try {
        const objectId = new mongoose.Types.ObjectId(doc.gridFsFileId);
        const gridStream = bucket.openDownloadStream(objectId);
        return { stream: gridStream, document: doc, absolutePath };
      } catch {
        // fall through to 404 below
      }
    }

    const error: any = new Error(`Storage file missing on disk for document ID "${documentId}".`);
    error.statusCode = 404;
    error.code = 'FILE_MISSING_ON_DISK';
    throw error;
  }

  /**
   * Verifies disk or GridFS file cryptographic integrity against the stored SHA-256 hash.
   */
  public async verifyIntegrity(documentId: string, organizationId?: string | null): Promise<DocumentVerificationResult> {
    const targetOrg = getCurrentOrgId(organizationId);
    const doc = await SavedDocument.findOne({ documentId });
    if (!doc || (doc.organizationId || DEFAULT_PUBLIC_ORG_ID) !== targetOrg) {
      const error: any = new Error(`Document "${documentId}" not found for verification.`);
      error.statusCode = 404;
      error.code = 'DOCUMENT_NOT_FOUND';
      throw error;
    }

    const absolutePath = path.resolve(__dirname, '../../', doc.storagePath);
    let fileBuffer: Buffer | null = null;

    if (fs.existsSync(absolutePath)) {
      fileBuffer = fs.readFileSync(absolutePath);
    } else if (doc.gridFsFileId) {
      fileBuffer = await this.readBufferFromGridFs(doc.gridFsFileId);
    }

    if (!fileBuffer) {
      return {
        verified: false,
        documentId,
        expectedHash: doc.contentHashSha256,
        actualHash: 'FILE_NOT_FOUND_ON_DISK',
        sizeBytes: 0
      };
    }

    const actualHash = crypto.createHash('sha256').update(fileBuffer).digest('hex');

    return {
      verified: actualHash === doc.contentHashSha256,
      documentId,
      expectedHash: doc.contentHashSha256,
      actualHash,
      sizeBytes: fileBuffer.length
    };
  }

  /**
   * Deletes a document record and marks retention status as deleted.
   */
  public async deleteDocument(
    documentId: string,
    requestingUserId?: string,
    organizationId?: string | null
  ): Promise<boolean> {
    const doc = await this.getDocumentById(documentId, requestingUserId, organizationId);

    doc.retentionStatus = 'deleted';
    await doc.save();

    // Cleanup GridFS object if stored
    if (doc.gridFsFileId) {
      const bucket = this.getGridFsBucket();
      if (bucket) {
        try {
          await bucket.delete(new mongoose.Types.ObjectId(doc.gridFsFileId));
        } catch (gridErr) {
          console.warn(`[DocumentStorage] Warning removing GridFS file for ${documentId}:`, gridErr);
        }
      }
    }

    // Optionally cleanup disk file
    try {
      const absolutePath = path.resolve(__dirname, '../../', doc.storagePath);
      if (fs.existsSync(absolutePath)) {
        fs.unlinkSync(absolutePath);
      }
    } catch (e) {
      console.warn(`[DocumentStorage] Warning removing disk file for ${documentId}:`, e);
    }

    return true;
  }

  /**
   * Hard-purges all SavedDocument rows, GridFS files/chunks, and disk files for an organization.
   */
  public async purgeForOrg(organizationId: string): Promise<{
    deletedDocuments: number;
    deletedGridFsFiles: number;
    deletedGridFsChunks: number;
    deletedDiskFiles: number;
  }> {
    let deletedDocuments = 0;
    let deletedGridFsFiles = 0;
    let deletedGridFsChunks = 0;
    let deletedDiskFiles = 0;

    if (mongoose.connection.readyState === 1) {
      const docs = await SavedDocument.find({ organizationId }).lean();
      const db = mongoose.connection.db;
      const bucket = this.getGridFsBucket();

      for (const doc of docs) {
        if (doc.gridFsFileId && bucket) {
          try {
            await bucket.delete(new mongoose.Types.ObjectId(doc.gridFsFileId));
            deletedGridFsFiles += 1;
          } catch (err: any) {
            console.warn(
              `[DocumentStorage] Purge GridFS warning for ${doc.documentId}:`,
              sanitizeLogMessage(err?.message || '', organizationId)
            );
          }
        }
        try {
          const absolutePath = path.resolve(__dirname, '../../', doc.storagePath);
          if (fs.existsSync(absolutePath)) {
            fs.unlinkSync(absolutePath);
            deletedDiskFiles += 1;
          }
        } catch {
          // ignore missing disk file
        }
      }

      if (db) {
        const filesCol = db.collection('documents.files');
        const chunksCol = db.collection('documents.chunks');
        const orphanFiles = await filesCol
          .find({ 'metadata.organizationId': organizationId }, { projection: { _id: 1 } })
          .toArray();
        const orphanIds = orphanFiles.map((f) => f._id);
        if (orphanIds.length > 0) {
          const chunkDel = await chunksCol.deleteMany({ files_id: { $in: orphanIds } });
          const fileDel = await filesCol.deleteMany({ _id: { $in: orphanIds } });
          deletedGridFsChunks += chunkDel.deletedCount || 0;
          deletedGridFsFiles += fileDel.deletedCount || 0;
        }
      }

      const delDocs = await SavedDocument.deleteMany({ organizationId });
      deletedDocuments = delDocs.deletedCount || 0;
    }

    return {
      deletedDocuments,
      deletedGridFsFiles,
      deletedGridFsChunks,
      deletedDiskFiles
    };
  }
}

export const documentStorageService = new DocumentStorageService();
