const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function unavailable() {
  return Object.assign(new Error('One or more sale products are unavailable.'), {
    statusCode: 400, code: 'INVALID_SALE_PRODUCT'
  });
}

export function saleScope(tenantId) {
  if (!tenantId) throw unavailable();
  const item = { tenantId, product: { tenantId } };
  return {
    tenantId,
    saleItems: { every: { ...item, returns: { every: { tenantId, sale: { tenantId }, product: { tenantId } } } } },
    saleReturns: { every: { tenantId, product: { tenantId }, saleItem: { ...item, sale: { tenantId } } } }
  };
}

export function saleInclude(tenantId) {
  const owned = { tenantId, product: { tenantId } };
  return {
    saleItems: {
      where: owned,
      include: {
        product: true,
        returns: { where: { tenantId, sale: { tenantId }, product: { tenantId } }, select: { returnedQuantity: true } }
      }
    },
    saleReturns: {
      where: { ...owned, saleItem: { ...owned, sale: { tenantId } } },
      include: { product: { select: { productName: true, productCode: true } } },
      orderBy: { returnedAt: 'desc' }
    }
  };
}

export function quantity(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 && n <= 2147483647 ? n : null;
}

export async function validateSaleProducts(tx, tenantId, items) {
  if (!tenantId || !Array.isArray(items) || !items.length) throw unavailable();
  const ids = new Set();
  for (const item of items) {
    if (typeof item?.product_id !== 'string' || !uuid.test(item.product_id) || !quantity(item.quantity)) {
      throw unavailable();
    }
    ids.add(item.product_id.toLowerCase());
  }
  const products = await tx.product.findMany({
    where: { tenantId, id: { in: [...ids] } }, select: { id: true }
  });
  if (products.length !== ids.size) throw unavailable();
}

export async function changeSaleStock(tx, tenantId, id, delta) {
  if (!tenantId || !id || !quantity(Math.abs(delta))) throw unavailable();
  try {
    // The unique id plus tenant predicate must match exactly one product.
    const row = await tx.product.update({
      where: { id, tenantId },
      data: { totalQuantity: { increment: delta }, updatedAt: new Date() },
      select: { totalQuantity: true }
    });
    return { previousQuantity: row.totalQuantity - delta, newQuantity: row.totalQuantity };
  } catch (error) {
    if (error.code === 'P2025') throw unavailable();
    throw error;
  }
}

// Recheck the snapshot after acquiring the sale lock. An intervening edit,
// cancellation or return must not apply a second inventory adjustment.
export async function lockSale(tx, tenantId, existing) {
  const rows = await tx.$queryRaw`SELECT id FROM app.sales
    WHERE id = ${existing.id}::uuid AND tenant_id = ${tenantId}::uuid FOR UPDATE`;
  const latest = rows.length && await tx.sale.findFirst({
    where: { id: existing.id, ...saleScope(tenantId) },
    select: { updatedAt: true, status: true }
  });
  if (!latest || latest.status !== existing.status || latest.updatedAt.getTime() !== existing.updatedAt.getTime()) {
    throw Object.assign(new Error('Sale changed. Reload it and try again.'), {
      statusCode: 409, code: 'SALE_CHANGED'
    });
  }
}
