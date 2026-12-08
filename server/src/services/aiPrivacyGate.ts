import { config } from '../config/env.js';
import { maskPiiInText } from './piiMaskingService.js';

export interface AiGateContext {
  organizationId?: string | null;
  isPilot?: boolean;
  operation: string;
}

export class AiPrivacyGateError extends Error {
  public readonly statusCode = 503;
  public readonly code = 'AI_PRIVACY_GATE_BLOCKED';

  constructor(message: string) {
    super(message);
    this.name = 'AiPrivacyGateError';
  }
}

/**
 * Checks live environment dynamically so production settings and tests behave accurately.
 * Fails closed: returns true ONLY when paid/no-training Gemini billing or Vertex AI
 * credentials are explicitly confirmed.
 */
export function isAiNoTrainingConfirmed(): boolean {
  if (
    process.env.AI_NO_TRAINING_CONFIRMED === 'true' ||
    process.env.GEMINI_PAID_TIER_CONFIRMED === 'true'
  ) {
    return true;
  }
  const vertexProject = (process.env.VERTEX_AI_PROJECT_ID || config.vertexAiProjectId || '').trim();
  const hasAdc = Boolean((process.env.GOOGLE_APPLICATION_CREDENTIALS || '').trim());
  if (vertexProject && hasAdc) {
    return true;
  }
  return false;
}

export function getAiTierStatus() {
  const confirmed = isAiNoTrainingConfirmed();
  const vertexProject = (process.env.VERTEX_AI_PROJECT_ID || config.vertexAiProjectId || '').trim();
  const vertexLocation = (process.env.VERTEX_AI_LOCATION || config.vertexAiLocation || 'asia-south1').trim();
  return {
    aiNoTrainingConfirmed: confirmed,
    requireAiNoTraining: process.env.REQUIRE_AI_NO_TRAINING === 'true' || config.requireAiNoTraining,
    providerMode: vertexProject && process.env.GOOGLE_APPLICATION_CREDENTIALS ? 'vertex_ai' : 'gemini_api',
    vertexAiTargetRegion: vertexLocation,
    vertexAiConfigured: Boolean(vertexProject && process.env.GOOGLE_APPLICATION_CREDENTIALS)
  };
}

/**
 * Fail-closed AI tier gate.
 * When `isPilot` is true (or `REQUIRE_AI_NO_TRAINING=true`), refuses outbound AI calls
 * unless Paid-Tier / Enterprise no-training terms or Vertex AI ADC are explicitly confirmed.
 */
export function assertAiAllowed(context: AiGateContext): void {
  const requireGate =
    Boolean(context.isPilot) ||
    process.env.REQUIRE_AI_NO_TRAINING === 'true' ||
    config.requireAiNoTraining;

  if (!requireGate) {
    return;
  }

  if (!isAiNoTrainingConfirmed()) {
    throw new AiPrivacyGateError(
      `AI privacy gate blocked "${context.operation}" for pilot/protected data: ` +
        'set AI_NO_TRAINING_CONFIRMED=true (paid Gemini API / Vertex AI billing confirmed) to permit external AI processing.'
    );
  }
}

/**
 * Enforces both the fail-closed AI tier gate and deterministic text PII masking
 * before any prompt text leaves the server to Gemini.
 */
export function preparePromptForAi(text: string, context: AiGateContext): string {
  assertAiAllowed(context);
  return maskPiiInText(text, { organizationId: context.organizationId });
}

/**
 * Org-scoped in-memory LLM response cache so cached AI outputs can be inspected
 * and purged cleanly per organization.
 */
class OrgLlmOutputCache {
  private cacheByOrg = new Map<string, Map<string, { value: unknown; cachedAt: string }>>();

  public set(organizationId: string, key: string, value: unknown): void {
    const orgKey = organizationId || 'org_default_public';
    if (!this.cacheByOrg.has(orgKey)) {
      this.cacheByOrg.set(orgKey, new Map());
    }
    this.cacheByOrg.get(orgKey)!.set(key, {
      value,
      cachedAt: new Date().toISOString()
    });
  }

  public get<T = unknown>(organizationId: string, key: string): T | null {
    const orgKey = organizationId || 'org_default_public';
    const entry = this.cacheByOrg.get(orgKey)?.get(key);
    return entry ? (entry.value as T) : null;
  }

  public countForOrg(organizationId: string): number {
    return this.cacheByOrg.get(organizationId)?.size || 0;
  }

  public purgeOrg(organizationId: string): number {
    const count = this.countForOrg(organizationId);
    this.cacheByOrg.delete(organizationId);
    return count;
  }
}

export const orgLlmOutputCache = new OrgLlmOutputCache();
