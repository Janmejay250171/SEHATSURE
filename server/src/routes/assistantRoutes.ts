import { Router } from 'express';
import { askAssistant } from '../controllers/assistantController.js';
import { createRateLimiter } from '../middleware/rateLimit.js';

const router = Router();
const assistantLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 80,
  message: 'Too many assistant requests. Please wait a few minutes.'
});

// POST /api/assistant/chat — Universal Ask SehatSure Voice and Text Assistant
router.post('/chat', assistantLimiter, askAssistant);

export default router;
