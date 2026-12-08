import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import request from 'supertest';
import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';
import { fileURLToPath } from 'url';
import { MongoMemoryServer } from 'mongodb-memory-server';
import claimRoutes from '../src/routes/claimRoutes.js';
import documentRoutes from '../src/routes/documentRoutes.js';
import pilotRoutes from '../src/routes/pilotRoutes.js';
import authRoutes from '../src/routes/authRoutes.js';
import { enforceOrgIsolation, runWithOrgContext } from '../src/middleware/orgContext.js';
import { maskPiiInObject, maskPiiInText, pseudonymizePatientName, sanitizeLogMessage } from '../src/services/piiMaskingService.js';
import {
  AiPrivacyGateError,
  assertAiAllowed,
  orgLlmOutputCache,
  preparePromptForAi
} from '../src/services/aiPrivacyGate.js';
import { billExtractionService } from '../src/services/billExtractionService.js';
import { documentStorageService } from '../src/services/documentStorageService.js';
import { ClaimBundle } from '../src/models/ClaimBundle.js';
import { BatchAuditJob } from '../src/models/BatchAuditJob.js';
import { SavedDocument } from '../src/models/SavedDocument.js';
import { ClaimAssessment } from '../src/models/Claim.js';
import { PilotAccessLog } from '../src/models/PilotAccessLog.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_UPLOADS_DIR = path.resolve(__dirname, '../uploads');

let mongoServer: MongoMemoryServer;

function createTestApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRoutes);
  app.use('/api/claims/bundles', enforceOrgIsolation({ isPilotRoute: true }));
  app.use('/api/claims', claimRoutes);
  app.use('/api/pilot', enforceOrgIsolation({ isPilotRoute: true }), pilotRoutes);
  app.use('/api/documents', enforceOrgIsolation({ isPilotRoute: false }), documentRoutes);
  return app;
}

describe('Hospital Pilot Protocol Enforcement: AI Gate, PII Masking, Org 404 Isolation & Full Purge', () => {
  const app = createTestApp();

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  it('1. AI Privacy Gate fails closed unless AI_NO_TRAINING_CONFIRMED=true', async () => {
    const prevFlag = process.env.AI_NO_TRAINING_CONFIRMED;
    const prevPaidFlag = process.env.GEMINI_PAID_TIER_CONFIRMED;
    const prevReq = process.env.REQUIRE_AI_NO_TRAINING;

    delete process.env.AI_NO_TRAINING_CONFIRMED;
    delete process.env.GEMINI_PAID_TIER_CONFIRMED;
    delete process.env.REQUIRE_AI_NO_TRAINING;

    try {
      expect(() =>
        assertAiAllowed({ organizationId: 'org_gate_test', isPilot: true, operation: 'bill_vision_ocr' })
      ).toThrow(AiPrivacyGateError);

      // Verify extractBillWithVision under pilot context blocks outbound AI call when unconfirmed
      const ocrResult = await runWithOrgContext(
        { organizationId: 'org_gate_test', actorUserId: null, isPilotRoute: true },
        () => billExtractionService.extractBillWithVision(Buffer.from('fake-img'), 'image/jpeg', 'corridor.jpg')
      );
      expect(ocrResult.lineItems.length).toBe(0);
      expect(ocrResult.extractionWarnings.some((w) => /AI privacy gate blocked/i.test(w))).toBe(true);

      // Confirm paid/no-training tier -> gate passes and masks PII
      process.env.AI_NO_TRAINING_CONFIRMED = 'true';
      const prompt = preparePromptForAi(
        'Patient Name: Ramesh Kumar, Phone: 9876543210, Claim No: CLM-2026-991, Policy No: POL-7788',
        { organizationId: 'org_gate_test', isPilot: true, operation: 'policy_chat' }
      );
      expect(prompt).not.toContain('Ramesh Kumar');
      expect(prompt).not.toContain('9876543210');
      expect(prompt).toContain('PATIENT_');
      expect(prompt).toContain('CLM-2026-991');
      expect(prompt).toContain('POL-7788');
    } finally {
      if (prevFlag !== undefined) process.env.AI_NO_TRAINING_CONFIRMED = prevFlag;
      else delete process.env.AI_NO_TRAINING_CONFIRMED;
      if (prevPaidFlag !== undefined) process.env.GEMINI_PAID_TIER_CONFIRMED = prevPaidFlag;
      else delete process.env.GEMINI_PAID_TIER_CONFIRMED;
      if (prevReq !== undefined) process.env.REQUIRE_AI_NO_TRAINING = prevReq;
      else delete process.env.REQUIRE_AI_NO_TRAINING;
    }
  });

  it('2. Deterministically masks phone, email, Aadhaar, ABHA, PAN, addresses, and patient names while preserving claim & policy IDs', () => {
    const raw = [
      'Patient Name: Anita Deshmukh',
      'Email: anita.d@hospitalmail.in',
      'Mobile: +91 9822113344',
      'Aadhaar: 2345 6789 0123',
      'ABHA: 12-3456-7890-1234',
      'PAN: ABCDE1234F',
      'Address: 42 Koregaon Park, Lane 5, Pune - 411001',
      'Claim No: CLM-PUNE-2026-441',
      'Policy No: POL-STAR-889210',
      'Surgical Stent Implant Rs. 45000'
    ].join('\n');

    const masked = maskPiiInText(raw, { organizationId: 'org_alpha' });
    const expectedPseudo = pseudonymizePatientName('Anita Deshmukh', 'org_alpha');

    expect(masked).not.toContain('Anita Deshmukh');
    expect(masked).not.toContain('anita.d@hospitalmail.in');
    expect(masked).not.toContain('9822113344');
    expect(masked).not.toContain('2345 6789 0123');
    expect(masked).not.toContain('12-3456-7890-1234');
    expect(masked).not.toContain('ABCDE1234F');
    expect(masked).not.toContain('Koregaon Park');

    expect(masked).toContain(expectedPseudo);
    expect(masked).toContain('[REDACTED_EMAIL]');
    expect(masked).toContain('[REDACTED_PHONE]');
    expect(masked).toContain('[REDACTED_AADHAAR]');
    expect(masked).toContain('[REDACTED_ABHA]');
    expect(masked).toContain('[REDACTED_PAN]');
    expect(masked).toContain('[REDACTED_ADDRESS]');

    // Claim number, policy number, and clinical line item stay intact
    expect(masked).toContain('Claim No: CLM-PUNE-2026-441');
    expect(masked).toContain('Policy No: POL-STAR-889210');
    expect(masked).toContain('Surgical Stent Implant Rs. 45000');

    // Logs & structured objects also mask PII while preserving linking fields
    expect(sanitizeLogMessage('Error for Mr. Vikram Joshi (9811122233)', 'org_alpha')).not.toContain('Vikram Joshi');
    const maskedObj = maskPiiInObject(
      {
        patientName: 'Anita Deshmukh',
        claimReferenceNumber: 'CLM-PUNE-2026-441',
        policyNumber: 'POL-STAR-889210',
        phone: '9822113344',
        notes: 'Contact anita.d@hospitalmail.in'
      },
      { organizationId: 'org_alpha' }
    );
    expect(maskedObj.patientName).toBe(expectedPseudo);
    expect(maskedObj.phone).toBe('[REDACTED_PHONE]');
    expect(maskedObj.notes).toBe('Contact [REDACTED_EMAIL]');
    expect(maskedObj.claimReferenceNumber).toBe('CLM-PUNE-2026-441');
    expect(maskedObj.policyNumber).toBe('POL-STAR-889210');
  });

  it('3. Centrally isolates ClaimBundles, BatchAuditJobs, SavedDocuments, and CSV exports across orgs (cross-org returns 404) and logs access', async () => {
    // Signup User B strictly bound to org_hosp_b
    const signupB = await request(app).post('/api/auth/signup').send({
      name: 'Desk B',
      email: 'deskb@hospitalb.in',
      password: 'password123',
      confirmPassword: 'password123',
      organizationId: 'org_hosp_b'
    });
    expect(signupB.status).toBe(201);
    const tokenB = signupB.body.token;

    // Org A enqueues a batch audit job with structured bill & PII
    const batchRes = await request(app)
      .post('/api/claims/bundles/batch')
      .set('x-organization-id', 'org_hosp_a')
      .send({
        hospitalName: 'Ruby Hall Pilot',
        bundles: [
          {
            hospitalName: 'Ruby Hall Pilot',
            claimReferenceNumber: 'CLM-HOSP-A-101',
            procedureName: 'Laparoscopic Cholecystectomy',
            bill: {
              hospitalName: 'Ruby Hall Pilot',
              billDate: '2025-08-01',
              originalBillTotalPaise: 500000,
              calculatedItemsTotalPaise: 500000,
              reconciliationDifferencePaise: 0,
              reconciliationStatus: 'RECONCILED',
              currency: 'INR',
              lineItems: [
                {
                  itemId: 'i1',
                  originalDescription: 'Surgeon Fee (Patient Name: Rajesh Verma, Phone: 9812345678)',
                  category: 'SURGEON_CONSULTATION',
                  quantity: 1,
                  unitPricePaise: 500000,
                  claimedAmountPaise: 500000,
                  currency: 'INR',
                  provenance: {
                    sourceType: 'STRUCTURED_JSON_TEMPLATE',
                    rawExtractedText: 'Surgeon Fee Rajesh Verma 9812345678',
                    extractedTimestamp: new Date().toISOString(),
                    confidenceScore: 1
                  },
                  classificationStatus: 'AUTOMATIC_EXACT',
                  reviewFlags: [],
                  isNonPayableByRegulation: false
                }
              ]
            }
          }
        ]
      });

    expect(batchRes.status).toBe(202);
    const batchId = batchRes.body.data.batchId;
    const bundleId = batchRes.body.data.bundleIds[0];

    // Wait briefly for setImmediate batch processing to complete
    await new Promise((r) => setTimeout(r, 800));

    // Org A accesses bundle, batch job, and CSV export -> 200 & PII masked
    const getA = await request(app)
      .get(`/api/claims/bundles/${bundleId}`)
      .set('x-organization-id', 'org_hosp_a');
    expect(getA.status).toBe(200);
    expect(getA.body.data.claimReferenceNumber).toBe('CLM-HOSP-A-101');

    const jobA = await request(app)
      .get(`/api/claims/bundles/batch/${batchId}`)
      .set('x-organization-id', 'org_hosp_a');
    expect(jobA.status).toBe(200);
    expect(jobA.body.data.status).toBe('COMPLETED');

    const csvA = await request(app)
      .get(`/api/claims/bundles/batch/${batchId}/export/csv`)
      .set('x-organization-id', 'org_hosp_a');
    expect(csvA.status).toBe(200);
    expect(csvA.text).toContain('CLM-HOSP-A-101');

    // Save a document in Org A
    const savedDocA = await documentStorageService.saveDocument({
      fileBuffer: Buffer.from('%PDF-1.4\nOrg A Secret Bill'),
      originalFilename: 'org_a_secret.pdf',
      mimeType: 'application/pdf',
      category: 'bill',
      organizationId: 'org_hosp_a',
      userId: 'user_a',
      relatedEntityId: bundleId
    });

    // Cross-org accesses via header org_hosp_b AND via User B's token spoofing header org_hosp_a -> ALL MUST RETURN 404!
    const crossHeaders: Array<Record<string, string>> = [
      { 'x-organization-id': 'org_hosp_b' },
      { Authorization: `Bearer ${tokenB}`, 'x-organization-id': 'org_hosp_a' }
    ];

    for (const hdrs of crossHeaders) {
      expect((await request(app).get(`/api/claims/bundles/${bundleId}`).set(hdrs)).status).toBe(404);
      expect(
        (
          await request(app)
            .patch(`/api/claims/bundles/${bundleId}/status`)
            .set(hdrs)
            .send({ status: 'NEEDS_REVIEW' })
        ).status
      ).toBe(404);
      expect((await request(app).post(`/api/claims/bundles/${bundleId}/audit`).set(hdrs).send({})).status).toBe(404);
      expect(
        (
          await request(app)
            .post(`/api/claims/bundles/${bundleId}/reconcile-deductions`)
            .set(hdrs)
            .send({ actualDeductions: [] })
        ).status
      ).toBe(404);
      expect((await request(app).get(`/api/claims/bundles/batch/${batchId}`).set(hdrs)).status).toBe(404);
      expect((await request(app).get(`/api/claims/bundles/batch/${batchId}/export/csv`).set(hdrs)).status).toBe(404);
      expect((await request(app).get(`/api/claims/bundles/export/csv?batchId=${batchId}`).set(hdrs)).status).toBe(404);
      expect((await request(app).get(`/api/documents/${savedDocA.documentId}`).set(hdrs)).status).toBe(404);
      expect((await request(app).get(`/api/documents/${savedDocA.documentId}/download`).set(hdrs)).status).toBe(404);
    }

    // Org B's list & unfiltered CSV must not include Org A's bundle
    const listB = await request(app).get('/api/claims/bundles').set('x-organization-id', 'org_hosp_b');
    expect(listB.status).toBe(200);
    expect(listB.body.data).toHaveLength(0);

    const csvB = await request(app).get('/api/claims/bundles/export/csv').set('x-organization-id', 'org_hosp_b');
    expect(csvB.status).toBe(200);
    expect(csvB.text).not.toContain('CLM-HOSP-A-101');

    // Pilot access logs must exist for Org A and stay isolated from Org B
    const logsA = await request(app).get('/api/pilot/logs').set('x-organization-id', 'org_hosp_a');
    expect(logsA.status).toBe(200);
    expect(logsA.body.data.length).toBeGreaterThanOrEqual(3);
    expect(logsA.body.data.every((l: any) => l.organizationId === 'org_hosp_a')).toBe(true);
  });

  it('4. Full Org Purge wipes Mongo, GridFS files/chunks, temp uploads, queue payloads, cached LLM outputs, and logs with zero records remaining', async () => {
    // Also seed a bundle in Org B so we prove purge only removes Org A
    const createB = await request(app)
      .post('/api/claims/bundles')
      .set('x-organization-id', 'org_hosp_b')
      .send({ hospitalName: 'Hospital B Keep', claimReferenceNumber: 'CLM-KEEP-B-1' });
    expect(createB.status).toBe(201);

    // Seed cached LLM output + temp upload artifact for org_hosp_a
    orgLlmOutputCache.set('org_hosp_a', 'sample_summary', { text: 'cached summary' });
    if (!fs.existsSync(SERVER_UPLOADS_DIR)) fs.mkdirSync(SERVER_UPLOADS_DIR, { recursive: true });
    const tempFilePath = path.join(SERVER_UPLOADS_DIR, 'org_hosp_a__temp_policy.pdf');
    fs.writeFileSync(tempFilePath, Buffer.from('temp upload bytes'));

    // Execute purge for org_hosp_a
    const purgeRes = await request(app).delete('/api/pilot/purge').set('x-organization-id', 'org_hosp_a');
    expect(purgeRes.status).toBe(200);

    const receipt = purgeRes.body.data;
    expect(receipt.organizationId).toBe('org_hosp_a');
    expect(receipt.verification.allZero).toBe(true);
    expect(receipt.verification.claimBundlesRemaining).toBe(0);
    expect(receipt.verification.batchJobsRemaining).toBe(0);
    expect(receipt.verification.savedDocumentsRemaining).toBe(0);
    expect(receipt.verification.claimsRemaining).toBe(0);
    expect(receipt.verification.accessLogsRemaining).toBe(0);
    expect(receipt.verification.gridFsFilesRemaining).toBe(0);
    expect(receipt.verification.gridFsChunksRemaining).toBe(0);
    expect(receipt.verification.llmCacheEntriesRemaining).toBe(0);
    expect(receipt.verification.tempUploadFilesRemaining).toBe(0);

    // Independent DB assertions confirming zero residual rows/chunks/files
    expect(await ClaimBundle.countDocuments({ organizationId: 'org_hosp_a' })).toBe(0);
    expect(await BatchAuditJob.countDocuments({ organizationId: 'org_hosp_a' })).toBe(0);
    expect(await SavedDocument.countDocuments({ organizationId: 'org_hosp_a' })).toBe(0);
    expect(await ClaimAssessment.countDocuments({ organizationId: 'org_hosp_a' })).toBe(0);
    expect(await PilotAccessLog.countDocuments({ organizationId: 'org_hosp_a' })).toBe(0);
    expect(orgLlmOutputCache.countForOrg('org_hosp_a')).toBe(0);
    expect(fs.existsSync(tempFilePath)).toBe(false);

    const db = mongoose.connection.db!;
    const remainingFiles = await db
      .collection('documents.files')
      .find({ 'metadata.organizationId': 'org_hosp_a' })
      .toArray();
    expect(remainingFiles).toHaveLength(0);

    // Verify Org B remains untouched
    expect(await ClaimBundle.countDocuments({ organizationId: 'org_hosp_b' })).toBe(1);
    await ClaimBundle.deleteMany({ organizationId: 'org_hosp_b' });
    await PilotAccessLog.deleteMany({ organizationId: 'org_hosp_b' });
  });
});
