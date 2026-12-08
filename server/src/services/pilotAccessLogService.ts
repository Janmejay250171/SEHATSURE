import crypto from 'crypto';
import mongoose from 'mongoose';
import { PilotAccessLog, PilotAccessLogRecord } from '../models/PilotAccessLog.js';
import { sanitizeLogMessage } from './piiMaskingService.js';

export class PilotAccessLogService {
  private memoryLogs = new Map<string, PilotAccessLogRecord[]>();

  public async record(entry: Omit<PilotAccessLogRecord, '_id' | 'logId' | 'timestamp'>): Promise<PilotAccessLogRecord> {
    const logId = `log_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const orgId = entry.organizationId || 'org_default_public';
    const record: PilotAccessLogRecord = {
      _id: logId,
      logId,
      organizationId: orgId,
      actorUserId: entry.actorUserId || null,
      action: entry.action,
      method: entry.method,
      path: sanitizeLogMessage(entry.path, orgId),
      resourceId: entry.resourceId ? sanitizeLogMessage(entry.resourceId, orgId) : null,
      statusCode: entry.statusCode,
      outcome: entry.outcome,
      details: entry.details ? sanitizeLogMessage(entry.details, orgId) : null,
      timestamp: new Date().toISOString()
    };

    const existing = this.memoryLogs.get(orgId) || [];
    existing.push(record);
    this.memoryLogs.set(orgId, existing);

    if (mongoose.connection.readyState === 1) {
      try {
        await PilotAccessLog.create(record);
      } catch (err: any) {
        console.warn('[PilotAccessLog] Mongo write notice:', sanitizeLogMessage(err?.message || String(err), orgId));
      }
    }

    return record;
  }

  public async listForOrg(organizationId: string, limit = 100): Promise<PilotAccessLogRecord[]> {
    const byId = new Map<string, PilotAccessLogRecord>();
    for (const r of this.memoryLogs.get(organizationId) || []) {
      byId.set(r.logId, r);
    }
    if (mongoose.connection.readyState === 1) {
      const docs = await PilotAccessLog.find({ organizationId })
        .sort({ timestamp: -1 })
        .limit(limit)
        .lean();
      for (const doc of docs) {
        if (!byId.has(doc.logId)) {
          byId.set(doc.logId, doc);
        }
      }
    }
    return Array.from(byId.values())
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
      .slice(0, limit);
  }

  public async countForOrg(organizationId: string): Promise<number> {
    const memCount = (this.memoryLogs.get(organizationId) || []).length;
    if (mongoose.connection.readyState === 1) {
      const dbCount = await PilotAccessLog.countDocuments({ organizationId });
      return Math.max(memCount, dbCount);
    }
    return memCount;
  }

  public async purgeForOrg(organizationId: string): Promise<number> {
    const memCount = (this.memoryLogs.get(organizationId) || []).length;
    this.memoryLogs.delete(organizationId);
    let dbDeleted = 0;
    if (mongoose.connection.readyState === 1) {
      const res = await PilotAccessLog.deleteMany({ organizationId });
      dbDeleted = res.deletedCount || 0;
    }
    return Math.max(memCount, dbDeleted);
  }
}

export const pilotAccessLogService = new PilotAccessLogService();
