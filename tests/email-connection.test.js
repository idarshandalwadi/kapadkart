import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import app from '../src/app.js';
import { closeDatabasePool } from '../src/config/db.js';
import { disconnectPrisma } from '../src/config/prisma.js';
import { ensureTestTenant } from './testTenantHelper.js';

describe('Email SMTP connection endpoint', () => {
  let server;
  let baseUrl;
  let adminToken = '';

  before(async () => {
    await ensureTestTenant();
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const address = server.address();
        baseUrl = `http://127.0.0.1:${address.port}`;
        resolve();
      });
    });

    const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@kapadkart.com', password: 'Admin123' })
    });
    const loginBody = await loginRes.json();
    adminToken = loginBody.token;
  });

  after(async () => {
    await Promise.allSettled([
      closeDatabasePool(),
      disconnectPrisma()
    ]);
    await new Promise((resolve) => {
      server.close(resolve);
    });
  });

  it('rejects unauthenticated GET and POST', async () => {
    const getRes = await fetch(`${baseUrl}/api/v1/emails/test-connection`);
    const postRes = await fetch(`${baseUrl}/api/v1/emails/test-connection`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ smtpConfig: null })
    });

    assert.equal(getRes.status, 401);
    assert.equal(postRes.status, 401);
  });

  it('accepts authenticated GET and POST instead of returning 404', async () => {
    const headers = {
      Authorization: `Bearer ${adminToken}`,
      'Content-Type': 'application/json'
    };

    const getRes = await fetch(`${baseUrl}/api/v1/emails/test-connection`, { headers });
    const postRes = await fetch(`${baseUrl}/api/v1/emails/test-connection`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ smtpConfig: null })
    });

    const getBody = await getRes.json();
    const postBody = await postRes.json();

    assert.notEqual(getRes.status, 404, getBody.message);
    assert.notEqual(postRes.status, 404, postBody.message);
    assert.notEqual(getRes.status, 502, getBody.message);
    assert.notEqual(postRes.status, 502, postBody.message);
    assert.ok([200, 400].includes(getRes.status), `GET status ${getRes.status}: ${getBody.message}`);
    assert.ok([200, 400].includes(postRes.status), `POST status ${postRes.status}: ${postBody.message}`);
    assert.equal(typeof getBody.data?.connected, 'boolean');
    assert.equal(typeof postBody.data?.connected, 'boolean');
  });
});
