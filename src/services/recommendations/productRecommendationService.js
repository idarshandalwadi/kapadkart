import { prisma } from '../../config/prisma.js';

/**
 * Public-safe product card projection (never exposes purchase_price, inventory logs, etc.)
 */
export const PUBLIC_PRODUCT_CARD_SELECT = {
  id: true,
  productName: true,
  productCode: true,
  size: true,
  image: true,
  image2: true,
  category: true,
  brand: true,
  gender: true,
  color: true,
  dailyRent: true,
  salePrice: true,
  availabilityType: true,
  status: true,
  createdAt: true
};

/**
 * Resolve allowed product availability types for a tenant's businessType.
 */
export function allowedAvailabilityForBusiness(businessType) {
  const bt = String(businessType || 'SALES_AND_RENTAL').toUpperCase();
  if (bt === 'RENTAL') return ['rent', 'both'];
  if (bt === 'SALES') return ['sell', 'both'];
  return ['rent', 'sell', 'both'];
}

/**
 * Resolve effective display mode ('rent' | 'sell' | 'both') for a product inside a tenant.
 */
export function resolveEffectiveProductMode(productAvailability, businessType) {
  const bt = String(businessType || 'SALES_AND_RENTAL').toUpperCase();
  if (bt === 'RENTAL') return 'rent';
  if (bt === 'SALES') return 'sell';
  const avail = String(productAvailability || 'both').toLowerCase();
  if (avail === 'rent' || avail === 'sell' || avail === 'both') return avail;
  return 'both';
}

/**
 * Format a product row into a strictly public-safe payload.
 */
export function formatPublicProduct(p, businessType, { includeDetails = false } = {}) {
  const mode = resolveEffectiveProductMode(p.availabilityType, businessType);
  const dailyRent = mode === 'sell' ? null : Number(p.dailyRent || 0);
  const salePrice = mode === 'rent' ? null : Number(p.salePrice || 0);

  const base = {
    product_name: p.productName,
    product_code: p.productCode,
    image: p.image || '',
    image2: p.image2 || '',
    daily_rent: dailyRent,
    sale_price: salePrice,
    availability_type: mode,
    category: p.category || null,
    brand: p.brand || null,
    color: p.color || null,
    size: p.size || null,
    gender: p.gender || null,
    created_at: p.createdAt
  };

  if (includeDetails) {
    base.description = p.description || '';
    base.status = p.status || 'Available';
  }

  return base;
}

/**
 * Score how closely a candidate product matches the reference product.
 */
function scoreCandidate(ref, candidate, refMode) {
  let score = 0;
  const norm = (v) => String(v || '').trim().toLowerCase();

  if (norm(ref.category) && norm(ref.category) === norm(candidate.category)) score += 4;
  if (norm(candidate.availabilityType) === refMode || norm(candidate.availabilityType) === 'both') score += 2;
  if (norm(ref.gender) && norm(ref.gender) === norm(candidate.gender)) score += 2;
  if (norm(ref.brand) && norm(ref.brand) === norm(candidate.brand)) score += 2;
  if (norm(ref.color) && norm(ref.color) === norm(candidate.color)) score += 1;

  // Similar price band (±30%)
  const refPrice = refMode === 'sell' ? Number(ref.salePrice || 0) : Number(ref.dailyRent || 0);
  const candPrice = refMode === 'sell' ? Number(candidate.salePrice || 0) : Number(candidate.dailyRent || 0);
  if (refPrice > 0 && candPrice > 0) {
    const ratio = Math.abs(candPrice - refPrice) / refPrice;
    if (ratio <= 0.3) score += 2;
  }

  return score;
}

/**
 * Recommend related products strictly within the SAME tenant.
 * Bounded single query (take: 60), single-pass O(n) scoring, tie-break by newest collection first.
 */
export async function getSameTenantRecommendations({ tenantId, businessType, product, limit = 8 }) {
  const allowedAvail = allowedAvailabilityForBusiness(businessType);
  const refMode = resolveEffectiveProductMode(product.availabilityType, businessType);

  const candidates = await prisma.product.findMany({
    where: {
      tenantId,
      id: { not: product.id },
      status: { notIn: ['Discontinued', 'discontinued'] },
      availabilityType: { in: allowedAvail }
    },
    select: PUBLIC_PRODUCT_CARD_SELECT,
    orderBy: { createdAt: 'desc' },
    take: 60
  });

  const ranked = candidates
    .map((candidate) => ({
      candidate,
      score: scoreCandidate(product, candidate, refMode),
      createdMs: new Date(candidate.createdAt).getTime() || 0
    }))
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return b.createdMs - a.createdMs; // latest collection first
    })
    .slice(0, limit)
    .map(({ candidate }) => formatPublicProduct(candidate, businessType));

  return ranked;
}
