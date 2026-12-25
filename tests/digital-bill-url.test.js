import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDigitalBillUrl,
  resolveDigitalBillBaseUrl
} from '../src/services/pdf/billPdfService.js';

describe('digital bill footer URL', () => {
  it('builds a single shop download URL instead of the CORS allowlist', () => {
    const base = resolveDigitalBillBaseUrl();
    const url = buildDigitalBillUrl('abc123');

    assert.equal(base.includes(','), false);
    assert.notEqual(base, process.env.FRONTEND_ORIGIN);
    assert.equal(url, `${base}/api/v1/public/bills/download/abc123`);
    assert.match(url, /^https?:\/\/[^/]+\/api\/v1\/public\/bills\/download\/abc123$/);
  });

  it('returns null when there is no share token', () => {
    assert.equal(buildDigitalBillUrl(''), null);
    assert.equal(buildDigitalBillUrl(null), null);
  });
});
