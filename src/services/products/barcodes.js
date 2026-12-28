export function problem(statusCode, code, message) {
  return Object.assign(new Error(message), { statusCode, code });
}

export function barcodeReadOnly() {
  return problem(403, 'BARCODE_READ_ONLY', 'Product barcodes are assigned automatically and cannot be changed.');
}

export function importedBarcode(value, row) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || !/^[ -~]{1,64}$/.test(value) || value !== value.trim()) {
    throw problem(400, 'INVALID_BARCODE', 'Row ' + row + ': use 1–64 printable ASCII characters without surrounding spaces.');
  }
  return value;
}

// Caller holds the tenant row lock. Include discontinued products so labels stay reserved.
export async function allocator(tx, tenantId, requested = []) {
  const reserved = new Set(requested);
  const conflict = reserved.size !== requested.length || (requested.length && await tx.product.findFirst({
    where: { tenantId, barcode: { in: requested } }, select: { id: true }
  }));
  if (conflict) throw problem(409, 'DUPLICATE_BARCODE', 'Duplicate barcode in this shop or import.');
  const [row] = await tx.$queryRaw`
    SELECT MAX(substring(barcode from 2)::integer) AS last
    FROM app.products WHERE tenant_id = ${tenantId}::uuid AND barcode ~ '^P[0-9]{7}$'`;
  let last = row.last ?? 0;
  return () => {
    while (last < 9999999) {
      const candidate = 'P' + String(++last).padStart(7, '0');
      if (!reserved.has(candidate)) return candidate;
    }
    throw problem(409, 'BARCODE_EXHAUSTED', 'No seven-digit product barcodes remain for this shop.');
  };
}
