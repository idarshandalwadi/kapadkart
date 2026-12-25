import multer from 'multer';
import fs from 'fs';
import { randomUUID } from 'node:crypto';
import { rateLimit } from 'express-rate-limit';
import { detectImageFormat } from '../services/image/imageCompressionService.js';

export const uploadLimiter = rateLimit({
  windowMs: 60000, limit: 60, keyGenerator: req => String(req.userId),
  message: { status: 'error', message: 'Too many uploads. Try again shortly.' }
});
import { ALLOWED_MIME_TYPES } from '../services/storage/index.js';
import { IMAGE_CONFIG } from '../config/imageConfig.js';

// Ensure temp directory exists
if (!fs.existsSync(IMAGE_CONFIG.tempDir)) {
  fs.mkdirSync(IMAGE_CONFIG.tempDir, { recursive: true });
}

// Disk-backed temporary storage for uploaded files to conserve RAM
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, IMAGE_CONFIG.tempDir);
  },
  filename: (req, file, cb) => {
    cb(null, randomUUID());
  }
});

function fileFilter(req, file, cb) {
  const mime = file.mimetype.toLowerCase();
  if (ALLOWED_MIME_TYPES.includes(mime)) {
    cb(null, true);
  } else {
    cb(Object.assign(new Error('Unsupported image'), { code: 'INVALID_IMAGE' }));
  }
}

// Configurable upload size limit (default 10 MB)
const limits = {
  files: 2, fields: 8, fieldSize: 1024,
  fileSize: IMAGE_CONFIG.maxUploadSizeBytes
};

export const upload = multer({
  storage,
  limits,
  fileFilter
});

/**
 * Helper to wrap multer middleware and read disk files into memory buffer
 * then remove temporary files as soon as the buffers are available.
 */
function createUploadHandler(multerMiddleware) {
  return (req, res, next) => {
    multerMiddleware(req, res, async (err) => {
      if (err) {
        if (err instanceof multer.MulterError || err.code === 'INVALID_IMAGE') {
          return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ status: 'error', message: 'Invalid image or upload limit exceeded' });
        }
        return next(err);
      }
      const files = req.file ? [req.file] : Object.values(req.files || {}).flat();
      try {
        if (req.body?.authKey != null || req.body?.tenantId != null) {
          return res.status(403).json({ status: 'error', message: 'Storage owner is server assigned' });
        }
        for (const file of files) {
          file.buffer = await fs.promises.readFile(file.path);
          const format = detectImageFormat(file.buffer);
          if (!format || file.mimetype.replace('image/jpg', 'image/jpeg') !== 'image/' + format) {
            return res.status(400).json({ status: 'error', message: 'Invalid image content' });
          }
        }
        next();
      } catch (readErr) {
        next(readErr);
      } finally {
        for (const file of files) fs.unlink(file.path, () => {});
      }
    });
  };
}

export const uploadSingleImage = createUploadHandler(upload.single('file'));
export const uploadDualProductImages = createUploadHandler(
  upload.fields([
    { name: 'image', maxCount: 1 },
    { name: 'image2', maxCount: 1 }
  ])
);
