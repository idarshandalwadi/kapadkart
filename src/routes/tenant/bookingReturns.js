function reject(message, statusCode = 400) {
  throw Object.assign(new Error(message), { statusCode, code: 'INVALID_BOOKING_RETURN' });
}

export function bookingScope(tenantId) {
  if (!tenantId) reject('Booking not found', 404);
  return {
    tenantId,
    bookingItems: { every: { tenantId, product: { tenantId }, returns: { every: { tenantId } } } }
  };
}

export function outstanding(item) {
  return Math.max(0, item.quantity - (item.returns || []).reduce((n, r) => n + r.returnedQuantity, 0));
}

function integer(value) {
  if (!['string','number'].includes(typeof value) || !/^\d+$/.test(String(value)) || Number(value) > 2147483647) {
    reject('Quantities and late days must be non-negative whole numbers.');
  }
  return Number(value);
}

function cents(value = 0) {
  if (!['string','number'].includes(typeof value) || !/^\d{1,8}(\.\d{1,2})?$/.test(String(value))) {
    reject('Amounts must be non-negative with at most two decimal places.');
  }
  return Math.round(Number(value) * 100);
}

function text(value) {
  if (value == null) return '';
  if (typeof value !== 'string' || value.length > 400) reject('Invalid return notes.');
  return value.trim();
}

// Every booking lifecycle mutation takes the same lock before changing items.
export async function lockBooking(tx, tenantId, id) {
  const rows = await tx.$queryRaw`SELECT id FROM app.bookings
    WHERE id = ${id}::uuid AND tenant_id = ${tenantId}::uuid FOR UPDATE`;
  if (!rows.length) reject('Booking not found', 404);
}

export async function lockReservation(tx, tenantId, id) {
  await lockBooking(tx, tenantId, id);
  const scope = bookingScope(tenantId);
  scope.bookingItems.none = { returns: { some: {} } };
  const booking = await tx.booking.findFirst({
    where: { id, ...scope },
    select: { status: true }
  });
  if (!booking || !['booked','confirmed'].includes(booking.status.toLowerCase())) {
    reject('This reservation has already changed or been handed over.', 409);
  }
}

export async function processReturn(tx, tenantId, id, body, actor) {
  const { items, payment = {}, notes } = body || {};
  if (!Array.isArray(items) || !items.length || !payment || typeof payment !== 'object' || Array.isArray(payment)) {
    reject('Provide at least one item and valid settlement details.');
  }
  await lockBooking(tx, tenantId, id);
  const where = { id, ...bookingScope(tenantId) };
  const booking = await tx.booking.findFirst({
    where, include: { bookingItems: { include: { returns: true } } }
  });
  if (!booking) reject('Booking not found', 404);
  if (!['sent','dispatched','delivered','partially_returned'].includes(booking.status.toLowerCase())) {
    reject('Only outstanding garments from a handed-over booking can be returned.');
  }

  const byId = new Map();
  let priorPenalty = 0;
  for (const row of booking.bookingItems) {
    let remaining = row.quantity;
    for (const r of row.returns) {
      if (r.returnedQuantity <= 0 || r.damageQuantity < 0 || r.damageQuantity > r.returnedQuantity) {
        reject('Inconsistent return history. Review this booking.', 409);
      }
      remaining -= r.returnedQuantity;
      priorPenalty += cents(String(r.totalPenalty));
    }
    if (remaining < 0 || (remaining > 0 && (!row.isActive || row.status === 'returned'))) {
      reject('Inconsistent return history. Review this booking.', 409);
    }
    byId.set(row.id, { row, remaining });
  }

  const seen = new Set();
  let penalties = 0;
  const lines = items.map(item => {
    const entry = byId.get(item?.booking_item_id);
    if (!entry || seen.has(entry.row.id)) reject('Select each item from this booking only once.');
    seen.add(entry.row.id);
    const returnedQuantity = integer(item.returned_quantity);
    const damageQuantity = integer(item.damage_quantity ?? 0);
    if (!returnedQuantity || returnedQuantity > entry.remaining || damageQuantity > returnedQuantity) {
      reject('Check the remaining return quantity and damaged units.');
    }
    entry.remaining -= returnedQuantity;
    const late = cents(item.late_penalty);
    const damage = cents(item.damage_amount);
    const other = cents(item.other_penalty);
    const total = late + damage + other;
    if (total > 9999999999) reject('Penalty exceeds the supported amount.');
    penalties += total;
    return {
      tenantId, bookingItemId: entry.row.id, returnedQuantity, damageQuantity,
      status: damageQuantity ? 'damaged' : 'returned', lateDays: integer(item.late_days ?? 0),
      latePenalty: late / 100, damageAmount: damage / 100, otherPenalty: other / 100,
      totalPenalty: total / 100, notes: text(item.notes) || null, createdBy: actor
    };
  });
  const complete = [...byId.values()].every(entry => entry.remaining === 0);
  const amount = cents(payment.direct_payment_amount);
  const discount = cents(payment.discount_amount);
  const method = String(payment.payment_method || 'CASH').toUpperCase();
  if (!['CASH','UPI','CARD','BANK_TRANSFER'].includes(method)) reject('Invalid payment method.');
  // Carry forward the saved balance so prior discounts and payments apply once.
  const balance = cents(String(booking.dueAmount)) + penalties;
  const adjustment = complete && booking.depositPaid
    ? Math.min(cents(String(booking.securityDeposit)), priorPenalty + penalties, balance) : 0;
  const due = balance - adjustment - amount - discount;
  if (due < 0 || due > 9999999999) reject('Check the payment and discount against the outstanding balance.');
  const updatedNotes = [booking.notes, text(notes)].filter(Boolean).join('\n');
  if (updatedNotes.length > 400) reject('Combined booking notes exceed 400 characters.');

  await tx.bookingReturn.createMany({ data: lines });
  for (const line of lines) {
    const { row, remaining } = byId.get(line.bookingItemId);
    await tx.bookingItem.update({
      where: { id: row.id, tenantId, bookingId: id },
      data: { status: remaining ? 'partially_returned' : 'returned', isActive: remaining > 0 }
    });
    if (line.damageQuantity) {
      const product = await tx.product.update({
        where: { id: row.productId, tenantId },
        data: { damagedQuantity: { increment: line.damageQuantity } },
        select: { totalQuantity: true }
      });
      await tx.productInventoryLog.create({
        data: {
          tenantId, productId: row.productId, changeType: 'RENTAL_RETURN_DAMAGED',
          quantity: line.damageQuantity, previousQuantity: product.totalQuantity,
          newQuantity: product.totalQuantity, referenceId: id, referenceType: 'booking',
          reason: 'Damaged rental return', createdBy: actor
        }
      });
    }
  }
  const updated = await tx.booking.update({
    where: { id, tenantId },
    data: {
      status: complete ? 'returned' : 'partially_returned',
      paidAmount: { increment: amount / 100 }, discountAmount: { increment: discount / 100 },
      dueAmount: due / 100, notes: updatedNotes || null
    },
    include: { bookingItems: { include: { product: true, returns: true } } }
  });
  if (amount) {
    await tx.payment.create({ data: {
      tenantId, bookingId: id, amount: amount / 100, paymentMethod: method,
      paymentType: due ? 'PARTIAL' : 'FINAL', allocation: 'RENTAL', direction: 'INFLOW',
      notes: 'Collected at return settlement for booking #' + booking.billNo, createdBy: actor
    } });
  }
  return updated;
}
