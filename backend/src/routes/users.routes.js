const express = require('express');
const asyncHandler = require('../utils/async-handler');
const authenticate = require('../middlewares/auth.middleware');
const usersController = require('../controllers/users.controller');
const { profileLimiter, accountSecurityLimiter, avatarLimiter } = require('../middlewares/rate-limit.middleware');

const router = express.Router();

router.use(authenticate);
router.get('/admin/v1', asyncHandler(usersController.listAdminUsers));
router.get('/admin/v1/:userId', asyncHandler(usersController.getAdminUser));
router.patch('/admin/v1/:userId/profile', profileLimiter, asyncHandler(usersController.updateAdminProfile));
router.patch('/admin/v1/:userId/access', profileLimiter, asyncHandler(usersController.updateAdminAccess));
router.delete('/admin/v1/:userId', profileLimiter, asyncHandler(usersController.deleteAdminUser));
router.get('/me', asyncHandler(usersController.getMe));
router.put('/me', profileLimiter, asyncHandler(usersController.updateMe));
router.patch('/me/password', accountSecurityLimiter, asyncHandler(usersController.changePassword));
router.post('/me/email-change', accountSecurityLimiter, asyncHandler(usersController.startEmailChange));
router.post('/me/email-change/verify', accountSecurityLimiter, asyncHandler(usersController.verifyEmailChange));
router.post('/me/email-change/confirm', accountSecurityLimiter, asyncHandler(usersController.finishEmailChange));
router.delete('/me/email-change', accountSecurityLimiter, asyncHandler(usersController.cancelEmailChange));
router.put('/me/avatar', avatarLimiter,
    express.raw({ type: ['image/jpeg', 'image/png', 'image/webp'], limit: '5mb', inflate: false }),
    asyncHandler(usersController.uploadAvatar));
router.delete('/me/avatar', avatarLimiter, asyncHandler(usersController.removeAvatar));
router.get('/me/avatar/:fileName', asyncHandler(usersController.getAvatar));

module.exports = router;
