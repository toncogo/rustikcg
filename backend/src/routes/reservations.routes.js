const express = require('express');
const asyncHandler = require('../utils/async-handler');
const authenticate = require('../middlewares/auth.middleware');
const controller = require('../controllers/reservations.controller');

const router = express.Router();
const documentBody = express.raw({ type: ['application/pdf', 'image/jpeg', 'image/png'], limit: '5mb', inflate: false });
router.get('/availability', asyncHandler(controller.availability));
router.use(authenticate, (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    next();
});

router.get('/profile/documents', asyncHandler(controller.listProfile));
router.get('/profile/documents/:kind/thumbnail/:version', asyncHandler(controller.profileThumbnail));
router.put('/profile/documents/:kind', documentBody, asyncHandler(controller.putProfile));
router.delete('/profile/documents/:kind', asyncHandler(controller.removeProfile));
router.post('/quote', asyncHandler(controller.quote));
router.post('/', asyncHandler(controller.create));
router.post('/admin/:id/approve', asyncHandler(controller.approve));
router.post('/admin/:id/complete', asyncHandler(controller.complete));

for (const admin of [true, false]) {
    const prefix = admin ? '/admin' : '';
    router.get(prefix || '/', asyncHandler(controller.list(admin)));
    router.get(prefix + '/:id', asyncHandler(controller.get(admin)));
    router.post(prefix + '/:id/cancel', asyncHandler(controller.cancel(admin)));
    router.post(prefix + '/:id/documents/:kind', documentBody, asyncHandler(controller.upload(admin)));
    router.get(prefix + '/:id/documents/:docId', asyncHandler(controller.download(admin)));
    router.get(prefix + '/:id/documents/:docId/thumbnail', asyncHandler(controller.download(admin, true)));
}

module.exports = router;
