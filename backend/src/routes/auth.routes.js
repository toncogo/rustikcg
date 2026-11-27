const express = require('express');
const asyncHandler = require('../utils/async-handler');
const authenticate = require('../middlewares/auth.middleware');
const authController = require('../controllers/auth.controller');
const {
  registrationLimiter,
  loginLimiter,
  tokenLimiter,
  mfaLoginLimiter,
  mfaSettingsLimiter,
  logoutLimiter
} = require('../middlewares/rate-limit.middleware');

const router = express.Router();

router.post('/register', registrationLimiter, asyncHandler(authController.register));
router.post('/verify-email', tokenLimiter, asyncHandler(authController.verifyEmail));
router.post('/login', loginLimiter, asyncHandler(authController.login));
router.post('/login/2fa', mfaLoginLimiter, asyncHandler(authController.verifyLogin));
router.get('/2fa/status', authenticate, asyncHandler(authController.status));
router.patch('/2fa/method', authenticate, mfaSettingsLimiter, asyncHandler(authController.changeMethod));
router.post('/2fa/totp/setup', authenticate, mfaSettingsLimiter, asyncHandler(authController.setupTotp));
router.post('/2fa/totp/confirm', authenticate, mfaSettingsLimiter, asyncHandler(authController.confirmTotp));
router.post('/resend-token', tokenLimiter, asyncHandler(authController.resendToken));
router.post('/logout', logoutLimiter, asyncHandler(authController.logout));

module.exports = router;
