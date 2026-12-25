import { createHash } from 'node:crypto';
import path from 'path';
import dotenv from 'dotenv';
import { z } from 'zod';

// Load environment files with fallback order: .env.local -> .env
const cwd = process.cwd();
const envPaths = [
  path.resolve(cwd, '.env.local'),
  path.resolve(cwd, '.env'),
  path.resolve(cwd, '../.env.local'),
  path.resolve(cwd, '../.env')
];

for (const envPath of envPaths) {
  dotenv.config({ path: envPath });
}

// Reject the retired source default and both old example values without
// retaining any of them as usable signing keys.
const retiredJwtFingerprints = new Set([
  '5926af0249942fe6851a4e93697cdeb025003769814c3cc9952e012389ab773f',
  '2a07c9dffa8b0bb51e6a6e21189753daffa6b3e8d45d68ecea90461ad338b4ce',
  '54fdb3153e08f9b509efcc482cb0e6d9a5f3553b10e3476185efaebd4ce9ed8f'
]);

const jwtSecret = z.string().refine(value => {
  if (value !== value.trim() || Buffer.byteLength(value, 'utf8') < 32) return false;
  if (/^(?:change[-_ ]?me|replace[-_ ]?me|your[-_ ](?:jwt|secret)|placeholder|example[-_ ])/i.test(value)) return false;
  if (new Set(value).size === 1) return false;
  return !retiredJwtFingerprints.has(createHash('sha256').update(value).digest('hex'));
}, 'Set JWT_SECRET to an independently generated secret of at least 32 bytes.');

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  FRONTEND_ORIGIN: z.string().default('http://localhost:5173'),
  // Public shop app origin for email links and Digital Bill footer URLs.
  // No trailing slash. Leave unset so local API requests use
  // http://localhost:5173 and live requests use https://kapadkart.pages.dev.
  SHOP_APP_URL: z.string().optional(),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),

  // Local PostgreSQL. The API connects with these values.
  // DATABASE_URL in .env is read by the Prisma CLI and must point at the same database.
  LOCAL_DB_HOST: z.string().default('localhost'),
  LOCAL_DB_PORT: z.coerce.number().int().positive().default(5432),
  LOCAL_DB_USER: z.string().default('postgres'),
  LOCAL_DB_PASSWORD: z.string().optional(),
  LOCAL_DB_NAME: z.string().default('kapadkart'),

  // JWT Cryptographic Authentication Configuration
  JWT_SECRET: jwtSecret,
  JWT_EXPIRES_IN: z.string().default('24h'),
  JWT_ADMIN_EXPIRES_IN: z.string().default('8h'),

  // Cookie Security & Cross-Domain Scoping (Cloudflare Pages + API host)
  COOKIE_DOMAIN: z.string().optional(),
  COOKIE_SAME_SITE: z.enum(['lax', 'none', 'strict']).optional(),

  // Files. Image bytes go to R2 when STORAGE_PROVIDER=r2. Databases store the URL only.
  STORAGE_PROVIDER: z.enum(['local', 's3', 'r2']).default('local'),
  R2_ACCOUNT_ID: z.string().optional(),
  R2_ACCESS_KEY_ID: z.string().optional(),
  R2_SECRET_ACCESS_KEY: z.string().optional(),
  R2_BUCKET_NAME: z.string().optional(),
  R2_PUBLIC_URL: z.string().optional(),

  // SMTP Email Configuration (Nodemailer / Gmail)
  SMTP_HOST: z.string().default('smtp.gmail.com'),
  SMTP_PORT: z.coerce.number().int().positive().default(587),
  SMTP_SECURE: z.preprocess((val) => val === true || val === 'true', z.boolean()).default(false),
  SMTP_USER: z.string().default(''),
  SMTP_PASS: z.string().default(''),
  SMTP_FROM: z.string().default('KapadKart Support <support@kapadkart.com>')
}).superRefine((data, ctx) => {
  if (data.STORAGE_PROVIDER !== 'r2') return;

  const required = [
    'R2_ACCOUNT_ID',
    'R2_ACCESS_KEY_ID',
    'R2_SECRET_ACCESS_KEY',
    'R2_BUCKET_NAME',
    'R2_PUBLIC_URL'
  ];

  for (const key of required) {
    if (!data[key] || !String(data[key]).trim()) {
      ctx.addIssue({
        code: 'custom',
        path: [key],
        message: `${key} is required when STORAGE_PROVIDER=r2`
      });
    }
  }
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error('Invalid backend environment configuration:');
  for (const issue of parsed.error.issues) {
    // Only report field names and safe guidance, never configuration values.
    const field = issue.path.join('.');
    console.error(field === 'JWT_SECRET'
      ? 'JWT_SECRET is required. Supply a private random secret of at least 32 bytes.'
      : field + ' is missing or invalid.');
  }
  process.exit(1);
}

const env = parsed.data;

// Parse allowed origins array (trim whitespace, eliminate empty strings)
const allowedOrigins = env.FRONTEND_ORIGIN
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

export { env, allowedOrigins };
