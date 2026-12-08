import { Router } from 'express';
import multer from 'multer';
import {
  uploadPolicy,
  getDemoPolicies,
  createPolicyFromDemo,
  getPolicyById,
  updatePolicy,
  getPolicyDocument,
  deletePolicy
} from '../controllers/policyController.js';
import { askPolicyQuestion } from '../controllers/policyChatController.js';
import { createRateLimiter } from '../middleware/rateLimit.js';

const router = Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 15 * 1024 * 1024 // 15MB
  }
});

const policyUploadLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 25,
  message: 'Too many policy upload requests. Please try again in 15 minutes.'
});

const policyChatLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 80,
  message: 'Too many policy assistant queries. Please wait a few minutes.'
});

// Upload Policy PDF
router.post('/upload', policyUploadLimiter, upload.single('file'), uploadPolicy);

// Get Demo Policies list
router.get('/demo', getDemoPolicies);

// Create Policy from Demo key
router.post('/demo/:key', createPolicyFromDemo);

// Get Policy by ID
router.get('/:id', getPolicyById);

// Ask SehatSure Policy Chatbot (FIN-01 Conversational Assistant)
router.post('/:id/chat', policyChatLimiter, askPolicyQuestion);

// Controlled Policy Document retrieval (P0.8)
router.get('/:id/document', getPolicyDocument);

// Update Policy & Confirm (Sets confirmedByUser: true if Tier 1 complete)
router.put('/:id', updatePolicy);

// Delete Policy (and unlink from users)
router.delete('/:id', deletePolicy);

export default router;

