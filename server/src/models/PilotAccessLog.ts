import mongoose, { Schema } from 'mongoose';

export interface PilotAccessLogRecord {
  _id?: string;
  logId: string;
  organizationId: string;
  actorUserId: string | null;
  action: string;
  method: string;
  path: string;
  resourceId: string | null;
  statusCode: number;
  outcome: 'SUCCESS' | 'NOT_FOUND' | 'DENIED' | 'ERROR';
  details?: string | null;
  timestamp: string;
}

const PilotAccessLogSchema = new Schema<PilotAccessLogRecord>(
  {
    _id: { type: String, required: true },
    logId: { type: String, required: true, unique: true, index: true },
    organizationId: { type: String, required: true, index: true },
    actorUserId: { type: String, default: null },
    action: { type: String, required: true, index: true },
    method: { type: String, required: true },
    path: { type: String, required: true },
    resourceId: { type: String, default: null },
    statusCode: { type: Number, required: true },
    outcome: {
      type: String,
      enum: ['SUCCESS', 'NOT_FOUND', 'DENIED', 'ERROR'],
      required: true
    },
    details: { type: String, default: null },
    timestamp: { type: String, required: true, index: true }
  },
  {
    timestamps: false,
    _id: false
  }
);

export const PilotAccessLog = mongoose.model<PilotAccessLogRecord>('PilotAccessLog', PilotAccessLogSchema);
