import crypto from 'crypto';

export interface PiiMaskingOptions {
  organizationId?: string | null;
}

/**
 * Keys whose values must NEVER be redacted because they are required to link
 * claim bundles, policies, batches, and organization tenants.
 */
const PRESERVED_LINKING_KEYS = new Set([
  'claimReferenceNumber',
  'claimNumber',
  'claimId',
  'policyNumber',
  'policyId',
  'policyFamilyId',
  'uin',
  'bundleId',
  'batchId',
  'documentId',
  'billId',
  'organizationId',
  'hospitalName',
  'tpaName',
  'insurerName',
  'insurer',
  'procedureName'
]);

/**
 * Keys that represent a natural person's name and must be pseudonymized deterministically.
 */
const PATIENT_NAME_KEYS = new Set([
  'patientName',
  'insuredName',
  'subscriberName',
  'memberName',
  'beneficiaryName',
  'claimantName',
  'name'
]);

const EXPLICIT_PII_KEYS = new Set([
  'phone',
  'mobile',
  'phoneNumber',
  'mobileNumber',
  'contactNumber',
  'email',
  'emailAddress',
  'aadhaar',
  'aadhaarNumber',
  'abha',
  'abhaId',
  'abhaNumber',
  'pan',
  'panNumber',
  'address',
  'patientAddress',
  'residentialAddress',
  'streetAddress'
]);

export function pseudonymizePatientName(name: string, organizationId?: string | null): string {
  const key = (process.env.PII_PSEUDONYM_KEY || '').trim();
  if (!key) {
    throw new Error(
      'PII_PSEUDONYM_KEY environment variable is required for patient pseudonymization (fail-closed).'
    );
  }
  const normalized = name.trim().toLowerCase().replace(/\s+/g, ' ');
  const scope = organizationId || 'default-org';
  const digest = crypto
    .createHmac('sha256', key)
    .update(`${scope}:${normalized}`)
    .digest('hex')
    .slice(0, 10)
    .toUpperCase();
  return `PATIENT_${digest}`;
}

/**
 * Masks direct PII (phone, email, Aadhaar, ABHA, PAN, addresses) and replaces
 * patient names with deterministic pseudonymous IDs (`PATIENT_XXXXXXXX`), while
 * explicitly preserving claim numbers, policy numbers, UINs, and clinical/financial terms.
 */
export function maskPiiInText(input: string, options: PiiMaskingOptions = {}): string {
  if (!input || typeof input !== 'string') return input;
  const orgId = options.organizationId || null;

  let text = input;

  // 1. Preserve explicit Claim / Policy / UIN tokens across masking via temporary placeholders
  const preservedTokens: string[] = [];
  const protect = (match: string): string => {
    const idx = preservedTokens.length;
    preservedTokens.push(match);
    return `__SEHAT_PRESERVED_${idx}__`;
  };

  text = text.replace(
    /\b(?:Claim|Policy|Pre[\s-]?Auth|TPA\s*Claim|IPD|UHID|UIN)(?:\s*(?:No\.?|Number|ID|Ref\.?|Reference))?\s*[:#\-]?\s*[A-Z0-9][A-Z0-9\/_-]{4,28}\b/gi,
    protect
  );

  // 2. Email addresses
  text = text.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]');

  // 3. PAN (5 letters, 4 digits, 1 letter)
  text = text.replace(/\b[A-Z]{5}[0-9]{4}[A-Z]\b/g, '[REDACTED_PAN]');

  // 4. ABHA ID (14-digit hyphenated XX-XXXX-XXXX-XXXX or labeled ABHA ID)
  text = text.replace(/\b\d{2}-\d{4}-\d{4}-\d{4}\b/g, '[REDACTED_ABHA]');
  text = text.replace(
    /\bABHA(?:\s*(?:ID|No\.?|Number|Address))?\s*[:\-]?\s*[A-Za-z0-9@._-]{6,32}\b/gi,
    '[REDACTED_ABHA]'
  );

  // 5. Aadhaar (12-digit spaced/hyphenated/contiguous when not already protected as claim/policy, or explicitly labeled)
  text = text.replace(
    /\b(?:Aadhaar|UIDAI|UID)(?:[ \t]*(?:No\.?|Number|ID))?[ \t]*[:\-]?[ \t]*\d{4}[ \t-]?\d{4}[ \t-]?\d{4}\b/gi,
    '[REDACTED_AADHAAR]'
  );
  text = text.replace(/\b\d{4}[ \t-]\d{4}[ \t-]\d{4}\b/g, '[REDACTED_AADHAAR]');
  text = text.replace(/\b[2-9]\d{11}\b/g, '[REDACTED_AADHAAR]');

  // 6. Indian mobile numbers & labeled contact phone numbers
  text = text.replace(/(?:\+?91[ \t.-]?)?\b[6-9]\d{9}\b/g, '[REDACTED_PHONE]');
  text = text.replace(
    /\b(?:Phone|Mobile|Mob\.?|Tel\.?|Contact)(?:[ \t]*(?:No\.?|Number))?[ \t]*[:\-]?[ \t]*[+\d][\d (). -]{6,18}\d\b/gi,
    '[REDACTED_PHONE]'
  );

  // 7. Labeled addresses and Indian PIN-code street lines
  text = text.replace(
    /\b(?:Residential[ \t]+Address|Patient[ \t]+Address|Permanent[ \t]+Address|Address)[ \t]*[:\-][ \t]*[^\r\n]{4,180}/gi,
    'Address: [REDACTED_ADDRESS]'
  );
  text = text.replace(
    /\b\d{1,4}[\/,\-][A-Za-z0-9 ,.'-]{5,80}(?:Road|Rd|Street|St|Nagar|Colony|Sector|Flat|Apt|Apartment|Cross|Main|Lane|Phase|Layout|Village|Taluk)[A-Za-z0-9 ,.'-]{0,60}(?:[-–, \t]+\d{6})?\b/gi,
    '[REDACTED_ADDRESS]'
  );

  // 8. Patient / Insured Person names -> deterministic pseudonymous ID (same-line whitespace only)
  text = text.replace(
    /\b(Patient(?:[ \t]*Name)?|Name[ \t]+of[ \t]+Patient|Pt\.?[ \t]*Name|Insured[ \t]*(?:Person|Name)|Beneficiary(?:[ \t]*Name)?|Claimant(?:[ \t]*Name)?)[ \t]*[:\-][ \t]*((?:(?:Mr|Mrs|Ms|Smt|Shri|Dr|Master|Baby)\.?[ \t]+)?[A-Za-z]{2,}(?:[ \t]+[A-Za-z]\.?[A-Za-z]*){0,3})/gi,
    (_m, label, rawName) => `${label}: ${pseudonymizePatientName(rawName, orgId)}`
  );

  text = text.replace(
    /\b(?:Mr|Mrs|Ms|Smt|Shri)\.[ \t]+([A-Z][a-z]{1,25}(?:[ \t]+[A-Z]\.?[a-z]{0,25}){1,2})\b/g,
    (_m, rawName) => pseudonymizePatientName(rawName, orgId)
  );

  // Restore preserved claim/policy tokens
  for (let i = 0; i < preservedTokens.length; i++) {
    text = text.replace(`__SEHAT_PRESERVED_${i}__`, preservedTokens[i]);
  }

  return text;
}

/**
 * Recursively masks PII in structured objects/arrays before DB persistence, caching, or logging,
 * while keeping claim/policy linking fields intact.
 */
export function maskPiiInObject<T>(value: T, options: PiiMaskingOptions = {}, keyName?: string): T {
  if (value === null || value === undefined) return value;

  if (keyName && PRESERVED_LINKING_KEYS.has(keyName)) {
    return value;
  }

  if (typeof value === 'string') {
    if (keyName && PATIENT_NAME_KEYS.has(keyName) && value.trim()) {
      return (/^PATIENT_[A-F0-9]{8}$/.test(value.trim()) ? value : pseudonymizePatientName(value, options.organizationId)) as unknown as T;
    }
    if (keyName && EXPLICIT_PII_KEYS.has(keyName)) {
      if (keyName.includes('email')) return '[REDACTED_EMAIL]' as unknown as T;
      if (keyName.includes('phone') || keyName.includes('mobile') || keyName.includes('contact')) {
        return '[REDACTED_PHONE]' as unknown as T;
      }
      if (keyName.includes('aadhaar')) return '[REDACTED_AADHAAR]' as unknown as T;
      if (keyName.includes('abha')) return '[REDACTED_ABHA]' as unknown as T;
      if (keyName.includes('pan')) return '[REDACTED_PAN]' as unknown as T;
      if (keyName.toLowerCase().includes('address')) return '[REDACTED_ADDRESS]' as unknown as T;
    }
    return maskPiiInText(value, options) as unknown as T;
  }

  if (Array.isArray(value)) {
    return value.map((item) => maskPiiInObject(item, options)) as unknown as T;
  }

  if (value instanceof Date || Buffer.isBuffer(value)) {
    return value;
  }

  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = maskPiiInObject(v, options, k);
    }
    return out as T;
  }

  return value;
}

/**
 * Masks PII inside console/application log messages before writing to stdout/stderr.
 */
export function sanitizeLogMessage(message: string, organizationId?: string | null): string {
  return maskPiiInText(message, { organizationId });
}
