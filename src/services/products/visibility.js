import { z } from 'zod';

function invalid() {
  throw Object.assign(new Error('Invalid product filter or price range.'), { statusCode: 400 });
}

export function purpose(value) {
  if (value === undefined || value === '' || value === 'all') return '';
  if (value === 'sale' || value === 'sell') return 'sell';
  if (value === 'booking' || value === 'rent') return 'rent';
  invalid();
}

export function publicWhere(tenantId, business, mode) {
  const options = [];
  if (business !== 'SALES' && mode !== 'sell') {
    options.push({ availabilityType: { in: ['rent', 'both'] } });
  }
  if (business !== 'RENTAL' && mode !== 'rent') {
    options.push({ availabilityType: { in: ['sell', 'both'] }, salePrice: { gt: 0, lte: 99999999.99 } });
  }
  return {
    tenantId,
    NOT: { status: { equals: 'Discontinued', mode: 'insensitive' } },
    OR: options
  };
}

export function publicMode(product, business, requested = '') {
  const type = product.availabilityType;
  const price = Number(product.salePrice);
  const sale = business !== 'RENTAL' && ['sell', 'both'].includes(type) && Number.isFinite(price) && price > 0;
  const rent = business !== 'SALES' && ['rent', 'both'].includes(type);
  if (requested === 'rent') return rent ? 'rent' : null;
  if (requested === 'sell') return sale ? 'sell' : null;
  return sale ? 'sell' : rent ? 'rent' : null;
}

const text = z.string().trim().max(100).optional();
const money = z.string().regex(/^\d{1,8}(\.\d{1,2})?$/).transform(Number).optional();
const schema = z.object({
  search: text, category: text, brand: text, color: text, size: text, gender: text, status: text,
  exclude_code: text,
  page: z.string().regex(/^[1-9]\d{0,6}$/).optional(),
  limit: z.string().regex(/^[1-9]\d{0,3}$/).optional(),
  sort_by: z.enum(['created_at', 'product_name', 'product_code', 'sale_price']).optional(),
  sort_order: z.enum(['asc','desc']).optional()
});

export function priceRange(query) {
  const result = z.object({ min_price: money, max_price: money }).safeParse(query);
  if (!result.success) invalid();
  const { min_price: gte, max_price: lte } = result.data;
  if (gte > lte) invalid();
  return gte === undefined && lte === undefined ? null : { gte, lte };
}

export function catalogQuery(tenant, query) {
  const result = schema.safeParse(query);
  if (!result.success) invalid();
  const q = result.data;
  const range = priceRange(query);
  const byPrice = range || q.sort_by === 'sale_price';
  let mode = purpose(query.availability_type);
  if (byPrice && (mode === 'rent' || tenant.businessType === 'RENTAL')) invalid();
  if (byPrice) mode = 'sell';
  const baseWhere = publicWhere(tenant.id, tenant.businessType, mode);
  if (q.exclude_code) baseWhere.productCode = { not: q.exclude_code, mode: 'insensitive' };
  const where = { ...baseWhere };
  for (const field of ['category','brand','color','size','gender','status']) {
    if (q[field] && q[field] !== 'all') where[field] = { equals: q[field], mode: 'insensitive' };
  }
  if (range) where.salePrice = range;
  if (q.search) {
    const contains = q.search.replace(/[\\%_]/g, '\\$&');
    where.AND = [{ OR: ['productName','productCode','brand','category','color','size','gender']
      .map(field => ({ [field]: { contains, mode: 'insensitive' } })) }];
  }
  const field = { product_name:'productName', product_code:'productCode', sale_price:'salePrice' }[q.sort_by] || 'createdAt';
  const page = Number(q.page || 1);
  const limit = Math.min(24, Number(q.limit || 12));
  return { where, baseWhere, mode, page, limit, skip: (page - 1) * limit,
    orderBy: [{ [field]: q.sort_order || 'desc' }, { id: 'asc' }] };
}
