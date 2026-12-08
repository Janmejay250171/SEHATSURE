import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { v4 as uuidv4 } from 'uuid';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { Policy } from '../models/Policy.js';
import { User } from '../models/User.js';
import { geminiService } from '../services/geminiService.js';
import { applySchemeOverrides, applyTier2Defaults } from '../services/overrideService.js';
import { getMissingTier1Fields, getLowConfidenceFields } from '../schemas/policySchema.js';
import { DEMO_POLICIES } from '../utils/demoData.js';
import { normalizeExtractionPayload, normalizePartialPolicyUpdate } from '../services/normalizerService.js';
import { policyDocumentIngestionService } from '../services/policyDocumentIngestionService.js';
import { policySegmentationEngine } from '../services/policySegmentationEngine.js';
import { policyEvidenceValidator } from '../services/policyEvidenceValidator.js';
import { documentStorageService } from '../services/documentStorageService.js';
import { getUserFromRequest } from './authController.js';
import { getCurrentOrgId } from '../middleware/orgContext.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const uploadsDir = path.resolve(__dirname, '../../uploads');

if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

export async function uploadPolicy(req: Request, res: Response): Promise<void> {
  try {
    const file = req.file;
    if (!file) {
      res.status(400).json({
        error: {
          code: 'FILE_REQUIRED',
          message: 'Please provide a policy PDF file under field name "file".'
        }
      });
      return;
    }

    if (file.mimetype !== 'application/pdf' && !file.originalname.toLowerCase().endsWith('.pdf')) {
      res.status(415).json({
        error: {
          code: 'UNSUPPORTED_MEDIA_TYPE',
          message: 'Only PDF documents are supported.'
        }
      });
      return;
    }

    const organizationId = getCurrentOrgId();
    const policyId = `pol_${Date.now()}_${uuidv4().substring(0, 6)}`;
    const safeOrgPrefix = organizationId.replace(/[^a-zA-Z0-9._-]/g, '_');
    const tempFilename = `${safeOrgPrefix}__${policyId}.pdf`;
    const savedPdfPath = path.join(uploadsDir, tempFilename);
    fs.writeFileSync(savedPdfPath, file.buffer);

    // Phase 3: Multi-Page Document Ingestion & Structural Analysis
    const ingestionResult = await policyDocumentIngestionService.ingestPolicyPdf(file.buffer, file.originalname);
    const segments = policySegmentationEngine.segmentDocument(ingestionResult);
    const consolidated = policySegmentationEngine.consolidateExtraction(ingestionResult, segments);

    // AI Extraction (with fallback/enhancement from segmentation engine)
    const extraction = await geminiService.extractPolicy(file.buffer);
    const extractedData = { ...extraction.data };

    // If long document extraction from segmentation engine found verified fields not captured by single-prompt AI, merge them
    for (const [key, val] of Object.entries(consolidated.policyData)) {
      if ((extractedData as any)[key] === null || (extractedData as any)[key] === undefined) {
        (extractedData as any)[key] = val;
      }
    }

    // Merge sourceSnippets and confidence with exact page citations
    if (!extractedData.sourceSnippets) extractedData.sourceSnippets = {};
    if (!extractedData.confidence) extractedData.confidence = {};
    if (!extractedData.sourceStatuses) extractedData.sourceStatuses = {};

    for (const [key, ev] of Object.entries(consolidated.fieldEvidenceMap)) {
      if (!extractedData.sourceSnippets[key]) {
        extractedData.sourceSnippets[key] = `[Page ${ev.pageNumber} | ${ev.clauseNumber || ev.segmentType}] ${ev.evidenceExcerpt}`;
      }
      if (!extractedData.confidence[key]) {
        extractedData.confidence[key] = ev.confidence;
      }
      extractedData.sourceStatuses[key] = 'document_stated';
    }

    // Phase 3: Strict Evidence Validation Audit
    const evidenceAudit = policyEvidenceValidator.auditPolicyEvidence(ingestionResult, consolidated);

    // Apply Scheme Overrides (PM-JAY, ESI)
    applySchemeOverrides(extractedData);

    // Apply Tier 2 Defaults
    applyTier2Defaults(extractedData);

    extractedData.rawTextRef = `uploads/${tempFilename}`;
    const authUser = await getUserFromRequest(req);
    const ownerUserId = authUser?._id?.toString() || null;

    let policyJson: any;
    if (mongoose.connection.readyState === 1) {
      const policyDoc = await Policy.create({
        _id: policyId,
        ownerUserId,
        organizationId,
        confirmedByUser: false,
        ...extractedData
      });
      policyJson = policyDoc.toJSON();
    } else {
      policyJson = {
        _id: policyId,
        ownerUserId,
        organizationId,
        confirmedByUser: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        ...extractedData
      };
    }

    const missingRequired = getMissingTier1Fields(policyJson);
    const lowConfidence = getLowConfidenceFields(policyJson);

    // Priority 5: Durably persist original uploaded policy PDF with SHA-256 integrity and historical snapshot
    let savedDocumentId: string | null = null;
    let savedDocumentSha256: string | null = null;
    try {
      const savedDoc = await documentStorageService.saveDocument({
        fileBuffer: file.buffer,
        originalFilename: file.originalname,
        mimeType: file.mimetype || 'application/pdf',
        category: 'policy',
        organizationId,
        userId: ownerUserId || 'anonymous',
        relatedEntityId: policyId,
        analysisSnapshot: policyJson,
        modelVersion: '1.0.0'
      });
      savedDocumentId = savedDoc.documentId;
      savedDocumentSha256 = savedDoc.contentHashSha256;

      if (authUser && !authUser.savedPolicyIds.includes(policyId)) {
        authUser.savedPolicyIds.push(policyId);
        await authUser.save();
      }
    } catch (docSaveErr) {
      console.warn('[PolicyController] Failed to persist durable original document:', docSaveErr);
    }

    if (extraction.isPartialFallback && consolidated.segmentsProcessed === 0) {
      res.status(422).json({
        policy: policyJson,
        missingRequired,
        lowConfidence,
        evidenceAudit,
        savedDocumentId,
        documentMetadata: {
          totalPages: ingestionResult.totalPages,
          readablePages: ingestionResult.readablePagesCount,
          documentType: ingestionResult.documentType,
          contentHash: savedDocumentSha256 || ingestionResult.contentHashSha256
        },
        warning: 'AI extraction had issues. Please review and fill in the missing details manually.',
        details: extraction.validationError
      });
      return;
    }

    res.status(200).json({
      policy: policyJson,
      missingRequired,
      lowConfidence,
      evidenceAudit,
      savedDocumentId,
      documentMetadata: {
        totalPages: ingestionResult.totalPages,
        readablePages: ingestionResult.readablePagesCount,
        documentType: ingestionResult.documentType,
        contentHash: savedDocumentSha256 || ingestionResult.contentHashSha256
      }
    });
  } catch (err: any) {
    console.error('[Upload Policy Error]:', err);
    res.status(500).json({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: err.message || 'An error occurred while analyzing your policy document.'
      }
    });
  }
}

export async function getDemoPolicies(_req: Request, res: Response): Promise<void> {
  try {
    const list = DEMO_POLICIES
      .filter((d) => d.key !== 'sbi-general' && d.id !== 'pol_demo_sbi')
      .map((d) => ({
        id: d.id,
        key: d.key,
        title: d.title,
        insurer: d.insurer,
        planName: d.planName,
        policyType: d.policyType,
        description: d.description,
        badge: d.badge
      }));

    res.status(200).json(list);
  } catch (err: any) {
    res.status(500).json({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: err.message
      }
    });
  }
}

export async function createPolicyFromDemo(req: Request, res: Response): Promise<void> {
  try {
    const key = req.params.key;
    const demo = DEMO_POLICIES.find((d) => d.key === key || d.id === key);

    if (!demo) {
      res.status(404).json({
        error: {
          code: 'DEMO_NOT_FOUND',
          message: `Demo policy key "${key}" not found.`
        }
      });
      return;
    }

    // Create a new instance cloned from the demo data
    const newId = `pol_${Date.now()}_${uuidv4().substring(0, 6)}`;
    const clonedData = JSON.parse(JSON.stringify(demo.data));

    applySchemeOverrides(clonedData);
    applyTier2Defaults(clonedData);

    // If DB is offline, return synthetic policy payload instantly without error or buffering delay
    if (mongoose.connection.readyState !== 1) {
      const policyJson = {
        _id: newId,
        confirmedByUser: false,
        ...clonedData
      };
      res.status(200).json({
        policy: policyJson,
        missingRequired: getMissingTier1Fields(policyJson),
        lowConfidence: getLowConfidenceFields(policyJson)
      });
      return;
    }

    const doc = await Policy.create({
      _id: newId,
      confirmedByUser: false,
      ...clonedData
    });

    const policyJson = doc.toJSON();
    const missingRequired = getMissingTier1Fields(policyJson);
    const lowConfidence = getLowConfidenceFields(policyJson);

    res.status(200).json({
      policy: policyJson,
      missingRequired,
      lowConfidence
    });
  } catch (err: any) {
    console.error('[Create From Demo Error]:', err);
    res.status(500).json({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: err.message
      }
    });
  }
}

export async function getPolicyById(req: Request, res: Response): Promise<void> {
  try {
    const id = req.params.id;

    // Fast-path: if DB is not connected, serve demo policies immediately without buffering timeout
    if (mongoose.connection.readyState !== 1) {
      const demo = DEMO_POLICIES.find((d) => d.id === id || d.key === id) || DEMO_POLICIES[0];
      if (demo) {
        res.status(200).json({ _id: demo.id, ...demo.data });
        return;
      }
      res.status(404).json({
        error: {
          code: 'POLICY_NOT_FOUND',
          message: `Policy with id "${id}" was not found.`
        }
      });
      return;
    }

    let policy = await Policy.findById(id);

    const reqUser = await getUserFromRequest(req);
    if (policy && (policy as any).ownerUserId && reqUser && (policy as any).ownerUserId !== reqUser._id?.toString()) {
      res.status(403).json({
        error: {
          code: 'FORBIDDEN',
          message: 'Access denied: You do not own this policy.'
        }
      });
      return;
    }

    if (!policy) {
      const demo = DEMO_POLICIES.find((d) => d.id === id || d.key === id);
      if (demo) {
        try {
          policy = await Policy.create({
            _id: id,
            ...demo.data
          });
        } catch {
          policy = await Policy.findById(id);
        }
      }
    }

    if (!policy) {
      res.status(404).json({
        error: {
          code: 'POLICY_NOT_FOUND',
          message: `Policy with id "${id}" was not found.`
        }
      });
      return;
    }

    res.status(200).json(policy.toJSON());
  } catch (err: any) {
    res.status(500).json({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: err.message
      }
    });
  }
}

export async function updatePolicy(req: Request, res: Response): Promise<void> {
  try {
    const id = req.params.id;
    let policy = await Policy.findById(id);

    const reqUser = await getUserFromRequest(req);
    if (policy && (policy as any).ownerUserId && reqUser && (policy as any).ownerUserId !== reqUser._id?.toString()) {
      res.status(403).json({
        error: {
          code: 'FORBIDDEN',
          message: 'Access denied: You do not own this policy.'
        }
      });
      return;
    }

    if (!policy) {
      const demo = DEMO_POLICIES.find((d) => d.id === id || d.key === id);
      if (demo) {
        try {
          policy = await Policy.create({
            _id: id,
            ...demo.data
          });
        } catch {
          policy = await Policy.findById(id);
        }
      }
    }

    if (!policy) {
      res.status(404).json({
        error: {
          code: 'POLICY_NOT_FOUND',
          message: `Policy with id "${id}" was not found.`
        }
      });
      return;
    }

    const updates = req.body;
    const normalized = normalizePartialPolicyUpdate(updates);

    // Merge updates
    const mergedData = {
      ...policy.toJSON(),
      ...normalized
    };

    // Apply scheme overrides if policyType was modified
    if (updates.policyType) {
      mergedData.policyType = updates.policyType;
      applySchemeOverrides(mergedData);
    }

    const missingRequired = getMissingTier1Fields(mergedData);

    if (missingRequired.length > 0) {
      res.status(400).json({
        error: {
          code: 'TIER_1_REQUIRED_FIELDS_MISSING',
          message: 'All required Tier 1 fields must be filled before confirming policy coverage.',
          details: missingRequired
        },
        missingRequired
      });
      return;
    }

    mergedData.confirmedByUser = true;

    // Update in database
    const updated = await Policy.findByIdAndUpdate(id, mergedData, { new: true });
    res.status(200).json(updated?.toJSON());
  } catch (err: any) {
    console.error('[Update Policy Error]:', err);
    res.status(500).json({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: err.message
      }
    });
  }
}

/**
 * P0.8: Controlled document retrieval endpoint.
 * Serves uploaded policy documents only for existing registered policies.
 */
export async function getPolicyDocument(req: Request, res: Response): Promise<void> {
  try {
    const id = req.params.id;
    const policy = await Policy.findById(id);

    const reqUser = await getUserFromRequest(req);
    if (policy && (policy as any).ownerUserId && reqUser && (policy as any).ownerUserId !== reqUser._id?.toString()) {
      res.status(403).json({
        error: {
          code: 'FORBIDDEN',
          message: 'Access denied: You do not own this policy document.'
        }
      });
      return;
    }

    if (!policy || !policy.rawTextRef) {
      res.status(404).json({
        error: {
          code: 'DOCUMENT_NOT_FOUND',
          message: `Document for policy "${id}" not found.`
        }
      });
      return;
    }

    const filePath = path.resolve(__dirname, '../../', policy.rawTextRef);
    if (!fs.existsSync(filePath)) {
      res.status(404).json({
        error: {
          code: 'FILE_NOT_FOUND',
          message: 'Document file not found on disk.'
        }
      });
      return;
    }

    res.setHeader('Content-Type', 'application/pdf');
    res.sendFile(filePath);
  } catch (err: any) {
    res.status(500).json({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: err.message || 'Failed to retrieve document.'
      }
    });
  }
}

/**
 * Delete a policy by ID, cleanup disk files, and unlink from users.
 */
export async function deletePolicy(req: Request, res: Response): Promise<void> {
  try {
    const id = req.params.id;
    const policy = await Policy.findById(id);

    const reqUser = await getUserFromRequest(req);
    if (policy && (policy as any).ownerUserId && reqUser && (policy as any).ownerUserId !== reqUser._id?.toString()) {
      res.status(403).json({
        error: {
          code: 'FORBIDDEN',
          message: 'Access denied: You do not have permission to delete this policy.'
        }
      });
      return;
    }

    if (!policy) {
      res.status(404).json({
        error: {
          code: 'POLICY_NOT_FOUND',
          message: `Policy with id "${id}" not found.`
        }
      });
      return;
    }

    // Delete associated uploaded file if present
    if (policy.rawTextRef) {
      try {
        const filePath = path.resolve(__dirname, '../../', policy.rawTextRef);
        if (fs.existsSync(filePath)) {
          fs.unlinkSync(filePath);
        }
      } catch (fileErr) {
        console.warn('[Delete Policy File Warning]:', fileErr);
      }
    }

    // Remove from Policy collection
    await Policy.findByIdAndDelete(id);

    // Remove from all users' savedPolicyIds
    try {
      await User.updateMany(
        { savedPolicyIds: id },
        { $pull: { savedPolicyIds: id } }
      );
    } catch (userErr) {
      console.warn('[User Unlink Warning]:', userErr);
    }

    res.status(200).json({ success: true, message: 'Policy deleted successfully.' });
  } catch (err: any) {
    console.error('[Delete Policy Error]:', err);
    res.status(500).json({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: err.message || 'Failed to delete policy.'
      }
    });
  }
}
