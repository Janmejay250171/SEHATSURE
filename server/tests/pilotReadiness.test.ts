import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import request from 'supertest';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import claimRoutes from '../src/routes/claimRoutes.js';
import policyRoutes from '../src/routes/policyRoutes.js';
import { Policy } from '../src/models/Policy.js';
import { User } from '../src/models/User.js';
import { documentStorageService } from '../src/services/documentStorageService.js';
import { createRateLimiter } from '../src/middleware/rateLimit.js';

let mongoServer: MongoMemoryServer;
const app = express();
app.use(express.json());
app.use('/api/claims', claimRoutes);
app.use('/api/policy', policyRoutes);

describe('Pilot-Readiness Suite: Vision OCR Fallback, Settlement Calibration, GridFS & Security', () => {
  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  it('1. Sliding-window rate limiter enforces max requests and returns 429 with Retry-After', () => {
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const limiter = createRateLimiter({ windowMs: 60000, max: 2 });
      const makeRes = () => {
        const headers: Record<string, string> = {};
        let statusCode = 200;
        let jsonBody: any = null;
        return {
          setHeader: (k: string, v: string) => { headers[k] = v; },
          status: (c: number) => {
            statusCode = c;
            return { json: (b: any) => { jsonBody = b; } };
          },
          get statusCode() { return statusCode; },
          get headers() { return headers; },
          get jsonBody() { return jsonBody; }
        };
      };

      const req: any = { headers: { 'x-forwarded-for': '203.0.113.99' }, ip: '203.0.113.99' };
      let nextCalls = 0;

      limiter(req, makeRes() as any, () => { nextCalls++; });
      limiter(req, makeRes() as any, () => { nextCalls++; });
      const res3 = makeRes();
      limiter(req, res3 as any, () => { nextCalls++; });

      expect(nextCalls).toBe(2);
      expect(res3.statusCode).toBe(429);
      expect(res3.headers['Retry-After']).toBeDefined();
      expect(res3.jsonBody?.error?.code).toBe('RATE_LIMIT_EXCEEDED');
    } finally {
      process.env.NODE_ENV = prevEnv;
    }
  });

  it('2. Image bill upload routes cleanly through Vision OCR pipeline with graceful fallback', async () => {
    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64'
    );
    const res = await request(app)
      .post('/api/claims/bills/upload')
      .attach('file', tinyPng, { filename: 'hospital_bill_photo.png', contentType: 'image/png' });

    expect(res.status).toBe(200);
    expect(res.body.data.billId).toMatch(/^bill_/);
    expect(res.body.data.reconciliationStatus).toBe('PENDING_REVIEW');
  });

  it('3. Records actual TPA settlement outcome and computes calibration analytics accurately', async () => {
    const assessRes = await request(app)
      .post('/api/claims/assess')
      .send({
        policyFamilyId: 'syn_fam_health_01',
        treatmentDate: '2025-04-10',
        bill: {
          billId: 'bill_calib_01',
          hospitalName: 'Manipal Hospital Pune',
          originalBillTotalPaise: 10000000,
          calculatedItemsTotalPaise: 10000000,
          reconciliationDifferencePaise: 0,
          reconciliationStatus: 'RECONCILED',
          currency: 'INR',
          uploadedAt: new Date().toISOString(),
          extractedAt: new Date().toISOString(),
          lineItems: [
            {
              itemId: 'item_c_1',
              originalDescription: 'Surgeon Fee Laparoscopic Appendectomy',
              category: 'SURGEON_CONSULTATION',
              quantity: 1,
              unitPricePaise: 10000000,
              claimedAmountPaise: 10000000,
              currency: 'INR',
              provenance: {
                sourceType: 'STRUCTURED_JSON_TEMPLATE',
                rawExtractedText: 'Surgeon Fee 100000',
                extractedTimestamp: new Date().toISOString(),
                confidenceScore: 1
              },
              classificationStatus: 'AUTOMATIC_EXACT',
              reviewFlags: [],
              isNonPayableByRegulation: false
            }
          ]
        }
      });

    expect(assessRes.status).toBe(201);
    const claimId = assessRes.body.data.claimId;
    const predictedPaise = assessRes.body.data.ledger.finalInsurerPayablePaise;

    // Record actual TPA settlement within ~2% of predicted
    const actualApprovedPaise = Math.round(predictedPaise * 0.98);
    const setRes = await request(app)
      .post(`/api/claims/${claimId}/settlement`)
      .send({
        actualApprovedPaise,
        avoidableDeductionPreventedRupees: 15000,
        tpaQueryRaised: false,
        insurerName: 'ICICI Lombard',
        tpaName: 'Medi Assist'
      });

    expect(setRes.status).toBe(200);
    expect(setRes.body.data.status).toBe('SETTLED');
    expect(setRes.body.data.actualSettlement.predictionErrorPercent).toBeLessThanOrEqual(3);

    const calRes = await request(app).get('/api/claims/analytics/calibration');
    expect(calRes.status).toBe(200);
    expect(calRes.body.data.settledClaimsCount).toBeGreaterThanOrEqual(1);
    expect(calRes.body.data.within5PercentCount).toBeGreaterThanOrEqual(1);
    expect(calRes.body.data.totalAvoidableDeductionsPreventedPaise).toBeGreaterThanOrEqual(1500000);
  });

  it('4. Persists bytes to MongoDB GridFS and verifies/streams them even after ephemeral disk file deletion', async () => {
    const payload = Buffer.from('%PDF-1.4\n%GridFS durability check payload\n%%EOF');
    const expectedHash = crypto.createHash('sha256').update(payload).digest('hex');

    const saved = await documentStorageService.saveDocument({
      fileBuffer: payload,
      originalFilename: 'gridfs_durability_test.pdf',
      mimeType: 'application/pdf',
      category: 'policy',
      userId: 'user_gridfs_01'
    });

    expect(saved.gridFsFileId).toBeTruthy();

    // Simulate Render container restart wiping local disk
    const absDiskPath = path.resolve(process.cwd(), saved.storagePath);
    if (fs.existsSync(absDiskPath)) {
      fs.unlinkSync(absDiskPath);
    }

    const verify = await documentStorageService.verifyIntegrity(saved.documentId);
    expect(verify.verified).toBe(true);
    expect(verify.actualHash).toBe(expectedHash);

    const { stream } = await documentStorageService.getDocumentStream(saved.documentId, 'user_gridfs_01');
    const chunks: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      stream.on('data', (c) => chunks.push(Buffer.from(c)));
      stream.on('end', () => resolve());
      stream.on('error', reject);
    });
    expect(Buffer.concat(chunks).equals(payload)).toBe(true);
  });

  it('5. Enforces policy ownership when an authenticated non-owner requests an owned policy', async () => {
    const ownerUser = await User.create({
      name: 'Owner', email: 'owner_u1@test.com', passwordHash: 'h', salt: 's', token: 'tok_owner_1'
    });
    await User.create({
      name: 'Other', email: 'other_u2@test.com', passwordHash: 'h', salt: 's', token: 'tok_other_2'
    });
    await Policy.create({
      _id: 'pol_owned_test_1',
      ownerUserId: ownerUser._id.toString(),
      insurer: 'ICICI Lombard',
      sumInsured: 500000
    });

    const ownerRes = await request(app)
      .get('/api/policy/pol_owned_test_1')
      .set('Authorization', 'Bearer tok_owner_1');
    expect(ownerRes.status).toBe(200);

    const otherRes = await request(app)
      .get('/api/policy/pol_owned_test_1')
      .set('Authorization', 'Bearer tok_other_2');
    expect(otherRes.status).toBe(403);
  });
});
