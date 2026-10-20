import mongoose from 'mongoose';
import { config } from './env.js';

let mongodInstance: any = null;
let reconnectTimer: NodeJS.Timeout | null = null;
let isConnecting = false;

export function isDBConnected(): boolean {
  return mongoose.connection.readyState === 1;
}

export async function connectDB(): Promise<typeof mongoose | null> {
  if (mongoose.connection.readyState === 1) {
    return mongoose;
  }
  if (isConnecting) {
    return null;
  }
  isConnecting = true;

  const isAtlas = config.mongodbUri.includes('mongodb+srv://') || config.mongodbUri.includes('@');
  const safeUri = config.mongodbUri.replace(/:[^:@]+@/, ':***@');

  if (isAtlas) {
    console.log(`[Database] Connecting to MongoDB Atlas cluster (${safeUri})...`);
  } else {
    console.log(`[Database] Connecting to MongoDB at ${safeUri}...`);
  }

  try {
    // 5s timeout for fast startup check
    const conn = await mongoose.connect(config.mongodbUri, {
      serverSelectionTimeoutMS: isAtlas ? 5000 : 2500
    });
    console.log(`[Database] MongoDB connected successfully: ${conn.connection.host}/${conn.connection.name}`);
    if (reconnectTimer) {
      clearInterval(reconnectTimer);
      reconnectTimer = null;
    }
    isConnecting = false;
    return conn;
  } catch (error: any) {
    console.warn(`[Database] Configured MongoDB (${safeUri}) not reachable: ${error.message}`);

    // If local development, attempt in-memory fallback
    if (!process.env.RENDER && process.env.NODE_ENV !== 'production') {
      console.warn('[Database] Attempting fallback in-memory MongoDB for local execution...');
      try {
        const memPkg = 'mongodb-memory-server';
        const { MongoMemoryServer } = await (import(memPkg) as Promise<any>);
        mongodInstance = await MongoMemoryServer.create();
        const uri = mongodInstance.getUri();
        const conn = await mongoose.connect(uri);
        console.log(`[Database] Fallback embedded MongoDB connected successfully at ${uri}`);
        isConnecting = false;
        return conn;
      } catch (memError: any) {
        console.warn('[Database] Embedded MongoDB unavailable:', memError?.message || memError);
      }
    }

    // Resilience mode for production / Render
    console.warn('========================================================================');
    console.warn('[Database] MONGODB CLOUD CONNECTION NOTICE:');
    console.warn(`[Database] Error: ${error.message}`);
    console.warn('[Database] SehatSure is operating in High-Availability In-Memory Resilience Mode.');
    console.warn('[Database] Static UI, 52,960 hospital search, and cost benchmarks are FULLY ACTIVE.');
    console.warn('[Database]');
    console.warn('[Database] TO RESTORE PERSISTENT CLOUD STORAGE:');
    console.warn('[Database] 1. Open MongoDB Atlas (https://cloud.mongodb.com) -> Database Access');
    console.warn('[Database]    - Check that username and password are valid (e.g. janmejaysingh1201_db_user)');
    console.warn('[Database]    - If password has special characters like @, percent-encode it as %40');
    console.warn('[Database] 2. Open Network Access -> Ensure 0.0.0.0/0 (Allow access from anywhere) is Active');
    console.warn('[Database] 3. In Render Dashboard -> Service sehatsure -> Environment:');
    console.warn('[Database]    - Update MONGODB_URI with the verified connection string');
    console.warn('========================================================================');

    isConnecting = false;

    // Schedule background reconnection attempts so service auto-heals when Atlas is ready
    if (!reconnectTimer) {
      reconnectTimer = setInterval(async () => {
        if (mongoose.connection.readyState !== 1) {
          console.log('[Database] Retrying MongoDB Atlas connection in background...');
          try {
            await mongoose.connect(config.mongodbUri, {
              serverSelectionTimeoutMS: 5000
            });
            console.log('[Database] MongoDB Atlas reconnected successfully!');
            if (reconnectTimer) {
              clearInterval(reconnectTimer);
              reconnectTimer = null;
            }
          } catch (retryErr: any) {
            console.warn(`[Database] Background reconnection attempt failed: ${retryErr.message}`);
          }
        } else {
          if (reconnectTimer) {
            clearInterval(reconnectTimer);
            reconnectTimer = null;
          }
        }
      }, 30000);
      reconnectTimer.unref(); // Do not hold the event loop open
    }

    return null;
  }
}

export async function disconnectDB(): Promise<void> {
  if (reconnectTimer) {
    clearInterval(reconnectTimer);
    reconnectTimer = null;
  }
  await mongoose.disconnect();
  if (mongodInstance) {
    await mongodInstance.stop();
  }
}
