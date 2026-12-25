import { Router } from 'express';
import { uploadSingleImage, uploadDualProductImages, uploadLimiter } from '../middleware/upload.middleware.js';
import { storageService } from '../services/storage/index.js';
import { authenticateToken } from '../middleware/authMiddleware.js';
import { prisma } from '../config/prisma.js';

const router = Router();

router.use(authenticateToken, uploadLimiter, async (req, res, next) => {
  try {
    const denied = () => res.status(403).json({ status: 'error', message: 'Upload scope denied' });
    if (!req.userId || !req.jti || req.query.authKey != null || req.query.tenantId != null) return denied();
    if (req.isAdmin) {
      const admin = await prisma.platformAdmin.findUnique({ where: { id: req.userId }, select: { authKey: true } });
      req.authKey = admin?.authKey;
    } else if (req.role === 'tenant_user' && req.tenantId) {
      const user = await prisma.user.findUnique({
        where: { id: req.userId },
        select: { tenant: { select: { id: true, authKey: true, slug: true, status: true } } }
      });
      const shop = user?.tenant;
      const slug = req.headers['x-tenant-slug'];
      if (!shop || shop.id !== req.tenantId || shop.status !== 'active' ||
          (slug && slug.toLowerCase() !== shop.slug.toLowerCase())) return denied();
      req.authKey = shop.authKey;
    } else return denied();
    if (!storageService.validOwner(req.authKey)) return denied();
    req.deletionScope = req.isAdmin ? { adminId: req.userId } : { tenantId: req.tenantId };
    next();
  } catch (err) { next(err); }
});

/**
 * Handle single image upload (used for /image and /:category)
 */
async function handleSingleUpload(req, res, next) {
  try {
    if (!req.file) {
      return res.status(400).json({ status: 'error', message: 'No image file uploaded' });
    }

    const folder = req.params.category || req.body.folder || req.query.folder || 'images';
    const authKey = req.authKey;

    if (!storageService.validFolder(folder)) {
      return res.status(400).json({ status: 'error', message: 'Invalid image category' });
    }
    const result = await storageService.upload({
      buffer: req.file.buffer,
      mimetype: req.file.mimetype,
      originalname: req.file.originalname,
      folder,
      authKey
    });

    res.status(200).json({
      status: 'success',
      data: result
    });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/v1/upload/image
 * Generic single image upload (for logos, banners, etc.)
 */
router.post('/image', uploadSingleImage, handleSingleUpload);

/**
 * POST /api/v1/upload/product-images
 * Upload 2 images per product (primary and secondary)
 */
router.post('/product-images', uploadDualProductImages, async (req, res, next) => {
  const response = { image: null, image2: null };
  try {
    const files = req.files || {};
    const authKey = req.authKey;
    const folder = 'products';

    if (files.image && files.image[0]) {
      const primaryFile = files.image[0];
      response.image = await storageService.upload({
        buffer: primaryFile.buffer,
        mimetype: primaryFile.mimetype,
        originalname: primaryFile.originalname,
        folder,
        authKey
      });
    }

    if (files.image2 && files.image2[0]) {
      const secondaryFile = files.image2[0];
      response.image2 = await storageService.upload({
        buffer: secondaryFile.buffer,
        mimetype: secondaryFile.mimetype,
        originalname: secondaryFile.originalname,
        folder,
        authKey
      });
    }

    if (!response.image && !response.image2) {
      return res.status(400).json({ status: 'error', message: 'At least one product image must be uploaded' });
    }

    res.status(200).json({
      status: 'success',
      data: response
    });
  } catch (error) {
    // A failed second upload must not leave the first file orphaned.
    if (response.image?.key && !response.image2) {
      await storageService.deleteUnused(response.image.key, req.deletionScope)
        .catch(() => console.warn('[Upload] Partial upload cleanup failed'));
    }
    next(error);
  }
});

/**
 * POST /api/v1/upload/remove
 * Delete one object that belongs to the signed-in shop.
 * Used when an upload is removed before it is saved on a record.
 */
router.post('/remove', async (req, res, next) => {
  try {
    const key = storageService.extractKey(req.body?.url || req.body?.key || '');
    if (!key || !/^(products|logos|branding|images|general)\//i.test(key)) {
      return res.status(400).json({ status: 'error', message: 'That image cannot be deleted' });
    }

    if (!storageService.ownedKey(key, req.authKey)) {
      return res.status(403).json({ status: 'error', message: 'Image ownership mismatch' });
    }
    const deleted = await storageService.deleteUnused(key, req.deletionScope);
    res.status(200).json({
      status: 'success',
      data: { deleted: Boolean(deleted), key }
    });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/v1/upload/:category
 * Support categories like /branding and /products
 */
router.post('/:category', uploadSingleImage, handleSingleUpload);

export default router;
    