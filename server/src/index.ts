import express from 'express';
import mongoose from 'mongoose';
import cors from 'cors';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { config } from './config/env.js';
import { connectDB } from './config/db.js';
import policyRoutes from './routes/policyRoutes.js';
import hospitalRoutes from './routes/hospitalRoutes.js';
import journeyRoutes from './routes/journeyRoutes.js';
import authRoutes from './routes/authRoutes.js';
import claimRoutes from './routes/claimRoutes.js';
import assistantRoutes from './routes/assistantRoutes.js';
import documentRoutes from './routes/documentRoutes.js';
import pilotRoutes from './routes/pilotRoutes.js';
import { enforceOrgIsolation } from './middleware/orgContext.js';
import { hospitalService } from './services/hospitalService.js';
import { Policy } from './models/Policy.js';
import { DEMO_POLICIES } from './utils/demoData.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();

// Flexible CORS: allow local dev, Render deployed domains (*.onrender.com), and configured clientUrl
const allowedOrigins = [
  config.clientUrl,
  'http://localhost:5173',
  'http://localhost:3000',
  'http://localhost:5000'
];

app.use(cors({
  origin: (origin, callback) => {
    if (!origin) return callback(null, true); // Allow same-origin, curl, server-to-server
    if (allowedOrigins.includes(origin) || origin.endsWith('.onrender.com')) {
      return callback(null, true);
    }
    if (process.env.NODE_ENV !== 'production') {
      return callback(null, true);
    }
    return callback(new Error(`Origin '${origin}' not allowed by CORS policy.`));
  },
  credentials: true
}));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// P0.8: Do NOT publicly serve uploaded policy documents via static routes.
// Internal references remain secure; mock demo PDFs remain accessible for demonstrations.
app.use('/mock-policies', express.static(path.resolve(__dirname, '../../mock-policies')));

// Health endpoint - Always responds 200 OK so Render health-check passes
app.get('/api/health', (_req, res) => {
  const dbState = mongoose.connection.readyState;
  const dbStateMap: Record<number, string> = {
    0: 'disconnected',
    1: 'connected',
    2: 'connecting',
    3: 'disconnecting'
  };

  res.status(200).json({
    status: 'healthy',
    service: 'SehatSure Backend',
    uptimeSeconds: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
    database: {
      status: dbStateMap[dbState] || 'disconnected',
      connected: dbState === 1
    },
    memory: {
      heapUsedMb: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
      rssMb: Math.round(process.memoryUsage().rss / 1024 / 1024)
    }
  });
});

// Feature 1: Policy Routes
app.use('/api/policy', policyRoutes);

// Feature 2 & 3: Hospital Discovery, Ranking & Bill Breakdown Routes
app.use('/api/hospitals', hospitalRoutes);

// Feature 4: Care Journey Event Tracking, Rules Engine & State Persistence
app.use('/api/journey', journeyRoutes);

// Authentication & Profile Routes
app.use('/api/auth', authRoutes);

// Central Org-Level Isolation & Access Audit Middleware (NOT route-by-route)
app.use('/api/claims/bundles', enforceOrgIsolation({ isPilotRoute: true }));

// Feature FIN-01: Claim Adjudication, Bill Ingestion & Reassessment Routes
app.use('/api/claims', claimRoutes);

// Pilot Privacy Gate, Access Logs & Guaranteed Org Purge Routes
app.use('/api/pilot', enforceOrgIsolation({ isPilotRoute: true }), pilotRoutes);

// Global Voice & Text Assistant: Ask SehatSure
app.use('/api/assistant', assistantRoutes);

// Priority 5: Durable Original Document Storage & Historical Analysis Retrieval (Org-Isolated)
app.use('/api/documents', enforceOrgIsolation({ isPilotRoute: false }), documentRoutes);

// 404 handler for unknown API routes
app.use('/api/*', (_req, res) => {
  res.status(404).json({
    error: {
      code: 'NOT_FOUND',
      message: 'The requested API route does not exist.'
    }
  });
});

// Production: Serve Vite build assets and SPA fallback
const possibleFrontendDist = [
  path.resolve(__dirname, '../../frontend/dist'),
  path.resolve(__dirname, '../../../frontend/dist'),
  path.resolve(process.cwd(), 'frontend/dist')
];

let frontendDistPath: string | null = null;
for (const p of possibleFrontendDist) {
  if (fs.existsSync(p)) {
    frontendDistPath = p;
    break;
  }
}

if (frontendDistPath) {
  console.log(`[Server] Serving static frontend from: ${frontendDistPath}`);
  app.use(express.static(frontendDistPath));

  // SPA fallback for all non-API GET routes
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/mock-policies') || req.path.startsWith('/uploads')) {
      return next();
    }
    // Return 404 for missing static files with extensions instead of returning index.html
    if (path.extname(req.path)) {
      return res.status(404).end();
    }
    const indexPath = path.join(frontendDistPath!, 'index.html');
    if (fs.existsSync(indexPath)) {
      return res.sendFile(indexPath);
    }
    next();
  });
}

async function seedDemoPoliciesIfEmpty(): Promise<void> {
  if (mongoose.connection.readyState !== 1) return;
  try {
    const policyCount = await Policy.countDocuments();
    if (policyCount === 0) {
      console.log('[Server] Database is empty. Seeding demo policies...');
      for (const demo of DEMO_POLICIES) {
        await Policy.create({
          _id: demo.id,
          confirmedByUser: false,
          ...demo.data
        });
      }
      console.log('[Server] Demo policies seeded successfully.');
    }
  } catch (err: any) {
    console.warn('[Server] Notice while seeding demo policies:', err?.message || err);
  }
}

async function startServer() {
  // 1. Immediately bind HTTP server so Render health-check (/api/health) passes instantly
  const server = app.listen(config.port, '0.0.0.0', () => {
    console.log(`[Server] SehatSure API listening on port ${config.port} (0.0.0.0)`);
    console.log(`[Server] Health check: http://0.0.0.0:${config.port}/api/health`);
    console.log(`[Server] Client origin: ${config.clientUrl}`);
  });

  server.on('error', (err: any) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`[Server] Fatal: Port ${config.port} is already in use.`);
      process.exit(1);
    } else {
      console.error('[Server] Server socket error:', err);
    }
  });

  // 2. Load dataset benchmarks (52,960 hospitals & cost benchmarks)
  try {
    await hospitalService.initData();
  } catch (dataErr: any) {
    console.error('[Server] Non-fatal error loading hospital datasets:', dataErr?.message || dataErr);
  }

  // 3. Connect to database with resilient non-blocking fallback
  try {
    await connectDB();
    await seedDemoPoliciesIfEmpty();
  } catch (dbErr: any) {
    console.warn('[Server] Initial MongoDB connection deferred. Running in memory-resilience mode.');
  }

  // Auto-seed demo policies whenever database connects (e.g. after background retry)
  mongoose.connection.on('connected', async () => {
    try {
      await seedDemoPoliciesIfEmpty();
    } catch (e: any) {
      console.warn('[Server] Background auto-seed notice:', e?.message || e);
    }
  });

  // Graceful shutdown on SIGTERM / SIGINT (used by Render when replacing instances)
  const shutdown = () => {
    console.log('[Server] Received termination signal. Closing HTTP server gracefully...');
    server.close(() => {
      console.log('[Server] HTTP server closed.');
      process.exit(0);
    });
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

if (process.env.NODE_ENV !== 'test') {
  startServer();
}

export default app;
