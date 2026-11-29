const express = require('express');
const asyncHandler = require('../utils/async-handler');
const authenticate = require('../middlewares/auth.middleware');
const usersController = require('../controllers/users.controller');
const { profileLimiter } = require('../middlewares/rate-limit.middleware');

const router = express.Router();

router.use(authenticate);
router.get('/admin/v1', asyncHandler(usersController.listAdminUsers));
router.get('/admin/v1/:userId', asyncHandler(usersController.getAdminUser));
router.patch('/admin/v1/:userId/profile', profileLimiter, asyncHandler(usersController.updateAdminProfile));
router.patch('/admin/v1/:userId/access', profileLimiter, asyncHandler(usersController.updateAdminAccess));
router.delete('/admin/v1/:userId', profileLimiter, asyncHandler(usersController.deleteAdminUser));
router.get('/me', asyncHandler(usersController.getMe));
router.put('/me', profileLimiter, asyncHandler(usersController.updateMe));

module.exports = router;
