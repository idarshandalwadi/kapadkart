import { listAssetRefs } from '../storage/storageKey.js';
import { problem } from './barcodes.js';

export async function insertProduct(tx, tenant, input, barcode, actor) {
  const { id: tenantId, businessType } = tenant;
  if (!barcode) throw problem(400, 'BARCODE_REQUIRED', 'A barcode is required.');
  const {
    product_name,
    product_code,
    size = 'FREE',
    image = '',
    image2 = '',
    category = 'General',
    brand = null,
    gender = null,
    color = '',
    purchase_price,
    daily_rent,
    sale_price,
    total_quantity,
    availability_type,
    description = '',
    status
  } = input;

  if (listAssetRefs([image, image2]).length > 2) {
    throw problem(400, 'INVALID_PRODUCT', 'Maximum two images per product');
  }

  if (typeof product_name !== 'string' || !product_name.trim() || typeof product_code !== 'string' || !product_code.trim()) {
    throw problem(400, 'INVALID_PRODUCT', 'Product name and product code are required');
  }

  // Default total quantity to 1 if omitted, empty, or invalid
  const parsedTotalQty =
    total_quantity !== undefined && total_quantity !== '' && total_quantity !== null
      ? Math.max(0, parseInt(total_quantity, 10) || 0)
      : 1;

  // Default prices to 0 if omitted, empty, or not entered
  const parsedPurchasePrice =
    purchase_price !== undefined && purchase_price !== '' && purchase_price !== null
      ? Math.max(0, Number(purchase_price) || 0)
      : 0;

  let parsedDailyRent =
    daily_rent !== undefined && daily_rent !== '' && daily_rent !== null
      ? Math.max(0, Number(daily_rent) || 0)
      : 0;

  let parsedSalePrice =
    sale_price !== undefined && sale_price !== '' && sale_price !== null
      ? Math.max(0, Number(sale_price) || 0)
      : 0;

  // Enforce availability based on tenant business type
  let resolvedAvailability = String(
    availability_type || (businessType === 'SALES' ? 'sell' : businessType === 'RENTAL' ? 'rent' : 'both')
  ).toLowerCase();
  if (businessType === 'RENTAL') {
    resolvedAvailability = 'rent';
    parsedSalePrice = 0;
  } else if (businessType === 'SALES') {
    resolvedAvailability = 'sell';
    parsedDailyRent = 0;
  } else {
    if (!['rent', 'sell', 'both'].includes(resolvedAvailability)) {
      resolvedAvailability = 'both';
    }
  }

  const cleanBrand = brand ? String(brand).trim() : null;
  const cleanGender = gender ? String(gender).trim() : null;
  const cleanStatus = status ? String(status).trim() : 'Available';

  const created = await tx.product.create({
    data: {
      tenantId,
      productName: product_name,
      productCode: product_code,
      barcode,
      size: size || 'FREE',
      image: image || '',
      image2: image2 || '',
      category: category || 'General',
      brand: cleanBrand,
      gender: cleanGender,
      color: color || '',
      purchasePrice: parsedPurchasePrice,
      dailyRent: parsedDailyRent,
      salePrice: parsedSalePrice,
      totalQuantity: parsedTotalQty,
      availabilityType: resolvedAvailability,
      description: description || '',
      status: cleanStatus || 'Available'
    }
  });

  // Audit inventory log
  await tx.productInventoryLog.create({
    data: {
      tenantId,
      productId: created.id,
      changeType: 'INITIAL_STOCK',
      quantity: parsedTotalQty,
      previousQuantity: 0,
      newQuantity: parsedTotalQty,
      reason: 'Initial inventory entry',
      createdBy: actor
    }
  });

  return created;
}
