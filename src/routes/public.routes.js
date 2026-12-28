import { catalogQuery, publicWhere, purpose, publicMode } from '../services/products/visibility.js';
import { outstanding } from './tenant/bookingReturns.js';
import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../config/prisma.js';
import { streamBillPdf } from '../services/pdf/billPdfService.js';
import {
  PUBLIC_PRODUCT_CARD_SELECT,
  formatPublicProduct,
  getSameTenantRecommendations,
} from '../services/recommendations/productRecommendationService.js';

const router = Router();

function formatSaleItem(si) {
  if (!si) return null;
  return {
    id: si.id,
    quantity: si.quantity,
    unit_price: si.unitPrice,
    discount_amount: si.discountAmount,
    tax_amount: si.taxAmount,
    total_amount: si.totalAmount,
    product_name: si.product?.productName || null,
    product_code: si.product?.productCode || null,
    product_image: si.product?.image || null
  };
}

function formatSale(s) {
  if (!s) return null;
  return {
    id: s.id,
    bill_no: s.billNo,
    customer_name: s.customerName,
    phone_number: s.phoneNumber,
    village_address: s.villageAddress,
    discount_amount: s.discountAmount,
    tax_amount: s.taxAmount,
    sale_total: s.saleTotal,
    paid_amount: s.paidAmount,
    notes: s.notes,
    status: s.status,
    created_at: s.createdAt,
    items: (s.saleItems || []).map(formatSaleItem)
  };
}

function formatBookingItem(bi) {
  if (!bi) return null;
  const acc = (bi.accessories && typeof bi.accessories === 'object') ? bi.accessories : {};
  return {
    id: bi.id,
    quantity: bi.quantity,
    rental_days: bi.rentalDays,
    choyani: acc.choyani || null,
    pant: acc.pant || null,
    sol: acc.sol || null,
    mojdi: acc.mojdi || null,
    other_items: acc.other_items || acc.otherItems || null,
    product_name: bi.product?.productName || null,
    product_code: bi.product?.productCode || null,
    product_image: bi.product?.image || null
  };
}

function formatBooking(b) {
  if (!b) return null;
  return {
    id: b.id,
    bill_no: b.billNo,
    customer_name: b.customerName,
    phone_number: b.phoneNumber,
    village_address: b.villageAddress,
    pickup_date: b.pickupDate,
    return_date: b.returnDate,
    status: b.status,
    created_at: b.createdAt,
    items: (b.bookingItems || []).map(formatBookingItem)
  };
}

async function loadBillByToken(token) {
  if (!token) return null;

  const shareToken = await prisma.billShareToken.findUnique({
    where: { token }
  });

  if (!shareToken) {
    return { error: 'NOT_FOUND', message: 'Bill download link not found or invalid' };
  }

  if (new Date(shareToken.expiresAt) < new Date()) {
    return { error: 'EXPIRED', message: 'This bill download link has expired' };
  }

  const [settings, tenant] = await Promise.all([
    prisma.setting.findUnique({ where: { tenantId: shareToken.tenantId } }),
    prisma.tenant.findUnique({ where: { id: shareToken.tenantId }, select: { name: true, slug: true, authKey: true, users: { select: { authKey: true } } } })
  ]);

  const mergedSettings = {
    ...settings,
    company_name: settings?.companyName || tenant?.name || 'KapadKart Store'
  };

  let record = null;
  if (shareToken.type === 'sale') {
    const rawSale = await prisma.sale.findUnique({
      where: { id: shareToken.recordId, tenantId: shareToken.tenantId },
      include: {
        saleItems: {
          where: { tenantId: shareToken.tenantId, product: { tenantId: shareToken.tenantId } },
          include: { product: true }
        }
      }
    });
    if (!rawSale) {
      return { error: 'NOT_FOUND', message: 'Referenced sale bill record not found' };
    }
    for (const item of rawSale.saleItems) {
      if (item.product?.tenantId !== shareToken.tenantId) item.product = null;
    }
    record = formatSale(rawSale);
  } else {
    const rawBooking = await prisma.booking.findUnique({
      where: { id: shareToken.recordId, tenantId: shareToken.tenantId },
      include: {
        bookingItems: {
          where: { tenantId: shareToken.tenantId, product: { tenantId: shareToken.tenantId } },
          include: { product: true }
        }
      }
    });
    if (!rawBooking) {
      return { error: 'NOT_FOUND', message: 'Referenced booking bill record not found' };
    }
    for (const item of rawBooking.bookingItems) {
      if (item.product?.tenantId !== shareToken.tenantId) item.product = null;
    }
    record = formatBooking(rawBooking);
  }

  return {
    shareToken,
    imageOwners: new Set([tenant?.authKey, ...(tenant?.users || []).map(user => user.authKey)]),
    record,
    type: shareToken.type,
    settings: mergedSettings
  };
}

/**
 * GET /api/v1/public/bills/download/:token
 * Generates and streams PDF with invoice data and product images via Node.js PDFKit
 */
router.get('/bills/download/:token', async (req, res, next) => {
  try {
    const { token } = req.params;
    const result = await loadBillByToken(token);

    if (result?.error === 'NOT_FOUND') {
      return res.status(404).json({ status: 'error', message: result.message });
    }
    if (result?.error === 'EXPIRED') {
      return res.status(410).json({ status: 'error', message: result.message });
    }

    const { record, type, settings } = result;

    const safeCustomer = (record.customer_name || 'Customer').replace(/[^a-zA-Z0-9_-]/g, '_');
    const safeBillNo = (record.bill_no || 'Invoice').replace(/[^a-zA-Z0-9_-]/g, '_');
    const fileName = `${safeCustomer}_${safeBillNo}.pdf`;

    // Direct download by default across all mobile and desktop OS/browsers; supports ?inline=true for preview
    const isInline = req.query.inline === 'true' || req.query.view === 'true';
    const disposition = isInline ? 'inline' : 'attachment';

    await streamBillPdf({
      imageOwners: result.imageOwners,
      record,
      type,
      settings,
      token,
      fileName,
      disposition,
      res
    });
  } catch (error) {
    console.error('[PublicBillDownload] Error streaming PDF:', error);
    if (!res.headersSent) {
      next(error);
    }
  }
});

/**
 * GET /api/v1/public/bills/:token
 * Returns bill JSON data if needed
 */
router.get('/bills/:token', async (req, res, next) => {
  try {
    const { token } = req.params;
    const result = await loadBillByToken(token);

    if (result?.error === 'NOT_FOUND') {
      return res.status(404).json({ status: 'error', message: result.message });
    }
    if (result?.error === 'EXPIRED') {
      return res.status(410).json({ status: 'error', message: result.message });
    }

    res.status(200).json({
      status: 'success',
      data: {
        record: result.record,
        type: result.type,
        settings: result.type === 'booking' ? {
          company_name: result.settings.company_name,
          phone_number: result.settings.phoneNumber,
          logo_url: result.settings.logoUrl,
          address: result.settings.address
        } : result.settings,
        expires_at: result.shareToken.expiresAt
      }
    });
  } catch (error) {
    next(error);
  }
});

// ============================================================================
// PUBLIC PRODUCT SHARE, AVAILABILITY, CATALOG FILTERS & INQUIRY ENDPOINTS
// Strictly tenant-isolated. Never exposes purchase_price, logs, or booking PII.
// ============================================================================

async function resolvePublicTenant(tenantSlug) {
  const cleanSlug = String(tenantSlug || '').trim().toLowerCase();
  if (!cleanSlug) return null;

  const tenant = await prisma.tenant.findFirst({
    where: { slug: cleanSlug, status: 'active' },
    select: {
      id: true,
      slug: true,
      name: true,
      businessType: true,
      settings: {
        select: {
          companyName: true,
          logoUrl: true,
          phoneNumber: true,
          address: true,
          whatsappUrl: true,
          instagramLink: true,
          facebookUrl: true,
          billHeaderNote: true,
          currency: true
        }
      }
    }
  });
  return tenant;
}

function formatPublicShop(tenant) {
  const s = tenant.settings || {};
  return {
    slug: tenant.slug,
    name: s.companyName || tenant.name || 'KapadKart Store',
    business_type: tenant.businessType || 'SALES_AND_RENTAL',
    logo_url: s.logoUrl || '',
    phone_number: s.phoneNumber || '',
    address: s.address || '',
    whatsapp_url: s.whatsappUrl || '',
    instagram_link: s.instagramLink || '',
    facebook_url: s.facebookUrl || '',
    about_note: s.billHeaderNote || '',
    currency: s.currency || 'INR'
  };
}

function toIsoDateKey(d) {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function parseDateOnly(val) {
  if (!val || typeof val !== 'string') return null;
  const match = val.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const d = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return Number.isNaN(d.getTime()) ? null : d;
}

const publicInquirySchema = z.object({
  inquiry_type: z.enum(['rent', 'sell']),
  customer_name: z.string().trim().min(2, 'Please enter your name').max(60),
  phone_number: z
    .string()
    .trim()
    .transform((v) => v.replace(/\D/g, '').replace(/^0(?=\d{10}$)/, '').slice(-10))
    .refine((v) => /^[6-9]\d{9}$/.test(v), 'Please enter a valid 10-digit mobile number'),
  address: z.string().trim().min(2, 'Please enter your address or village').max(200),
  pickup_date: z.string().optional().nullable(),
  return_date: z.string().optional().nullable(),
  quantity: z.coerce.number().int().min(1).max(99).default(1),
  notes: z.string().trim().max(400).optional().nullable()
});

/**
 * GET /api/v1/public/products/:tenantSlug/catalog
 * Filterable same-shop catalog sorted by latest collection first (createdAt DESC).
 */
router.get('/products/:tenantSlug/catalog', async (req, res, next) => {
  try {
    const tenant = await resolvePublicTenant(req.params.tenantSlug);
    if (!tenant) {
      return res.status(404).json({ status: 'error', message: 'Shop not found' });
    }

    const { where, baseWhere, page, limit, skip, mode, orderBy } = catalogQuery(tenant, req.query);
    const [total, rows, facets] = await Promise.all([
      prisma.product.count({ where }),
      prisma.product.findMany({
        where,
        select: PUBLIC_PRODUCT_CARD_SELECT,
        orderBy,
        skip,
        take: limit
      }),
      prisma.product.findMany({
        where: baseWhere,
        select: { category: true, brand: true, color: true, size: true, gender: true, status: true }
      })
    ]);

    const collectUnique = (key) => {
      const seen = new Set();
      for (const f of facets) {
        const val = String(f[key] || '').trim();
        if (val) seen.add(val);
      }
      return Array.from(seen).sort((a, b) => a.localeCompare(b));
    };

    res.status(200).json({
      status: 'success',
      data: {
        items: rows.map((p) => formatPublicProduct(p, tenant.businessType, { requested: mode })).filter(Boolean),
        pagination: {
          page,
          limit,
          total,
          total_pages: Math.ceil(total / limit) || 1
        },
        filters: {
          categories: collectUnique('category'),
          brands: collectUnique('brand'),
          colors: collectUnique('color'),
          sizes: collectUnique('size'),
          genders: collectUnique('gender'),
          statuses: collectUnique('status')
        }
      }
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/v1/public/products/:tenantSlug/:productCode
 * Public product share view with shop profile, social links, and same-tenant recommendations.
 */
router.get('/products/:tenantSlug/:productCode', async (req, res, next) => {
  try {
    const tenant = await resolvePublicTenant(req.params.tenantSlug);
    if (!tenant) {
      return res.status(404).json({ status: 'error', message: 'Shop not found' });
    }

    const code = String(req.params.productCode || '').trim();
    const requested = purpose(req.query.availability_type);
    const product = await prisma.product.findFirst({
      where: {
        ...publicWhere(tenant.id, tenant.businessType, requested),
        productCode: { equals: code, mode: 'insensitive' }
      },
      select: {
        ...PUBLIC_PRODUCT_CARD_SELECT,
        description: true,
        totalQuantity: true,
        damagedQuantity: true
      }
    });

    if (!product) {
      return res.status(404).json({ status: 'error', message: 'Product not found' });
    }

    const recommendations = await getSameTenantRecommendations({
      tenantId: tenant.id,
      businessType: tenant.businessType,
      product,
      refMode: publicMode(product, tenant.businessType, requested),
      limit: 8
    });

    const formatted = formatPublicProduct(product, tenant.businessType, { includeDetails: true, requested });
    const sellableQty = Math.max(0, Number(product.totalQuantity || 0) - Number(product.damagedQuantity || 0));
    formatted.available_modes = ['rent', 'sell'].filter(value => publicMode(product, tenant.businessType, value));
    if (formatted.availability_type === 'sell') formatted.remaining_quantity = sellableQty;

    res.status(200).json({
      status: 'success',
      data: {
        shop: formatPublicShop(tenant),
        product: formatted,
        recommendations
      }
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/v1/public/products/:tenantSlug/:productCode/availability
 * Returns exact remaining quantity per day across requested date range (default next 90 days).
 * Zero booking customer PII is ever returned.
 */
router.get('/products/:tenantSlug/:productCode/availability', async (req, res, next) => {
  try {
    const tenant = await resolvePublicTenant(req.params.tenantSlug);
    if (!tenant) {
      return res.status(404).json({ status: 'error', message: 'Shop not found' });
    }

    const code = String(req.params.productCode || '').trim();
    const requested = 'rent';
    const product = await prisma.product.findFirst({
      where: {
        ...publicWhere(tenant.id, tenant.businessType, requested),
        productCode: { equals: code, mode: 'insensitive' }
      },
      select: {
        id: true,
        totalQuantity: true,
        damagedQuantity: true
      }
    });

    if (!product) {
      return res.status(404).json({ status: 'error', message: 'Product not found' });
    }

    const now = new Date();
    const defaultFrom = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const defaultTo = new Date(defaultFrom.getTime() + 89 * 86400000);

    const fromDate = parseDateOnly(req.query.from) || defaultFrom;
    const requestedTo = parseDateOnly(req.query.to) || defaultTo;
    const maxTo = new Date(fromDate.getTime() + 120 * 86400000);
    const toDate = requestedTo > maxTo ? maxTo : requestedTo;

    const maxQuantity = Math.max(0, Number(product.totalQuantity || 0) - Number(product.damagedQuantity || 0));

    const bookingItems = await prisma.bookingItem.findMany({
      where: {
        tenantId: tenant.id,
        productId: product.id,
        isActive: true,
        booking: { tenantId: tenant.id, status: { notIn: ['cancelled', 'returned', 'completed'] } },
        blockStart: { lte: toDate },
        blockEnd: { gte: fromDate }
      },
      select: {
        quantity: true,
        returns: { where: { tenantId: tenant.id }, select: { returnedQuantity: true } },
        blockStart: true,
        blockEnd: true
      }
    });

    // Aggregate booked quantity per day in a single Map pass
    const bookedByDay = new Map();
    for (const bi of bookingItems) {
      const start = new Date(bi.blockStart);
      const end = new Date(bi.blockEnd);
      const qty = outstanding(bi);
      if (qty <= 0) continue;

      const cur = new Date(Math.max(fromDate.getTime(), Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate())));
      const last = new Date(Math.min(toDate.getTime(), Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate())));
      while (cur <= last) {
        const key = toIsoDateKey(cur);
        bookedByDay.set(key, (bookedByDay.get(key) || 0) + qty);
        cur.setUTCDate(cur.getUTCDate() + 1);
      }
    }

    const dailyAvailability = {};
    const unavailableDates = [];
    const cursor = new Date(fromDate.getTime());
    while (cursor <= toDate) {
      const key = toIsoDateKey(cursor);
      const remaining = Math.max(0, maxQuantity - (bookedByDay.get(key) || 0));
      dailyAvailability[key] = remaining;
      if (remaining <= 0) unavailableDates.push(key);
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }

    res.status(200).json({
      status: 'success',
      data: {
        from: toIsoDateKey(fromDate),
        to: toIsoDateKey(toDate),
        max_quantity: maxQuantity,
        daily_availability: dailyAvailability,
        unavailable_dates: unavailableDates
      }
    });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/v1/public/products/:tenantSlug/:productCode/inquiries
 * Validates and persists a customer product inquiry into app.product_inquiries.
 */
router.post('/products/:tenantSlug/:productCode/inquiries', async (req, res, next) => {
  try {
    const tenant = await resolvePublicTenant(req.params.tenantSlug);
    if (!tenant) {
      return res.status(404).json({ status: 'error', message: 'Shop not found' });
    }

    const code = String(req.params.productCode || '').trim();
    const requested = purpose(req.body?.inquiry_type);
    const product = await prisma.product.findFirst({
      where: {
        ...publicWhere(tenant.id, tenant.businessType, requested),
        productCode: { equals: code, mode: 'insensitive' }
      },
      select: {
        id: true,
        productName: true,
        productCode: true,
        availabilityType: true,
        salePrice: true
      }
    });

    if (!product) {
      return res.status(404).json({ status: 'error', message: 'Product not found' });
    }

    const parsed = publicInquirySchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({
        status: 'error',
        message: parsed.error.issues[0]?.message || 'Invalid inquiry details'
      });
    }

    const data = parsed.data;
    const mode = publicMode(product, tenant.businessType, requested);
    if (mode === 'rent' && data.inquiry_type !== 'rent') {
      return res.status(400).json({ status: 'error', message: 'This product is available for rent only.' });
    }
    if (mode === 'sell' && data.inquiry_type !== 'sell') {
      return res.status(400).json({ status: 'error', message: 'This product is available for sale only.' });
    }

    let pickupDate = null;
    let returnDate = null;
    if (data.inquiry_type === 'rent') {
      pickupDate = parseDateOnly(data.pickup_date || '');
      returnDate = parseDateOnly(data.return_date || '');
      if (!pickupDate || !returnDate) {
        return res.status(400).json({
          status: 'error',
          message: 'Please select both pickup date and return date.'
        });
      }
      if (returnDate < pickupDate) {
        return res.status(400).json({
          status: 'error',
          message: 'Return date must be on or after pickup date.'
        });
      }
    }

    const inquiry = await prisma.productInquiry.create({
      data: {
        tenantId: tenant.id,
        productId: product.id,
        productCode: product.productCode,
        productName: product.productName,
        inquiryType: data.inquiry_type,
        customerName: data.customer_name,
        phoneNumber: data.phone_number,
        address: data.address,
        pickupDate,
        returnDate,
        quantity: data.quantity,
        notes: data.notes || null,
        status: 'new'
      },
      select: {
        id: true,
        createdAt: true
      }
    });

    res.status(201).json({
      status: 'success',
      data: {
        id: inquiry.id,
        reference_id: inquiry.id.slice(0, 8).toUpperCase(),
        created_at: inquiry.createdAt
      }
    });
  } catch (error) {
    next(error);
  }
});

export default router;
