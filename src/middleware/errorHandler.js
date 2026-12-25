import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';

/**
 * 404 handler for unknown routes.
 */
export function notFoundHandler(req, res) {
  res.status(404).json({
    status: 'error',
    message: `Resource not found: ${req.method} ${req.originalUrl}`
  });
}

/**
 * Centralized error handler.
 * Prevents stack trace and internal error disclosure in production.
 */
export function errorHandler(err, req, res, _next) { // eslint-disable-line no-unused-vars
  if (err.code === 'LIMIT_FILE_SIZE') {
    return res.status(400).json({
      status: 'error',
      success: false,
      code: 'LIMIT_FILE_SIZE',
      message: 'Image size exceeds the maximum limit of 10MB. Please upload an image under 10MB.'
    });
  }

  // Intercept Prisma Client Known Request Errors
  if (err.code === 'P2002') {
    const target = Array.isArray(err.meta?.target)
      ? err.meta.target.join(',')
      : String(err.meta?.target || '');
    const errMessage = String(err.message || '');

    // 1. Tenant + Product Code duplicate
    if (
      target.includes('product_code') ||
      target.includes('products_tenant_id_product_code_key') ||
      /product.*code/i.test(errMessage)
    ) {
      return res.status(409).json({
        status: 'error',
        success: false,
        code: 'DUPLICATE_PRODUCT_CODE',
        message: 'Product code already exists in your shop. Please enter a different product code.',
        fieldErrors: {
          product_code: 'Product code already exists in your shop. Please enter a different product code.'
        }
      });
    }

    // 1b. Tenant + Barcode duplicate
    if (
      target.includes('barcode') ||
      target.includes('products_tenant_id_barcode_key') ||
      /barcode/i.test(errMessage)
    ) {
      return res.status(409).json({
        status: 'error',
        success: false,
        code: 'DUPLICATE_BARCODE',
        message: 'This barcode is already assigned to another product in your shop.',
        fieldErrors: {
          barcode: 'This barcode is already assigned to another product in your shop.'
        }
      });
    }

    // 2. Tenant Slug duplicate
    if (
      target.includes('slug') ||
      target.includes('tenants_slug_key') ||
      /slug/i.test(errMessage)
    ) {
      return res.status(409).json({
        status: 'error',
        success: false,
        code: 'DUPLICATE_SLUG',
        message: 'This shop URL slug is already taken. Please enter a different slug.',
        fieldErrors: {
          slug: 'This shop URL slug is already taken. Please enter a different slug.'
        }
      });
    }

    // 3. User email duplicate
    if (
      target.includes('email') ||
      target.includes('users_tenant_id_email_key') ||
      /email/i.test(errMessage)
    ) {
      return res.status(409).json({
        status: 'error',
        success: false,
        code: 'DUPLICATE_EMAIL',
        message: 'This email address is already registered.',
        fieldErrors: {
          email: 'This email address is already registered.'
        }
      });
    }

    // 4. Category/Brand duplicate
    if (
      target.includes('name') ||
      target.includes('brands_tenant_id_name_key') ||
      target.includes('categories_tenant_id_name_key')
    ) {
      return res.status(409).json({
        status: 'error',
        success: false,
        code: 'DUPLICATE_NAME',
        message: 'An item with this name already exists in your shop.',
        fieldErrors: {
          name: 'An item with this name already exists in your shop.'
        }
      });
    }

    // Fallback conflict
    return res.status(409).json({
      status: 'error',
      success: false,
      code: 'CONFLICT',
      message: 'A record with this identifier already exists.'
    });
  }

  if (err.code === 'P2025') {
    return res.status(404).json({
      status: 'error',
      success: false,
      code: 'NOT_FOUND',
      message: 'The requested record was not found.'
    });
  }

  // Foreign key / related record constraint
  if (err.code === 'P2003') {
    return res.status(409).json({
      status: 'error',
      success: false,
      code: 'RELATED_RECORD_EXISTS',
      message: 'This action cannot be completed because this record is linked to other data.'
    });
  }

  // Database schema mismatch (missing table/column) or connectivity failure — never leak ORM/SQL details to clients
  const isSchemaError = err.code === 'P2021' || err.code === 'P2022';
  const isDbConnectionError =
    err.code === 'P1001' ||
    err.code === 'P1002' ||
    err.code === 'P1008' ||
    err.code === 'ECONNREFUSED' ||
    err.name === 'PrismaClientInitializationError';
  const isPrismaInternalError =
    isSchemaError ||
    isDbConnectionError ||
    err.name === 'PrismaClientValidationError' ||
    err.name === 'PrismaClientKnownRequestError' ||
    err.name === 'PrismaClientUnknownRequestError' ||
    err.name === 'PrismaClientRustPanicError';

  if (isSchemaError || isDbConnectionError) {
    logger.error(isSchemaError ? 'Database schema mismatch' : 'Database connection failure', {
      code: err.code || err.name,
      meta: err.meta,
      error: err.message,
      url: req.originalUrl,
      method: req.method
    });

    return res.status(503).json({
      status: 'error',
      success: false,
      code: isSchemaError ? 'DATABASE_SCHEMA_ERROR' : 'DATABASE_UNAVAILABLE',
      message: 'Service is temporarily unavailable. Please try again in a moment or contact support.'
    });
  }

  const rawStatus = err.status || err.statusCode;
  const status = Number.isInteger(rawStatus) && rawStatus >= 400 ? rawStatus : 500;

  logger.error('Unhandled error occurred', {
    code: err.code || err.name,
    error: err.message,
    status,
    url: req.originalUrl,
    method: req.method,
    stack: env.NODE_ENV === 'development' ? err.stack : undefined
  });

  // Never expose raw internal, ORM, or SQL error messages to API clients
  const looksInternal =
    isPrismaInternalError ||
    /prisma|invocation:|does not exist in the current database|\bSELECT\b|\bINSERT\b|\bUPDATE\b|\bDELETE\b|ECONNREFUSED/i.test(
      String(err.message || '')
    );

  const safeMessage =
    status >= 500 || looksInternal
      ? 'Something went wrong on our server. Please try again later.'
      : err.message || 'Request could not be completed.';

  const response = {
    status: 'error',
    success: false,
    code:
      status >= 500 && !err.code
        ? 'INTERNAL_ERROR'
        : isPrismaInternalError
          ? 'INTERNAL_ERROR'
          : err.code || (status === 404 ? 'NOT_FOUND' : status === 403 ? 'FORBIDDEN' : status === 409 ? 'CONFLICT' : status === 400 ? 'BAD_REQUEST' : 'INTERNAL_ERROR'),
    message: safeMessage
  };

  if (err.fieldErrors && status < 500) {
    response.fieldErrors = err.fieldErrors;
  }

  // Include validation details only for 4xx client errors (never for 5xx/internal crashes)
  if ((err.errors || err.details) && status < 500 && !looksInternal) {
    response.details = err.errors || err.details;
  }

  res.status(status).json(response);
}
