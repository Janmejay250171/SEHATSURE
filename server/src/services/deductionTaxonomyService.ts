import { ClaimAssessmentState, MoneyMinor } from '../types/claim.js';
import {
  ActualDeductionLine,
  DeductionLineMatch,
  DeductionReasonCode,
  DeductionReconciliationSummary
} from '../types/claimBundle.js';

export interface PredictedDeductionItem {
  itemDescription: string;
  reasonCode: DeductionReasonCode;
  deductedAmountPaise: MoneyMinor;
}

const TAXONOMY_RULES: Array<{ code: DeductionReasonCode; patterns: RegExp[] }> = [
  {
    code: 'PROPORTIONATE_DEDUCTION',
    patterns: [/proportionate/i, /room\s*rent\s*proportion/i, /associated\s*charges/i]
  },
  {
    code: 'ROOM_RENT_EXCESS',
    patterns: [/room\s*rent\s*excess/i, /bed\s*charges?\s*excess/i, /room\s*cap/i, /room\s*limit/i, /deluxe\s*room/i]
  },
  {
    code: 'IRDAI_NON_PAYABLE',
    patterns: [/non[-\s]*payable/i, /annexure\s*(?:1|i)/i, /consumable/i, /glove/i, /ppe/i, /registration/i, /admission\s*fee/i, /toilet/i]
  },
  {
    code: 'PACKAGE_EXCEEDED',
    patterns: [/package\s*(?:cap|limit|exceeded|rate)/i, /bundled\s*package/i, /ppn\s*package/i]
  },
  {
    code: 'TARIFF_EXCESS',
    patterns: [/tariff/i, /soc\s*excess/i, /reasonable\s*(?:and|&)\s*customary/i, /gipsa/i, /agreed\s*rate/i]
  },
  {
    code: 'SUBLIMIT_CAP',
    patterns: [/sub[-\s]*limit/i, /cataract\s*cap/i, /procedure\s*cap/i, /disease\s*limit/i]
  },
  {
    code: 'COPAY_DEDUCTION',
    patterns: [/co[-\s]*pay/i, /copayment/i, /zone\s*co[-\s]*pay/i, /senior\s*citizen/i]
  },
  {
    code: 'DEDUCTIBLE_APPLIED',
    patterns: [/deductible/i, /compulsory\s*excess/i, /aggregate\s*excess/i]
  },
  {
    code: 'POLICY_EXCLUSION',
    patterns: [/permanent\s*exclusion/i, /cosmetic/i, /experimental/i, /unproven/i, /waiting\s*period/i, /excl\d+/i, /excluded/i]
  },
  {
    code: 'DOCUMENTATION_DEFICIENCY',
    patterns: [/missing\s*document/i, /sticker/i, /implant\s*invoice/i, /justification/i, /query/i, /prescription\s*not/i, /report\s*not/i, /documentation/i]
  },
  {
    code: 'MEDICAL_NECESSITY_DISALLOWED',
    patterns: [/medical\s*necessity/i, /not\s*justified/i, /unnecessary\s*stay/i, /custodial/i]
  }
];

const AVOIDABLE_CODES = new Set<DeductionReasonCode>([
  'DOCUMENTATION_DEFICIENCY',
  'PROPORTIONATE_DEDUCTION',
  'IRDAI_NON_PAYABLE',
  'TARIFF_EXCESS',
  'PACKAGE_EXCEEDED'
]);

/**
 * Maps arbitrary TPA settlement / adjudication deduction text to a canonical DeductionReasonCode.
 */
export function normalizeDeductionReason(rawText: string, explicitCode?: DeductionReasonCode): DeductionReasonCode {
  if (explicitCode && explicitCode !== 'OTHER_UNCLASSIFIED') {
    return explicitCode;
  }
  const text = (rawText || '').trim();
  if (!text) return 'OTHER_UNCLASSIFIED';

  for (const rule of TAXONOMY_RULES) {
    if (rule.patterns.some((p) => p.test(text))) {
      return rule.code;
    }
  }
  return 'OTHER_UNCLASSIFIED';
}

function tokenJaccard(a: string, b: string): number {
  const tokenize = (s: string) =>
    new Set(
      s
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((t) => t.length > 2)
    );
  const setA = tokenize(a);
  const setB = tokenize(b);
  if (setA.size === 0 || setB.size === 0) return 0;
  let inter = 0;
  for (const t of setA) {
    if (setB.has(t)) inter++;
  }
  return inter / (setA.size + setB.size - inter);
}

/**
 * Extracts normalized predicted deduction lines from an adjudicated ClaimAssessmentState.
 */
export function extractPredictedDeductionsFromClaim(claim: ClaimAssessmentState): PredictedDeductionItem[] {
  const predicted: PredictedDeductionItem[] = [];
  const ledger = claim.ledger;
  if (!ledger) return predicted;

  const billItemsById = new Map((claim.bill?.lineItems || []).map((li) => [li.itemId, li]));

  for (const stage of ledger.itemStages || []) {
    const lineDesc = billItemsById.get(stage.itemId)?.originalDescription || stage.category;

    if (stage.excludedNonPayablePaise > 0) {
      const adj = stage.adjustments?.find((a) => a.scope === 'ITEM_LEVEL_EXCLUSION');
      const code =
        stage.category === 'ROOM_RENT'
          ? 'ROOM_RENT_EXCESS'
          : adj?.reasonCode?.includes('EXCLUSION') && stage.category !== 'CONSUMABLES_NON_PAYABLES'
            ? normalizeDeductionReason(adj.description || lineDesc, 'POLICY_EXCLUSION')
            : stage.category === 'CONSUMABLES_NON_PAYABLES'
              ? 'IRDAI_NON_PAYABLE'
              : normalizeDeductionReason(adj?.description || lineDesc);

      predicted.push({
        itemDescription: lineDesc,
        reasonCode: code,
        deductedAmountPaise: stage.excludedNonPayablePaise
      });
    }

    if (stage.proportionateDisallowancePaise > 0) {
      predicted.push({
        itemDescription: `${lineDesc} (Proportionate Room-Rent Scale-Down)`,
        reasonCode: 'PROPORTIONATE_DEDUCTION',
        deductedAmountPaise: stage.proportionateDisallowancePaise
      });
    }

    if (stage.sublimitDisallowancePaise > 0) {
      predicted.push({
        itemDescription: `${lineDesc} (Procedure Sub-Limit Cap)`,
        reasonCode: 'SUBLIMIT_CAP',
        deductedAmountPaise: stage.sublimitDisallowancePaise
      });
    }
  }

  if (ledger.appliedDeductiblePaise > 0) {
    predicted.push({
      itemDescription: 'Policy Aggregate Deductible',
      reasonCode: 'DEDUCTIBLE_APPLIED',
      deductedAmountPaise: ledger.appliedDeductiblePaise
    });
  }

  if (ledger.appliedCopayPaise > 0) {
    predicted.push({
      itemDescription: 'Policy Co-Payment Share',
      reasonCode: 'COPAY_DEDUCTION',
      deductedAmountPaise: ledger.appliedCopayPaise
    });
  }

  return predicted;
}

/**
 * Matches predicted engine deductions against actual TPA deduction lines by reason code and description similarity.
 */
export function matchPredictedVsActualDeductions(
  predictedItems: PredictedDeductionItem[],
  actualLines: ActualDeductionLine[]
): DeductionReconciliationSummary {
  const normalizedActuals = actualLines.map((a) => ({
    ...a,
    reasonCode: normalizeDeductionReason(`${a.rawReasonText} ${a.itemDescription}`, a.reasonCode)
  }));

  const usedActualIndices = new Set<number>();
  const lineMatches: DeductionLineMatch[] = [];
  const breakdownByReasonCode: DeductionReconciliationSummary['breakdownByReasonCode'] = {};

  const addBreakdown = (code: DeductionReasonCode, predPaise: number, actPaise: number) => {
    if (!breakdownByReasonCode[code]) {
      breakdownByReasonCode[code] = { predictedPaise: 0, actualPaise: 0, count: 0 };
    }
    breakdownByReasonCode[code].predictedPaise += predPaise;
    breakdownByReasonCode[code].actualPaise += actPaise;
    breakdownByReasonCode[code].count += 1;
  };

  let matchSeq = 1;

  for (const pred of predictedItems) {
    let bestIdx = -1;
    let bestScore = -1;

    for (let i = 0; i < normalizedActuals.length; i++) {
      if (usedActualIndices.has(i)) continue;
      const act = normalizedActuals[i];
      const sameCode = act.reasonCode === pred.reasonCode;
      const sim = tokenJaccard(pred.itemDescription, `${act.itemDescription} ${act.rawReasonText}`);
      const score = (sameCode ? 1.0 : 0) + sim;
      if ((sameCode || sim >= 0.4) && score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }

    if (bestIdx !== -1) {
      usedActualIndices.add(bestIdx);
      const act = normalizedActuals[bestIdx];
      const sim = Number(Math.min(1, bestScore).toFixed(2));
      const isAvoidable = Boolean(act.isDisputable || AVOIDABLE_CODES.has(act.reasonCode));
      lineMatches.push({
        matchId: `dm_${matchSeq++}`,
        reasonCode: act.reasonCode,
        predictedDescription: pred.itemDescription,
        actualDescription: act.itemDescription,
        predictedDeductionPaise: pred.deductedAmountPaise,
        actualDeductionPaise: act.deductedAmountPaise,
        variancePaise: act.deductedAmountPaise - pred.deductedAmountPaise,
        matchStatus: 'MATCHED',
        similarityScore: sim,
        isPotentiallyAvoidable: isAvoidable
      });
      addBreakdown(act.reasonCode, pred.deductedAmountPaise, act.deductedAmountPaise);
    } else {
      lineMatches.push({
        matchId: `dm_${matchSeq++}`,
        reasonCode: pred.reasonCode,
        predictedDescription: pred.itemDescription,
        actualDescription: null,
        predictedDeductionPaise: pred.deductedAmountPaise,
        actualDeductionPaise: 0,
        variancePaise: -pred.deductedAmountPaise,
        matchStatus: 'OVER_PREDICTED_BY_ENGINE',
        similarityScore: 0,
        isPotentiallyAvoidable: false
      });
      addBreakdown(pred.reasonCode, pred.deductedAmountPaise, 0);
    }
  }

  for (let i = 0; i < normalizedActuals.length; i++) {
    if (usedActualIndices.has(i)) continue;
    const act = normalizedActuals[i];
    const isAvoidable = Boolean(act.isDisputable || AVOIDABLE_CODES.has(act.reasonCode));
    lineMatches.push({
      matchId: `dm_${matchSeq++}`,
      reasonCode: act.reasonCode,
      predictedDescription: null,
      actualDescription: act.itemDescription,
      predictedDeductionPaise: 0,
      actualDeductionPaise: act.deductedAmountPaise,
      variancePaise: act.deductedAmountPaise,
      matchStatus: 'MISSED_BY_ENGINE',
      similarityScore: 0,
      isPotentiallyAvoidable: isAvoidable
    });
    addBreakdown(act.reasonCode, 0, act.deductedAmountPaise);
  }

  const totalPredictedDeductionsPaise = predictedItems.reduce((s, p) => s + p.deductedAmountPaise, 0);
  const totalActualDeductionsPaise = normalizedActuals.reduce((s, a) => s + a.deductedAmountPaise, 0);
  const matchedCount = lineMatches.filter((m) => m.matchStatus === 'MATCHED').length;
  const missedByEngineCount = lineMatches.filter((m) => m.matchStatus === 'MISSED_BY_ENGINE').length;
  const overPredictedByEngineCount = lineMatches.filter((m) => m.matchStatus === 'OVER_PREDICTED_BY_ENGINE').length;
  const potentiallyAvoidablePaise = lineMatches
    .filter((m) => m.isPotentiallyAvoidable && m.actualDeductionPaise > 0)
    .reduce((s, m) => s + m.actualDeductionPaise, 0);

  return {
    reconciledAt: new Date().toISOString(),
    totalPredictedDeductionsPaise,
    totalActualDeductionsPaise,
    matchedCount,
    missedByEngineCount,
    overPredictedByEngineCount,
    potentiallyAvoidablePaise,
    breakdownByReasonCode,
    lineMatches
  };
}
