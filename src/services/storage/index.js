import { prisma } from '../../config/prisma.js';
import crypto from 'crypto';
import { env } from '../../config/env.js';
import { LocalStorageProvider } from './localStorage.js';
import { S3StorageProvider } from './s3Storage.js';
import { R2StorageProvider } from './r2Storage.js';
import { imageCompressionService } from '../image/imageCompressionService.js';
import { listAssetRefs, referenceKey, isManagedImageKey } from './storageKey.js';

export const MIME_MAP = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
  'image/tiff': '.tiff',
  'image/avif': '.avif',
  'image/heic': '.heic',
  'image/heif': '.heif'
};

export const ALLOWED_MIME_TYPES = Object.keys(MIME_MAP);

class StorageService {
  constructor() {
    this.providerName = (env.STORAGE_PROVIDER || 'local').toLowerCase().trim();
    this.provider = this.resolveProvider(this.providerName);
    console.log(`[StorageService] Initialized with active provider: ${this.providerName.toUpperCase()}`);
  }

  resolveProvider(name) {
    switch (name) {
      case 's3':
        return new S3StorageProvider();
      case 'r2':
        return new R2StorageProvider();
      case 'local':
      default:
        return new LocalStorageProvider();
    }
  }

  getActiveProviderName() {
    return this.providerName;
  }

  /**
   * Upload an image buffer with WebP compression, size cap (<=400KB), and security validation
   */
  validFolder(folder) {
    return ['branding', 'products', 'logos', 'images', 'general'].includes(folder);
  }

  validOwner(owner) {
    return typeof owner === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(owner) && owner !== 'common';
  }

  ownedKey(key, owner) {
    return isManagedImageKey(key) && key.split('/')[1] === owner;
  }

  async upload({ buffer, mimetype, originalname = 'upload', folder = 'general', authKey }) {
    if (!this.validFolder(folder) || !this.validOwner(authKey)) throw new Error("Invalid storage scope");
    if (!buffer || buffer.length === 0) {
      throw new Error('Empty file buffer provided');
    }

    const normalizedMime = mimetype ? mimetype.toLowerCase() : '';
    if (normalizedMime && !ALLOWED_MIME_TYPES.includes(normalizedMime)) {
      throw new Error(`Invalid file type "${mimetype}". Allowed types: JPEG, PNG, WEBP, GIF, BMP, TIFF, AVIF, HEIC`);
    }

    // Only store successfully re-encoded images.
    const processed = await imageCompressionService.processImage({
      buffer,
      folder,
      originalname
    });

    if (!processed.wasCompressed) throw Object.assign(new Error('Invalid image'), { status: 400, statusCode: 400 });
    const finalBuffer = processed.buffer;
    const finalMime = processed.mimetype;
    const finalExt = processed.extension || '.webp';

    // 2. Generate secure UUID filename preserving structured portable hierarchy
    const secureFileName = `${crypto.randomUUID()}${finalExt}`;

    // 3. Delegate to active storage provider (Local, S3, or R2)
    const stored = await this.provider.uploadFile({
      buffer: finalBuffer,
      fileName: secureFileName,
      folder,
      authKey,
      mimetype: finalMime
    });

    console.info('[StorageService] Image stored', { folder, bytes: finalBuffer.length, provider: this.providerName });
    return {
      ...stored,
      originalSize: processed.originalSize || buffer.length,
      compressed: processed.wasCompressed !== false
    };
  }

  extractKey(urlOrKey) {
    return referenceKey(this.provider, urlOrKey);
  }

  /**
   * Delete an image from active storage (Local disk, S3, or R2).
   * Check both product fields and shop logos before deleting an owned object.
   * @returns {Promise<boolean>}
   */
  async deleteUnused(key, { tenantId, adminId } = {}) {
    if (!isManagedImageKey(key) || Boolean(tenantId) === Boolean(adminId)) return false;
    const owner = key.split('/')[1];
    // Resolve authority from the authenticated account, never from a submitted URL.
    if (tenantId) {
      const tenant = await prisma.tenant.findFirst({
        where: { id: tenantId, OR: [{ authKey: owner }, { users: { some: { authKey: owner } } }] },
        select: { id: true }
      });
      if (!tenant) return false;
    } else {
      const admin = await prisma.platformAdmin.findUnique({
        where: { id: adminId }, select: { authKey: true }
      });
      if (admin?.authKey !== owner) return false;
    }
    // Local files may be reachable under multiple case variants on Windows.
    const fileMatch = { contains: key.split('/').pop() };
    if (this.provider.name === 'local') fileMatch.mode = 'insensitive';
    const [product, setting] = await Promise.all([
      prisma.product.findFirst({
        where: { OR: [{ image: fileMatch }, { image2: fileMatch }] },
        select: { id: true }
      }),
      prisma.setting.findFirst({ where: { logoUrl: fileMatch }, select: { id: true } })
    ]);
    if (product || setting) return false;
    const deleted = await this.provider.deleteFile(key);
    console.info('[StorageService] Image cleanup', {
      provider: this.providerName, category: key.split('/')[0], deleted: Boolean(deleted)
    });
    return deleted;
  }

  /**
   * Delete stored files that were removed from a logo or product image field.
   * Accepts a URL, a JSON array of URLs, or a list of those values.
   * @param {unknown} previousValue
   * @param {unknown} nextValue
   * @returns {Promise<boolean>}
   */
  async deleteRemoved(previousValue, nextValue, tenantId) {
    if (!tenantId) return false;
    const nextKeys = new Set(
      listAssetRefs(nextValue)
        .map((ref) => this.extractKey(ref))
        .filter(Boolean)
    );
    const removedKeys = [...new Set(
      listAssetRefs(previousValue)
        .map((ref) => this.extractKey(ref))
        .filter((key) => key && !nextKeys.has(key))
    )];

    let deleted = false;
    for (const key of removedKeys) {
      try {
        const ok = await this.deleteUnused(key, { tenantId });
        deleted = deleted || Boolean(ok);
      } catch {
        console.warn('[StorageService] Removed image cleanup failed');
      }
    }
    return deleted;
  }

  /**
   * Retrieve full URL for key
   */
  getUrl(key) {
    return this.provider.getUrl(key);
  }
}

export const storageService = new StorageService();
