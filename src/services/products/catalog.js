import { prisma } from '../../config/prisma.js';
import { allocator, importedBarcode, problem } from './barcodes.js';
import { insertProduct } from './createProduct.js';

// Serialize across API processes, not just within one Node instance.
// READ COMMITTED gives the allocator a fresh view after waiting for the lock.
async function withShop({ tenantId, slug }, work) {
  return prisma.$transaction(async (tx) => {
    const [shop] = tenantId
      ? await tx.$queryRaw`SELECT id FROM app.tenants WHERE id = ${tenantId}::uuid FOR UPDATE`
      : await tx.$queryRaw`SELECT id FROM app.tenants WHERE slug = ${slug} FOR UPDATE`;
    if (!shop) throw problem(404, 'SHOP_NOT_FOUND', 'Shop not found.');
    const tenant = await tx.tenant.findUnique({
      where: { id: shop.id },
      select: { id: true, slug: true, status: true, businessType: true, maxProducts: true }
    });
    if (!tenant || (slug && slug !== tenant.slug)) throw problem(404, 'SHOP_NOT_FOUND', 'Shop not found.');
    if (tenant.status !== 'active') throw problem(403, 'SHOP_INACTIVE', 'Shop is inactive.');
    return work(tx, tenant);
  }, { isolationLevel: 'ReadCommitted', timeout: 20000 });
}

export function createProducts({ tenantId, importSlug, rows, actor }) {
  if (!Array.isArray(rows) || !rows.length || rows.length > 100 ||
      rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
    throw problem(400, 'INVALID_PRODUCTS', 'Provide between 1 and 100 product rows.');
  }
  // Only the protected platform route passes importSlug. Never spread a request into these options.
  const codes = rows.map((row, i) => importSlug ? importedBarcode(row.barcode, i + 1) : null);
  return withShop({ tenantId, slug: importSlug }, async (tx, tenant) => {
    const id = tenant.id;
    const current = tenant.maxProducts == null ? 0 : await tx.product.count({ where: { tenantId: id } });
    if (tenant.maxProducts != null && current + rows.length > tenant.maxProducts) {
      const error = problem(403, 'PRODUCT_LIMIT_REACHED', 'Product limit reached (' + tenant.maxProducts + '). Your shop has reached its product limit. Contact your administrator to increase your limit.');
      error.details = { resource: 'products', limit: tenant.maxProducts, current };
      throw error;
    }
    const next = await allocator(tx, id, codes.filter(Boolean));
    const products = [];
    for (const [index, row] of rows.entries()) {
      products.push(await insertProduct(tx, tenant, row, codes[index] ?? next(), actor || 'Tenant User'));
    }
    return products;
  });
}

export function assignMissing(slug) {
  return withShop({ slug }, async (tx, tenant) => {
    const rows = await tx.$queryRaw`
      SELECT id FROM app.products WHERE tenant_id = ${tenant.id}::uuid
      AND (barcode IS NULL OR btrim(barcode) = '') ORDER BY created_at, id LIMIT 101 FOR UPDATE`;
    const next = await allocator(tx, tenant.id);
    for (const { id } of rows.slice(0, 100)) {
      await tx.product.update({ where: { id, tenantId: tenant.id }, data: { barcode: next() } });
    }
    return { tenantId: tenant.id, assigned: Math.min(rows.length, 100), more: rows.length > 100 };
  });
}
