import { Router } from 'express';
import {
  signup,
  login,
  getProfile,
  toggleSaveHospital,
  linkPolicyToUser
} from '../controllers/authController.js';
import { createRateLimiter } from '../middleware/rateLimit.js';

const router = Router();
const authLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 40,
  message: 'Too many authentication attempts. Please wait 15 minutes.'
});

router.post('/signup', authLimiter, signup);
router.post('/login', authLimiter, login);
router.get('/profile', getProfile);
router.get('/me', getProfile);
router.post('/saved-hospitals', toggleSaveHospital);
router.post('/link-policy', linkPolicyToUser);

export default router;
