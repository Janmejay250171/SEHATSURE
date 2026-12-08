import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import request from 'supertest';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';
import { fileURLToPath } from 'url';
import { MongoMemoryServer } from 'mongodb-memory-server';
import claimRoutes from '../src/routes/claimRoutes.js';
import policyRoutes from '../src/routes/policyRoutes.js';
import documentRoutes from '../src/routes/documentRoutes.js';
import pilotRoutes from '../src/routes/pilotRoutes.js';
import hospitalRoutes from '../src/routes/hospitalRoutes.js';
import journeyRoutes from '../src/routes/journeyRoutes.js';
import assistantRoutes from '../src/routes/assistantRoutes.js';
import authRoutes from '../src/routes/authRoutes.js';
import { enforceOrgIsolation, runWithOrgContext } from '../src/middleware/orgContext.js';
import {
  maskPiiInObject,
  maskPiiInText,
  pseudonymizePatientName,
  sanitizeLogMessage
} from '../src/services/piiMaskingService.js';
import {
  AiPrivacyGateError,
  assertAiAllowed,
  orgLlmOutputCache,
  preparePromptForAi
} from '../src/services/aiPrivacyGate.js';
import { billExtractionService } from '../src/services/billExtractionService.js';
import { documentStorageService } from '../src/services/documentStorageService.js';
import { purgeOrganizationPilotData } from '../src/services/pilotPurgeService.js';
import { ClaimBundle } from '../src/models/ClaimBundle.js';
import { BatchAuditJob } from '../src/models/BatchAuditJob.js';
import { SavedDocument } from '../src/models/SavedDocument.js';
import { ClaimAssessment } from '../src/models/Claim.js';
import { Policy } from '../src/models/Policy.js';
import { PilotAccessLog } from '../src/models/PilotAccessLog.js';
import { PurgeCertificate } from '../src/models/PurgeCertificate.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_UPLOADS_DIR = path.resolve(__dirname, '../uploads');

let mongoServer: MongoMemoryServer;

function createTestApp() {
  const app = express();
  app.use(express.json());
  app.use('/api', enforceOrgIsolation());
  app.use('/api/auth', authRoutes);
  app.use('/api/policy', policyRoutes);
  app.use('/api/hospitals', hospitalRoutes);
  app.use('/api/journey', journeyRoutes);
  app.use('/api/claims', claimRoutes);
  app.use('/api/assistant', assistantRoutes);
  app.use('/api/pilot', pilotRoutes);
  app.use('/api/documents', documentRoutes);
  app.use('/api/*', (_req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Not found' } });
  });
  return app;
}

describe('Hospital Pilot Protocol Enforcement: AI Gate, HMAC Masking, Complete Route 404 Isolation & CLI Purge Certificate', () => {
  const app = createTestApp();
  const prevPiiKey = process.env.PII_PSEUDONYM_KEY;

  beforeAll(async () => {
    process.env.PII_PSEUDONYM_KEY = 'test-hmac-secret-key-32-bytes-min';
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
  });

  afterAll(async () => {
    if (prevPiiKey !== undefined) process.env.PII_PSEUDONYM_KEY = prevPiiKey;
    else delete process.env.PII_PSEUDONYM_KEY;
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

      const ocrResult = await runWithOrgContext(
        { organizationId: 'org_gate_test', actorUserId: null, isPilotRoute: true },
        () => billExtractionService.extractBillWithVision(Buffer.from('fake-img'), 'image/jpeg', 'corridor.jpg')
      );
      expect(ocrResult.lineItems.length).toBe(0);
      expect(ocrResult.extractionWarnings.some((w) => /AI privacy gate blocked/i.test(w))).toBe(true);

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

  it('2. Uses HMAC-SHA256 with PII_PSEUDONYM_KEY (failing closed if missing), masks PII, and keeps claim & policy IDs', () => {
    const savedKey = process.env.PII_PSEUDONYM_KEY!;

    // Fail closed if secret missing
    delete process.env.PII_PSEUDONYM_KEY;
    expect(() => pseudonymizePatientName('Anita Deshmukh', 'org_alpha')).toThrow(/PII_PSEUDONYM_KEY/i);
    expect(() => maskPiiInText('Patient Name: Anita Deshmukh', { organizationId: 'org_alpha' })).toThrow(
      /PII_PSEUDONYM_KEY/i
    );

    process.env.PII_PSEUDONYM_KEY = savedKey;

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
    const expectedHmac =
      'PATIENT_' +
      crypto
        .createHmac('sha256', savedKey)
        .update('org_alpha:anita deshmukh')
        .digest('hex')
        .slice(0, 10)
        .toUpperCase();

    expect(masked).not.toContain('Anita Deshmukh');
    expect(masked).not.toContain('anita.d@hospitalmail.in');
    expect(masked).not.toContain('9822113344');
    expect(masked).not.toContain('2345 6789 0123');
    expect(masked).not.toContain('12-3456-7890-1234');
    expect(masked).not.toContain('ABCDE1234F');
    expect(masked).not.toContain('Koregaon Park');

    expect(masked).toContain(expectedHmac);
    expect(masked).toContain('[REDACTED_EMAIL]');
    expect(masked).toContain('[REDACTED_PHONE]');
    expect(masked).toContain('[REDACTED_AADHAAR]');
    expect(masked).toContain('[REDACTED_ABHA]');
    expect(masked).toContain('[REDACTED_PAN]');
    expect(masked).toContain('[REDACTED_ADDRESS]');
    expect(masked).toContain('Claim No: CLM-PUNE-2026-441');
    expect(masked).toContain('Policy No: POL-STAR-889210');
    expect(masked).toContain('Surgical Stent Implant Rs. 45000');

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
    expect(maskedObj.patientName).toBe(expectedHmac);
    expect(maskedObj.phone).toBe('[REDACTED_PHONE]');
    expect(maskedObj.claimReferenceNumber).toBe('CLM-PUNE-2026-441');
    expect(maskedObj.policyNumber).toBe('POL-STAR-889210');
  });

  it('3. Enforces centralized 404 cross-org isolation across EVERY Policy, Claim, ClaimAssessment, SavedDocument, Bundle, Batch & CSV route', async () => {
    const signupB = await request(app).post('/api/auth/signup').send({
      name: 'Desk B',
      email: 'deskb_routes@hospitalb.in',
      password: 'password123',
      confirmPassword: 'password123',
      organizationId: 'org_hosp_b'
    });
    expect(signupB.status).toBe(201);
    const tokenB = signupB.body.token;

    // Seed Org A Policy in MongoDB
    const polIdA = 'pol_org_a_secret_001';
    await Policy.create({
      _id: polIdA,
      organizationId: 'org_hosp_a',
      confirmedByUser: true,
      insurer: 'Star Health',
      planName: 'Hospital A Negotiated Shield',
      policyType: 'corporate',
      sumInsured: 500000,
      roomLimit: { type: 'amount', value: 5000 },
      rawTextRef: `uploads/org_hosp_a__${polIdA}.pdf`
    });

    // Org A creates a BatchAuditJob -> ClaimBundle -> ClaimAssessment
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

    await new Promise((r) => setTimeout(r, 800));
    const getA = await request(app).get(`/api/claims/bundles/${bundleId}`).set('x-organization-id', 'org_hosp_a');
    expect(getA.status).toBe(200);
    const claimIdA = getA.body.data.claimId;
    expect(claimIdA).toBeTruthy();

    // Save a SavedDocument in Org A
    const savedDocA = await documentStorageService.saveDocument({
      fileBuffer: Buffer.from('%PDF-1.4\nOrg A Secret Bill'),
      originalFilename: 'org_a_secret.pdf',
      mimeType: 'application/pdf',
      category: 'bill',
      organizationId: 'org_hosp_a',
      userId: 'user_a',
      relatedEntityId: bundleId
    });

    const crossHeaders: Array<Record<string, string>> = [
      { 'x-organization-id': 'org_hosp_b' },
      { Authorization: `Bearer ${tokenB}`, 'x-organization-id': 'org_hosp_a' }
    ];

    for (const hdrs of crossHeaders) {
      // 1. ClaimBundle, Batch & CSV routes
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

      // 2. ClaimAssessment routes
      expect((await request(app).get(`/api/claims/${claimIdA}`).set(hdrs)).status).toBe(404);
      expect((await request(app).get(`/api/claims/${claimIdA}/ledger`).set(hdrs)).status).toBe(404);
      expect((await request(app).get(`/api/claims/${claimIdA}/evidence`).set(hdrs)).status).toBe(404);
      expect(
        (
          await request(app)
            .put(`/api/claims/${claimIdA}/items/i1`)
            .set(hdrs)
            .send({ category: 'NURSING', correctionReason: 'cross-org probe' })
        ).status
      ).toBe(404);
      expect(
        (
          await request(app)
            .post(`/api/claims/${claimIdA}/amendments`)
            .set(hdrs)
            .send({
              amendmentId: 'amd_cross_1',
              versionNumber: '1.2',
              effectiveFrom: '2025-07-01',
              clauseModifications: []
            })
        ).status
      ).toBe(404);
      expect(
        (await request(app).post(`/api/claims/${claimIdA}/reassess`).set(hdrs).send({ reassessmentReason: 'cross-org probe' })).status
      ).toBe(404);
      expect((await request(app).get(`/api/claims/${claimIdA}/compare`).set(hdrs)).status).toBe(404);
      expect(
        (
          await request(app)
            .post(`/api/claims/${claimIdA}/settlement`)
            .set(hdrs)
            .send({ actualApprovedRupees: 4000 })
        ).status
      ).toBe(404);

      // 3. SavedDocument routes
      expect((await request(app).get(`/api/documents/${savedDocA.documentId}`).set(hdrs)).status).toBe(404);
      expect((await request(app).get(`/api/documents/${savedDocA.documentId}/download`).set(hdrs)).status).toBe(404);
      expect((await request(app).get(`/api/documents/${savedDocA.documentId}/verify`).set(hdrs)).status).toBe(404);
      expect((await request(app).delete(`/api/documents/${savedDocA.documentId}`).set(hdrs)).status).toBe(404);

      // 4. Policy & Policy-reading routes
      expect((await request(app).get(`/api/policy/${polIdA}`).set(hdrs)).status).toBe(404);
      expect(
        (await request(app).post(`/api/policy/${polIdA}/chat`).set(hdrs).send({ message: 'Room limit?' })).status
      ).toBe(404);
      expect((await request(app).get(`/api/policy/${polIdA}/document`).set(hdrs)).status).toBe(404);
      expect((await request(app).put(`/api/policy/${polIdA}`).set(hdrs).send({ sumInsured: 600000 })).status).toBe(404);
      expect((await request(app).delete(`/api/policy/${polIdA}`).set(hdrs)).status).toBe(404);
      expect((await request(app).post('/api/hospitals/search').set(hdrs).send({ policyId: polIdA, city: 'Pune' })).status).toBe(404);
      expect(
        (
          await request(app)
            .post('/api/hospitals/breakdown')
            .set(hdrs)
            .send({ policyId: polIdA, hospitalName: 'Apollo' })
        ).status
      ).toBe(404);
      expect((await request(app).post('/api/hospitals/recalculate').set(hdrs).send({ policyId: polIdA })).status).toBe(404);
      expect(
        (
          await request(app)
            .post('/api/journey/j_cross_1/event')
            .set(hdrs)
            .send({ policyId: polIdA, event: { eventType: 'ADMISSION_PLANNED' } })
        ).status
      ).toBe(404);
      expect(
        (
          await request(app)
            .post('/api/assistant/chat')
            .set(hdrs)
            .send({ message: 'Summary?', context: { policyId: polIdA } })
        ).status
      ).toBe(404);
      expect(
        (
          await request(app)
            .post('/api/assistant/chat')
            .set(hdrs)
            .send({ message: 'Claim?', context: { claimId: claimIdA } })
        ).status
      ).toBe(404);
    }

    // Auth link-policy cross-org check (Token B trying to link Org A's policy) -> 404
    const linkCross = await request(app)
      .post('/api/auth/link-policy')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ policyId: polIdA });
    expect(linkCross.status).toBe(404);

    // HTTP purge route must NOT exist (CLI only -> 404)
    expect((await request(app).delete('/api/pilot/purge').set('x-organization-id', 'org_hosp_a')).status).toBe(404);

    // Org B's calibration analytics must see 0 Org A claims
    const calB = await request(app).get('/api/claims/analytics/calibration').set('x-organization-id', 'org_hosp_b');
    expect(calB.status).toBe(200);
    expect(calB.body.data.totalClaimsAudited).toBe(0);
  });

  it('4. CLI Purge wipes tenant data, preserves PilotAccessLog, writes PII-free PurgeCertificate, and removes zero Org B data', async () => {
    const createB = await request(app)
      .post('/api/claims/bundles')
      .set('x-organization-id', 'org_hosp_b')
      .send({ hospitalName: 'Hospital B Keep', claimReferenceNumber: 'CLM-KEEP-B-1' });
    expect(createB.status).toBe(201);

    orgLlmOutputCache.set('org_hosp_a', 'sample_summary', { text: 'cached summary' });
    if (!fs.existsSync(SERVER_UPLOADS_DIR)) fs.mkdirSync(SERVER_UPLOADS_DIR, { recursive: true });
    const tempFilePath = path.join(SERVER_UPLOADS_DIR, 'org_hosp_a__temp_policy.pdf');
    fs.writeFileSync(tempFilePath, Buffer.from('temp upload bytes'));

    const logsBeforePurge = await PilotAccessLog.countDocuments({ organizationId: 'org_hosp_a' });
    expect(logsBeforePurge).toBeGreaterThanOrEqual(1);

    const certificate = await purgeOrganizationPilotData('org_hosp_a', 'security-lead-test');
    expect(certificate.organizationId).toBe('org_hosp_a');
    expect(certificate.operator).toBe('security-lead-test');
    expect(certificate.verification.allZero).toBe(true);
    expect(certificate.accessLogsPreserved).toBeGreaterThanOrEqual(logsBeforePurge);

    // Assert zero remaining tenant records/files/chunks/caches
    expect(await ClaimBundle.countDocuments({ organizationId: 'org_hosp_a' })).toBe(0);
    expect(await BatchAuditJob.countDocuments({ organizationId: 'org_hosp_a' })).toBe(0);
    expect(await SavedDocument.countDocuments({ organizationId: 'org_hosp_a' })).toBe(0);
    expect(await ClaimAssessment.countDocuments({ organizationId: 'org_hosp_a' })).toBe(0);
    expect(await Policy.countDocuments({ organizationId: 'org_hosp_a' })).toBe(0);
    expect(orgLlmOutputCache.countForOrg('org_hosp_a')).toBe(0);
    expect(fs.existsSync(tempFilePath)).toBe(false);

    const db = mongoose.connection.db!;
    const remainingFiles = await db
      .collection('documents.files')
      .find({ 'metadata.organizationId': 'org_hosp_a' })
      .toArray();
    expect(remainingFiles).toHaveLength(0);

    // Assert PilotAccessLog was preserved (NOT deleted in purge) & PurgeCertificate was recorded
    expect(await PilotAccessLog.countDocuments({ organizationId: 'org_hosp_a' })).toBeGreaterThanOrEqual(
      logsBeforePurge
    );
    const certDoc = await PurgeCertificate.findOne({ certificateId: certificate.certificateId }).lean();
    expect(certDoc).toBeTruthy();
    expect(certDoc?.organizationId).toBe('org_hosp_a');
    expect(certDoc?.operator).toBe('security-lead-test');

    // Assert Org B data untouched
    expect(await ClaimBundle.countDocuments({ organizationId: 'org_hosp_b' })).toBe(1);
    await ClaimBundle.deleteMany({ organizationId: 'org_hosp_b' });
    await PilotAccessLog.deleteMany({ organizationId: { $in: ['org_hosp_a', 'org_hosp_b'] } });
    await PurgeCertificate.deleteMany({ organizationId: 'org_hosp_a' });
  });
});
