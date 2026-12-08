import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import claimRoutes from '../src/routes/claimRoutes.js';
import {
  normalizeDeductionReason,
  matchPredictedVsActualDeductions
} from '../src/services/deductionTaxonomyService.js';

let mongoServer: MongoMemoryServer;
const app = express();
app.use(express.json());
app.use('/api/claims', claimRoutes);

describe('Build Track: Claim Bundle Workflow, Batch Queue, Deduction Taxonomy & CSV Export', () => {
  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  it('1. Normalizes TPA deduction text into canonical taxonomy codes and matches line-by-line', () => {
    expect(normalizeDeductionReason('PPE Kit & Gloves non-payable consumables IRDAI Annexure I')).toBe('IRDAI_NON_PAYABLE');
    expect(normalizeDeductionReason('Surgeon fee proportionate deduction due to deluxe room')).toBe('PROPORTIONATE_DEDUCTION');
    expect(normalizeDeductionReason('Missing implant barcode sticker documentation query')).toBe('DOCUMENTATION_DEFICIENCY');
    expect(normalizeDeductionReason('Excess over agreed GIPSA PPN tariff rate')).toBe('TARIFF_EXCESS');

    const summary = matchPredictedVsActualDeductions(
      [
        { itemDescription: 'PPE Kit and Gloves', reasonCode: 'IRDAI_NON_PAYABLE', deductedAmountPaise: 450000 },
        { itemDescription: 'Surgeon Fee Proportionate Cut', reasonCode: 'PROPORTIONATE_DEDUCTION', deductedAmountPaise: 1500000 },
        { itemDescription: 'Extra Nursing Charge', reasonCode: 'ROOM_RENT_EXCESS', deductedAmountPaise: 200000 }
      ],
      [
        { itemDescription: 'Consumables & Gloves', deductedAmountPaise: 450000, rawReasonText: 'IRDAI Non-Payable Annexure 1' },
        { itemDescription: 'Surgeon Fee Disallowed', deductedAmountPaise: 1500000, rawReasonText: 'Proportionate room rent cut' },
        { itemDescription: 'Implant Sticker Missing', deductedAmountPaise: 800000, rawReasonText: 'Missing implant invoice documentation', isDisputable: true }
      ]
    );

    expect(summary.matchedCount).toBe(2);
    expect(summary.missedByEngineCount).toBe(1);
    expect(summary.overPredictedByEngineCount).toBe(1);
    expect(summary.potentiallyAvoidablePaise).toBe(450000 + 1500000 + 800000);
    expect(summary.breakdownByReasonCode['DOCUMENTATION_DEFICIENCY'].actualPaise).toBe(800000);
  });

  it('2. Enforces ClaimBundle status workflow and reconciles line-level deductions into CALIBRATED', async () => {
    const createRes = await request(app)
      .post('/api/claims/bundles')
      .send({
        hospitalName: 'Manipal Hospital Pune',
        claimReferenceNumber: 'IPD-2025-1001',
        tpaName: 'Medi Assist',
        insurerName: 'ICICI Lombard',
        procedureName: 'Laparoscopic Appendectomy',
        policyFamilyId: 'syn_fam_health_01',
        admissionDate: '2025-04-10',
        dischargeDate: '2025-04-13',
        treatmentDate: '2025-04-10',
        bill: {
          billId: 'bill_bnd_01',
          hospitalName: 'Manipal Hospital Pune',
          originalBillTotalPaise: 10000000,
          calculatedItemsTotalPaise: 10000000,
          reconciliationDifferencePaise: 0,
          reconciliationStatus: 'RECONCILED',
          currency: 'INR',
          lineItems: [
            {
              itemId: 'i1',
              originalDescription: 'Surgeon Fee Appendectomy',
              category: 'SURGEON_CONSULTATION',
              quantity: 1,
              unitPricePaise: 9500000,
              claimedAmountPaise: 9500000
            },
            {
              itemId: 'i2',
              originalDescription: 'Sterile Gloves PPE Kit',
              category: 'CONSUMABLES_NON_PAYABLES',
              quantity: 1,
              unitPricePaise: 500000,
              claimedAmountPaise: 500000
            }
          ]
        }
      });

    expect(createRes.status).toBe(201);
    const bundleId = createRes.body.data.bundleId;
    expect(createRes.body.data.status).toBe('UPLOADED');

    // Invalid jump UPLOADED -> CALIBRATED should fail
    const badJump = await request(app)
      .patch(`/api/claims/bundles/${bundleId}/status`)
      .send({ status: 'CALIBRATED' });
    expect(badJump.status).toBe(400);

    // Run audit
    const auditRes = await request(app).post(`/api/claims/bundles/${bundleId}/audit`).send({});
    expect(auditRes.status).toBe(200);
    expect(auditRes.body.data.status).toBe('AUDITED');
    expect(auditRes.body.data.claimId).toMatch(/^clm_/);

    // Reconcile line-level TPA deductions -> transitions to CALIBRATED
    const recRes = await request(app)
      .post(`/api/claims/bundles/${bundleId}/reconcile-deductions`)
      .send({
        actualApprovedRupees: 85500,
        actualDeductions: [
          {
            itemDescription: 'Sterile Gloves PPE Kit',
            deductedAmountRupees: 5000,
            rawReasonText: 'IRDAI Annexure I non-payable consumables'
          }
        ]
      });
    expect(recRes.status).toBe(200);
    expect(recRes.body.data.status).toBe('CALIBRATED');
    expect(recRes.body.data.deductionReconciliation.matchedCount).toBe(1);
  }, 30000);

  it('3. Processes batch retrospective upload via Mongo-backed job queue and exports Excel-ready CSV', async () => {
    const batchRes = await request(app)
      .post('/api/claims/bundles/batch')
      .send({
        hospitalName: 'Sahyadri Hospital Pune',
        bundles: [
          {
            hospitalName: 'Sahyadri Hospital Pune',
            claimReferenceNumber: 'BATCH-CLM-01',
            tpaName: 'Vidal Health',
            insurerName: 'HDFC ERGO',
            procedureName: 'Appendectomy',
            treatmentDate: '2025-04-12',
            policyFamilyId: 'syn_fam_health_01',
            actualApprovedRupees: 40000,
            actualDeductions: [
              { itemDescription: 'PPE Kit', deductedAmountRupees: 3000, rawReasonText: 'Non-payable consumables' }
            ],
            bill: {
              billId: 'b_batch_1',
              originalBillTotalPaise: 5000000,
              calculatedItemsTotalPaise: 5000000,
              reconciliationDifferencePaise: 0,
              reconciliationStatus: 'RECONCILED',
              lineItems: [
                { itemId: 'b1_1', originalDescription: 'Surgeon Fee', category: 'SURGEON_CONSULTATION', quantity: 1, unitPricePaise: 4700000, claimedAmountPaise: 4700000 },
                { itemId: 'b1_2', originalDescription: 'PPE Kit', category: 'CONSUMABLES_NON_PAYABLES', quantity: 1, unitPricePaise: 300000, claimedAmountPaise: 300000 }
              ]
            }
          },
          {
            hospitalName: 'Sahyadri Hospital Pune',
            claimReferenceNumber: 'BATCH-CLM-02',
            tpaName: 'FHPL',
            insurerName: 'Star Health',
            procedureName: 'Cholecystectomy',
            treatmentDate: '2025-04-15',
            policyFamilyId: 'syn_fam_health_01',
            bill: {
              billId: 'b_batch_2',
              originalBillTotalPaise: 6000000,
              calculatedItemsTotalPaise: 6000000,
              reconciliationDifferencePaise: 0,
              reconciliationStatus: 'RECONCILED',
              lineItems: [
                { itemId: 'b2_1', originalDescription: 'OT Charges', category: 'OT_CHARGES', quantity: 1, unitPricePaise: 6000000, claimedAmountPaise: 6000000 }
              ]
            }
          }
        ]
      });

    expect(batchRes.status).toBe(202);
    const batchId = batchRes.body.data.batchId;

    // Poll until background queue completes
    let job: any = null;
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 300));
      const statusRes = await request(app).get(`/api/claims/bundles/batch/${batchId}`);
      job = statusRes.body.data;
      if (job.status === 'COMPLETED' || job.status === 'COMPLETED_WITH_ERRORS' || job.status === 'FAILED') {
        break;
      }
    }

    expect(job.status).toBe('COMPLETED');
    expect(job.totalBundles).toBe(2);
    expect(job.succeededBundles).toBe(2);
    expect(job.failedBundles).toBe(0);

    // Export CSV
    const csvRes = await request(app).get(`/api/claims/bundles/batch/${batchId}/export/csv`);
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers['content-type']).toContain('text/csv');
    expect(csvRes.text.startsWith('\uFEFF')).toBe(true);
    expect(csvRes.text).toContain('BATCH-CLM-01');
    expect(csvRes.text).toContain('BATCH-CLM-02');
    expect(csvRes.text).toContain('IRDAI_NON_PAYABLE');
    expect(csvRes.text).toContain('CALIBRATED');
    expect(csvRes.text).toContain('AUDITED');
  }, 45000);
});
