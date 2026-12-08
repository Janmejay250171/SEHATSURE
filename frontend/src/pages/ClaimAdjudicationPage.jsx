import React, { useState, useEffect } from 'react';
import {
  FileText,
  UploadCloud,
  Shield,
  ShieldCheck,
  ShieldAlert,
  AlertTriangle,
  Scale,
  Calendar,
  Building,
  RefreshCw,
  Plus,
  CheckCircle2,
  FileCheck,
  Info,
  ChevronRight,
  GitCompare,
  Sparkles
} from 'lucide-react';
import {
  uploadBillPdf,
  getDemoClaimScenarios,
  createClaimAssessment,
  getClaimAssessment,
  getClaimLedger,
  getClaimEvidence,
  updateClaimItem,
  reassessClaim,
  compareClaimAssessments,
  recordClaimSettlement,
  getCalibrationMetrics,
  enqueueBatchClaimAudit,
  getBatchJobStatusApi,
  getBatchCsvExportUrl
} from '../services/api';
import ClaimScenarioSelector from '../components/ClaimScenarioSelector';
import ClaimLedgerTable from '../components/ClaimLedgerTable';
import ClaimEvidencePanel from '../components/ClaimEvidencePanel';
import ClaimCalculationTrace from '../components/ClaimCalculationTrace';
import ClaimComparisonDiff from '../components/ClaimComparisonDiff';
import ClaimItemEditModal from '../components/ClaimItemEditModal';

function formatInr(paise) {
  if (paise === null || paise === undefined || isNaN(paise)) return '₹0.00';
  const rupees = paise / 100;
  return `₹${rupees.toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })}`;
}

export default function ClaimAdjudicationPage({
  activePolicy = null,
  onBackToPolicy = null,
  onGoToUpload = null
}) {
  // Scenarios & Inputs
  const [scenarios, setScenarios] = useState([]);
  const [activeScenarioId, setActiveScenarioId] = useState('scenario-1-supported');
  const [treatmentDate, setTreatmentDate] = useState('2025-04-10');
  const [policyFamilyId, setPolicyFamilyId] = useState('syn_fam_health_01');
  const [hospitalName, setHospitalName] = useState('Apollo Hospitals Bengaluru');

  // Staged Bill & Line Items
  const [stagedBill, setStagedBill] = useState(null);
  const [lineItems, setLineItems] = useState([]);
  const [isUploadingBill, setIsUploadingBill] = useState(false);
  const [uploadError, setUploadError] = useState(null);

  // Active Claim & Assessment State
  const [currentClaim, setCurrentClaim] = useState(null);
  const [currentLedger, setCurrentLedger] = useState(null);
  const [currentEvidence, setCurrentEvidence] = useState([]);
  const [isAssessing, setIsAssessing] = useState(false);
  const [assessmentError, setAssessmentError] = useState(null);

  // Reassessment & Comparison
  const [comparisonResult, setComparisonResult] = useState(null);
  const [isReassessing, setIsReassessing] = useState(false);
  const [editingItem, setEditingItem] = useState(null);
  const [isSavingEdit, setIsSavingEdit] = useState(false);

  // Pilot Settlement Calibration State
  const [calibration, setCalibration] = useState(null);
  const [actualApprovedRupees, setActualApprovedRupees] = useState('');
  const [avoidablePreventedRupees, setAvoidablePreventedRupees] = useState('');
  const [tpaQueryRaised, setTpaQueryRaised] = useState(false);
  const [tpaQueryReason, setTpaQueryReason] = useState('');
  const [settlementInsurer, setSettlementInsurer] = useState('');
  const [isSavingSettlement, setIsSavingSettlement] = useState(false);
  const [settlementFeedback, setSettlementFeedback] = useState(null);

  // Batch Retrospective Audit Queue State
  const [batchJob, setBatchJob] = useState(null);
  const [isBatchUploading, setIsBatchUploading] = useState(false);
  const [batchError, setBatchError] = useState(null);

  const refreshCalibration = () => {
    getCalibrationMetrics()
      .then(setCalibration)
      .catch(() => {});
  };

  // 1. Fetch Demo Scenarios & Pilot Calibration Metrics on mount
  useEffect(() => {
    refreshCalibration();
    getDemoClaimScenarios()
      .then((data) => {
        setScenarios(data);
        if (data && data.length > 0) {
          // Pre-load default Scenario 1
          loadScenario(data[0]);
        }
      })
      .catch((err) => {
        console.warn('Could not load demo scenarios:', err);
      });
  }, []);

  // Sync activePolicy if provided
  useEffect(() => {
    if (activePolicy && (activePolicy._id || activePolicy.policyId)) {
      setPolicyFamilyId(activePolicy._id || activePolicy.policyId);
    }
  }, [activePolicy]);

  const loadScenario = async (sc) => {
    setActiveScenarioId(sc.id);
    const dateToUse = sc.treatmentDate || sc.treatmentDatePre || '2025-04-10';
    setTreatmentDate(dateToUse);
    setPolicyFamilyId(sc.policyFamilyId || 'syn_fam_health_01');
    setHospitalName(sc.hospitalName || 'Apollo Hospitals Bengaluru');
    setComparisonResult(null);
    setAssessmentError(null);
    setUploadError(null);

    // Convert items into structured ClaimLineItem format
    const convertedItems = sc.billItems.map((item, idx) => ({
      itemId: item.itemId || `item_${idx + 1}`,
      originalDescription: item.originalDescription,
      category: item.category,
      quantity: item.quantity || 1,
      unitPricePaise: item.unitPricePaise || Math.round(item.claimedAmountRupees * 100),
      claimedAmountPaise: item.claimedAmountPaise || Math.round(item.claimedAmountRupees * 100),
      currency: 'INR',
      provenance: {
        sourceType: 'STRUCTURED_JSON_TEMPLATE',
        rawExtractedText: item.originalDescription,
        extractedTimestamp: new Date().toISOString(),
        confidenceScore: 1.0
      },
      classificationStatus: 'AUTOMATIC_EXACT',
      reviewFlags: sc.category === 'REVIEW_REQUIRED' ? ['UNVERIFIED_THERAPY'] : [],
      isNonPayableByRegulation: false
    }));

    const totalPaise = convertedItems.reduce((acc, it) => acc + it.claimedAmountPaise, 0);

    const billObj = {
      billId: sc.billId || `bill_${Date.now()}`,
      hospitalName: sc.hospitalName || 'Apollo Hospitals Bengaluru',
      billDate: dateToUse,
      originalBillTotalPaise: totalPaise,
      calculatedItemsTotalPaise: totalPaise,
      reconciliationDifferencePaise: 0,
      reconciliationStatus: 'RECONCILED',
      currency: 'INR',
      lineItems: convertedItems,
      uploadedAt: new Date().toISOString(),
      extractedAt: new Date().toISOString()
    };

    setStagedBill(billObj);
    setLineItems(convertedItems);

    // Automatically trigger assessment for the selected scenario
    await runAssessment(billObj, sc.policyFamilyId || 'syn_fam_health_01', dateToUse);
  };

  const handleFileUpload = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setIsUploadingBill(true);
    setUploadError(null);
    setActiveScenarioId(null);
    setComparisonResult(null);

    try {
      const extracted = await uploadBillPdf(file);
      const billObj = {
        billId: extracted.billId || `bill_${Date.now()}`,
        hospitalName: extracted.hospitalName || 'Hospital Provider',
        billDate: extracted.billDate || treatmentDate,
        originalBillTotalPaise: extracted.originalBillTotalPaise,
        calculatedItemsTotalPaise: extracted.calculatedItemsTotalPaise,
        reconciliationDifferencePaise: extracted.reconciliationDifferencePaise,
        reconciliationStatus: extracted.reconciliationStatus,
        currency: 'INR',
        lineItems: extracted.lineItems,
        uploadedAt: new Date().toISOString(),
        extractedAt: new Date().toISOString()
      };

      setStagedBill(billObj);
      setLineItems(extracted.lineItems);
      if (extracted.hospitalName) setHospitalName(extracted.hospitalName);
      if (extracted.billDate) setTreatmentDate(extracted.billDate);

      const targetFamilyId = activePolicy?._id || activePolicy?.policyId || policyFamilyId;
      setPolicyFamilyId(targetFamilyId);

      // Run assessment on extracted invoice against active uploaded policy (or selected family)
      await runAssessment(billObj, targetFamilyId, extracted.billDate || treatmentDate);
    } catch (err) {
      setUploadError(err.message || 'Failed to extract itemized bill PDF.');
    } finally {
      setIsUploadingBill(false);
    }
  };

  const runAssessment = async (billObj, famId, tDate) => {
    setIsAssessing(true);
    setAssessmentError(null);

    try {
      const isUsingActivePolicy = Boolean(activePolicy?._id && (famId === activePolicy._id || famId === activePolicy.policyId));
      const assessment = await createClaimAssessment({
        policyFamilyId: famId,
        policyId: isUsingActivePolicy ? activePolicy._id : null,
        treatmentDate: tDate,
        bill: billObj
      });

      setCurrentClaim(assessment);
      if (assessment.ledger) setCurrentLedger(assessment.ledger);

      // Fetch evidence citations
      try {
        const evidenceData = await getClaimEvidence(assessment.claimId);
        setCurrentEvidence(evidenceData.verifiedItemEvidence || []);
      } catch (evErr) {
        console.warn('Could not fetch evidence citations:', evErr);
      }
    } catch (err) {
      setAssessmentError(err.message || 'Failed to execute claim adjudication.');
    } finally {
      setIsAssessing(false);
    }
  };

  // Safe Human-in-the-Loop Reassessment
  const handleSaveItemEdit = async (updatedItemData) => {
    if (!currentClaim) return;
    setIsSavingEdit(true);

    try {
      // 1. Update line item via backend
      await updateClaimItem(currentClaim.claimId, updatedItemData.itemId, {
        originalDescription: updatedItemData.description,
        claimedAmountPaise: updatedItemData.claimedAmountPaise,
        category: updatedItemData.category,
        correctionReason: updatedItemData.correctionNote || 'Manual adjustment by user'
      });

      // 2. Trigger safe reassessment
      const reassessResult = await reassessClaim(
        currentClaim.claimId,
        `Line item corrected: ${updatedItemData.description} (${formatInr(updatedItemData.claimedAmountPaise)})`
      );

      // 3. Update active assessment state
      setCurrentClaim(reassessResult.current);
      if (reassessResult.current.ledger) {
        setCurrentLedger(reassessResult.current.ledger);
      }
      setComparisonResult(reassessResult.comparison);

      // Refresh evidence
      const evData = await getClaimEvidence(currentClaim.claimId);
      setCurrentEvidence(evData.verifiedItemEvidence || []);

      setEditingItem(null);
    } catch (err) {
      alert(`Reassessment failed: ${err.message}`);
    } finally {
      setIsSavingEdit(false);
    }
  };

  const handleSaveSettlement = async (e) => {
    e.preventDefault();
    if (!currentClaim?.claimId || actualApprovedRupees === '') return;
    setIsSavingSettlement(true);
    setSettlementFeedback(null);
    try {
      const updated = await recordClaimSettlement(currentClaim.claimId, {
        actualApprovedRupees: Number(actualApprovedRupees),
        avoidableDeductionPreventedRupees: Number(avoidablePreventedRupees || 0),
        tpaQueryRaised,
        tpaQueryReason: tpaQueryReason.trim() || null,
        insurerName: settlementInsurer.trim() || activePolicy?.insurer || null
      });
      setCurrentClaim(updated);
      setSettlementFeedback(
        `Saved settlement ground truth (Prediction error: ${updated.actualSettlement?.predictionErrorPercent ?? 0}%).`
      );
      refreshCalibration();
    } catch (err) {
      setSettlementFeedback(`Error: ${err.message}`);
    } finally {
      setIsSavingSettlement(false);
    }
  };

  const handleBatchUpload = async (e) => {
    const files = Array.from(e.target.files || []);
    if (files.length === 0) return;
    setIsBatchUploading(true);
    setBatchError(null);
    try {
      const targetFamilyId = activePolicy?._id || activePolicy?.policyId || policyFamilyId;
      const job = await enqueueBatchClaimAudit(files, {
        hospitalName: hospitalName || 'Hospital Pilot Batch',
        policyFamilyId: targetFamilyId,
        policyId: activePolicy?._id || null,
        insurerName: activePolicy?.insurer || null
      });
      setBatchJob(job);

      // Poll batch status briefly until finished
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 800));
        const latest = await getBatchJobStatusApi(job.batchId);
        setBatchJob(latest);
        if (latest.status === 'COMPLETED' || latest.status === 'COMPLETED_WITH_ERRORS' || latest.status === 'FAILED') {
          refreshCalibration();
          break;
        }
      }
    } catch (err) {
      setBatchError(err.message || 'Batch upload failed.');
    } finally {
      setIsBatchUploading(false);
    }
  };

  const handleResetToUpload = () => {
    setActiveScenarioId(null);
    setCurrentClaim(null);
    setCurrentLedger(null);
    setComparisonResult(null);
    setStagedBill(null);
    setLineItems([]);
  };

  const getStatusBadgeClass = (status) => {
    switch (status) {
      case 'ADJUDICATED':
        return 'badge-success';
      case 'PENDING_HUMAN_REVIEW':
        return 'badge-warning';
      case 'INCOMPLETE':
      case 'REJECTED':
        return 'badge-danger';
      default:
        return 'badge-neutral';
    }
  };

  return (
    <div className="claim-page-container animate-fade-in">
      {/* Header & Product Banner */}
      <section className="claim-hero-section">
        <div className="claim-hero-badge">
          <Sparkles size={14} />
          Claim Intelligence
        </div>
        <h1 className="claim-hero-title">Claim Breakdown & Verification</h1>
        <p className="claim-hero-desc">
          Pre-submission TPA bill audit against policy clauses, proportionate room rent rules, and IRDAI non-payables.
        </p>
        <p style={{ fontSize: '12px', color: '#475569', marginTop: '8px' }}>
          <strong>Estimate Notice:</strong> Pre-submission financial audit for decision support only — final claim admissibility remains strictly with your insurer/TPA.
        </p>
      </section>

      {/* Pilot Calibration & Settlement Accuracy Metrics Bar */}
      {calibration && (
        <section
          className="workspace-card"
          aria-label="Pilot Settlement Calibration"
          style={{ marginBottom: '16px', padding: '14px 18px', background: '#f8fafc', border: '1px solid #cbd5e1' }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px' }}>
            <div>
              <div style={{ fontSize: '12px', fontWeight: 700, color: '#0f766e', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                Hospital TPA Pre-Audit Calibration
              </div>
              <div style={{ fontSize: '13px', color: '#334155', marginTop: '2px' }}>
                Audited Claims: <strong>{calibration.totalClaimsAudited}</strong> • Recorded Settlements: <strong>{calibration.settledClaimsCount}</strong>
                {calibration.settledClaimsCount > 0 && (
                  <>
                    {' '}• Mean Error: <strong>{calibration.meanAbsoluteErrorPercent}%</strong> • Within ±5%: <strong>{calibration.within5PercentCount}/{calibration.settledClaimsCount}</strong> • Query Rate: <strong>{calibration.tpaQueryRatePercent}%</strong> • Deductions Avoided: <strong>{formatInr(calibration.totalAvoidableDeductionsPreventedPaise)}</strong>
                  </>
                )}
              </div>
            </div>
            <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
              <label className="pill-btn pill-btn-ghost" style={{ cursor: 'pointer', fontSize: '12.5px', padding: '7px 12px' }}>
                <input
                  type="file"
                  multiple
                  accept=".pdf,image/png,image/jpeg,image/webp"
                  style={{ display: 'none' }}
                  onChange={handleBatchUpload}
                  disabled={isBatchUploading}
                />
                {isBatchUploading ? 'Auditing Batch...' : 'Batch Upload Bills (Retrospective)'}
              </label>
              <a
                href={getBatchCsvExportUrl(batchJob?.batchId || null)}
                className="pill-btn pill-btn-primary"
                style={{ fontSize: '12.5px', padding: '7px 14px', textDecoration: 'none' }}
              >
                Export Excel / CSV
              </a>
            </div>
          </div>
          {batchJob && (
            <div style={{ marginTop: '10px', fontSize: '12.5px', color: '#0f172a', background: '#ecfeff', padding: '8px 12px', borderRadius: '8px', border: '1px solid #a5f3fc' }}>
              Batch <strong className="font-mono">{batchJob.batchId}</strong>: <strong>{batchJob.status}</strong> — {batchJob.processedBundles}/{batchJob.totalBundles} processed ({batchJob.succeededBundles} succeeded, {batchJob.failedBundles} failed)
            </div>
          )}
          {batchError && (
            <div style={{ marginTop: '8px', fontSize: '12.5px', color: '#dc2626' }}>{batchError}</div>
          )}
        </section>
      )}

      {/* Demonstration Scenario Picker */}
      <ClaimScenarioSelector
        scenarios={scenarios}
        activeScenarioId={activeScenarioId}
        onSelectScenario={loadScenario}
        onResetToUpload={handleResetToUpload}
      />

      {/* Main Workflow Grid */}
      <div className="claim-workspace-grid">
        {/* Section C: Executive Financial Adjudication Summary (Prioritized Upfront) */}
        {currentLedger && (
          <section className="workspace-card financial-summary-card" aria-label="Claim Summary" style={{ gridColumn: '1 / -1' }}>
            <div className="card-header-flex">
              <div className="header-title-box">
                <Scale size={18} className="text-primary" />
                <h3>Claim Summary</h3>
              </div>
              <span className={`status-pill ${getStatusBadgeClass(currentClaim?.status)}`}>
                {currentClaim?.status?.replace(/_/g, ' ')}
              </span>
            </div>

            <div className="card-body">
              <div className="financial-kpi-grid">
                <div className="kpi-box kpi-claimed">
                  <span className="kpi-label">TOTAL BILLED</span>
                  <span className="kpi-val font-mono">{formatInr(currentLedger.totalClaimedPaise)}</span>
                  <span className="kpi-sub">Invoice amount</span>
                </div>

                <div className="kpi-box kpi-disallowed">
                  <span className="kpi-label">DISALLOWED / CAPPED</span>
                  <span className="kpi-val font-mono text-danger">
                    -{formatInr(
                      currentLedger.totalExcludedNonPayablePaise +
                        currentLedger.totalProportionateDisallowancePaise +
                        currentLedger.totalSublimitDisallowancePaise
                    )}
                  </span>
                  <span className="kpi-sub">Exclusions & sublimits</span>
                </div>

                <div className="kpi-box kpi-payable">
                  <span className="kpi-label">INSURANCE PAYS</span>
                  <span className="kpi-val font-mono font-bold text-success">
                    {formatInr(currentLedger.finalInsurerPayablePaise)}
                  </span>
                  <span className="kpi-sub">Estimated payout</span>
                </div>

                <div className="kpi-box kpi-patient">
                  <span className="kpi-label">YOU PAY</span>
                  <span className="kpi-val font-mono font-bold text-danger">
                    {formatInr(currentLedger.totalPatientResponsibilityPaise)}
                  </span>
                  <span className="kpi-sub">Co-pay & non-payables</span>
                </div>
              </div>
            </div>
          </section>
        )}

        {/* Section A: Bill Input & Ingestion Card */}
        <section className="workspace-card" aria-label="Invoice Configuration">
          <div className="card-header-flex">
            <div className="header-title-box">
              <Building size={18} className="text-primary" />
              <h3>1. Bill Details & Upload</h3>
            </div>
            {stagedBill && (
              <span className={`reconciliation-pill pill-${stagedBill.reconciliationStatus?.toLowerCase()}`}>
                {stagedBill.reconciliationStatus}
              </span>
            )}
          </div>

          <div className="card-body">
            <div className="form-row-3">
              <div className="form-field">
                <label className="form-label">Hospital</label>
                <input
                  type="text"
                  className="form-input"
                  value={hospitalName}
                  onChange={(e) => setHospitalName(e.target.value)}
                  placeholder="e.g. Apollo Hospitals"
                />
              </div>

              <div className="form-field">
                <label className="form-label">Admission Date</label>
                <input
                  type="date"
                  className="form-input font-mono"
                  value={treatmentDate}
                  onChange={(e) => {
                    setTreatmentDate(e.target.value);
                    if (stagedBill) {
                      runAssessment(stagedBill, policyFamilyId, e.target.value);
                    }
                  }}
                  required
                />
              </div>

              <div className="form-field">
                <label className="form-label">Policy ID</label>
                <input
                  type="text"
                  className="form-input font-mono"
                  value={policyFamilyId}
                  onChange={(e) => setPolicyFamilyId(e.target.value)}
                  placeholder="e.g. syn_fam_health_01"
                />
              </div>
            </div>

            {/* Upload Zone */}
            <div className="bill-upload-dropzone">
              <input
                id="bill-file-input"
                type="file"
                accept=".pdf,image/png,image/jpeg,image/webp"
                className="hidden-file-input"
                onChange={handleFileUpload}
                disabled={isUploadingBill}
              />
              <label htmlFor="bill-file-input" className="dropzone-label">
                <UploadCloud size={32} className="text-primary" />
                <span className="dropzone-text">
                  {isUploadingBill
                    ? 'Extracting invoice items via OCR...'
                    : 'Upload hospital bill (PDF or Phone Photo: PNG/JPG/WebP)'}
                </span>
                <span className="dropzone-sub">
                  Supports digital PDFs, scanned bills, and mobile camera photos via Multimodal OCR
                </span>
              </label>
            </div>

            {uploadError && (
              <div className="error-banner animate-fade-in">
                <AlertTriangle size={16} />
                <span>{uploadError}</span>
              </div>
            )}

            {/* Extracted Bill Quick Summary */}
            {stagedBill && (
              <div className="staged-bill-summary">
                <div className="bill-metric">
                  <span className="metric-label">Bill Total</span>
                  <span className="metric-val font-mono">{formatInr(stagedBill.originalBillTotalPaise)}</span>
                </div>
                <div className="bill-metric">
                  <span className="metric-label">Items Sum</span>
                  <span className="metric-val font-mono">{formatInr(stagedBill.calculatedItemsTotalPaise)}</span>
                </div>
                <div className="bill-metric">
                  <span className="metric-label">Items Count</span>
                  <span className="metric-val font-bold">{stagedBill.lineItems?.length || 0} items</span>
                </div>
              </div>
            )}
          </div>
        </section>

        {/* Section B: Policy Version Applicability Resolution */}
        {currentClaim && (
          <section className="workspace-card" aria-label="Policy Version Applicability">
            <div className="card-header-flex">
              <div className="header-title-box">
                <Calendar size={18} className="text-primary" />
                <h3>2. Matched Policy</h3>
              </div>
              <span className="badge-primary font-mono text-sm">
                Treatment Date: {currentClaim.treatmentDate}
              </span>
            </div>

            <div className="card-body">
              <div className="version-resolution-box">
                <div className="resolution-col">
                  <span className="res-label">Base Policy:</span>
                  <span className="res-value font-mono font-semibold text-primary">
                    {currentClaim.selectedPolicyVersionId || 'No matching policy version'}
                  </span>
                  <span className="res-note">
                    Active on admission date
                  </span>
                </div>

                <div className="resolution-col">
                  <span className="res-label">Endorsements:</span>
                  {currentClaim.applicableAmendmentIds && currentClaim.applicableAmendmentIds.length > 0 ? (
                    <div className="amendments-tag-list">
                      {currentClaim.applicableAmendmentIds.map((amId) => (
                        <span key={amId} className="amendment-pill font-mono">
                          Endorsement: {amId}
                        </span>
                      ))}
                    </div>
                  ) : (
                    <span className="text-muted text-sm">None applied for this date.</span>
                  )}
                </div>
              </div>

              {currentClaim.reviewStatus !== 'NOT_REQUIRED' && (
                <div className="review-alert-box animate-fade-in">
                  <ShieldAlert size={18} className="text-warning flex-shrink-0" />
                  <div>
                    <h4 className="alert-title">Review Actions Required</h4>
                    <ul className="alert-reasons-list">
                      {currentClaim.reviewReasons?.map((r, idx) => (
                        <li key={idx}>{r}</li>
                      ))}
                    </ul>
                  </div>
                </div>
              )}
            </div>
          </section>
        )}

        {/* Section G: Side-by-Side Comparison Diff (When Reassessed) */}
        {comparisonResult && (
          <ClaimComparisonDiff
            comparison={comparisonResult}
            onClose={() => setComparisonResult(null)}
          />
        )}

        {/* Section D: Itemized Adjustments Ledger */}
        {currentLedger && (
          <section className="workspace-card" aria-label="Itemized Adjustments Ledger">
            <div className="card-header-flex">
              <div className="header-title-box">
                <FileText size={18} className="text-primary" />
                <h3>3. Itemized Breakdown</h3>
              </div>
              <span className="text-sm text-secondary">
                Click any line item for details
              </span>
            </div>

            <div className="card-body">
              <ClaimLedgerTable
                ledger={currentLedger}
                verifiedEvidence={currentEvidence}
                onOpenEditModal={(item) => setEditingItem(item)}
                isReassessing={isSavingEdit}
              />
            </div>
          </section>
        )}

        {/* Section E: Clause Evidence & Uncertainty Panel */}
        {currentEvidence && currentEvidence.length > 0 && (
          <section className="workspace-card" aria-label="Clause Evidence and Audit">
            <div className="card-header-flex">
              <div className="header-title-box">
                <Shield size={18} className="text-primary" />
                <h3>4. Policy Evidence</h3>
              </div>
            </div>

            <div className="card-body">
              <ClaimEvidencePanel
                verifiedEvidence={currentEvidence}
                policyVersionId={currentClaim?.selectedPolicyVersionId}
                amendmentIds={currentClaim?.applicableAmendmentIds}
              />
            </div>
          </section>
        )}

        {/* Section F: Mathematical Calculation Trace Waterfall */}
        {currentLedger && (
          <section className="workspace-card" aria-label="Mathematical Calculation Trace">
            <div className="card-body">
              <ClaimCalculationTrace
                ledger={currentLedger}
                traceId={currentClaim?.traceId}
              />
            </div>
          </section>
        )}

        {/* Section H: Record Actual TPA Settlement Outcome (Ground-Truth Calibration) */}
        {currentClaim && currentLedger && (
          <section className="workspace-card" aria-label="Actual TPA Settlement Outcome" style={{ gridColumn: '1 / -1' }}>
            <div className="card-header-flex">
              <div className="header-title-box">
                <CheckCircle2 size={18} className="text-primary" />
                <h3>5. Record Actual TPA Settlement (Calibration & ROI)</h3>
              </div>
              {currentClaim.actualSettlement && (
                <span className="badge-success font-mono text-sm">
                  Error: {currentClaim.actualSettlement.predictionErrorPercent}%
                </span>
              )}
            </div>
            <div className="card-body">
              <form onSubmit={handleSaveSettlement} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '12px', alignItems: 'end' }}>
                <div className="form-field">
                  <label className="form-label">Actual TPA Approved (₹)</label>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    required
                    className="form-input font-mono"
                    value={actualApprovedRupees}
                    onChange={(e) => setActualApprovedRupees(e.target.value)}
                    placeholder={String(Math.round((currentLedger.finalInsurerPayablePaise || 0) / 100))}
                  />
                </div>
                <div className="form-field">
                  <label className="form-label">Avoidable Deductions Saved (₹)</label>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    className="form-input font-mono"
                    value={avoidablePreventedRupees}
                    onChange={(e) => setAvoidablePreventedRupees(e.target.value)}
                    placeholder="e.g. 12000"
                  />
                </div>
                <div className="form-field">
                  <label className="form-label">Insurer / TPA Name</label>
                  <input
                    type="text"
                    className="form-input"
                    value={settlementInsurer}
                    onChange={(e) => setSettlementInsurer(e.target.value)}
                    placeholder={activePolicy?.insurer || 'e.g. Medi Assist / ICICI'}
                  />
                </div>
                <div className="form-field">
                  <label className="form-label" style={{ display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={tpaQueryRaised}
                      onChange={(e) => setTpaQueryRaised(e.target.checked)}
                    />
                    TPA Query Raised?
                  </label>
                  <input
                    type="text"
                    className="form-input"
                    value={tpaQueryReason}
                    onChange={(e) => setTpaQueryReason(e.target.value)}
                    placeholder="Optional query reason"
                  />
                </div>
                <div>
                  <button
                    type="submit"
                    className="pill-btn pill-btn-primary"
                    disabled={isSavingSettlement}
                    style={{ width: '100%' }}
                  >
                    {isSavingSettlement ? 'Saving...' : 'Save Actual Settlement'}
                  </button>
                </div>
              </form>
              {settlementFeedback && (
                <div style={{ marginTop: '10px', fontSize: '13px', color: '#0f766e', fontWeight: 600 }}>
                  {settlementFeedback}
                </div>
              )}
            </div>
          </section>
        )}
      </div>

      {/* Human-in-the-Loop Item Edit Modal */}
      {editingItem && (
        <ClaimItemEditModal
          isOpen={Boolean(editingItem)}
          onClose={() => setEditingItem(null)}
          item={editingItem}
          onSaveItem={handleSaveItemEdit}
          isSaving={isSavingEdit}
        />
      )}
    </div>
  );
}
