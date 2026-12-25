import { referenceKey } from './storageKey.js';
import path from 'node:path';
import { realpath, open, lstat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import sharp from 'sharp';
import { detectImageFormat } from '../image/imageCompressionService.js';

const MAX_BYTES = 5 * 1024 * 1024;

async function localStream(provider, key, signal) {
  const root = await realpath(provider.uploadDir);
  const file = path.join(root, key);
  const canonical = await realpath(file);
  // Reject symlinks and directory junctions, including links within the root.
  if (path.relative(root, canonical) !== path.normalize(key)) return null;
  const before = await lstat(file);
  if (!before.isFile() || before.size > MAX_BYTES || before.nlink !== 1) return null;
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const current = await handle.stat();
    if (current.isFile() && current.dev === before.dev && current.ino === before.ino &&
        current.nlink === 1 && path.relative(root, await realpath(file)) === path.normalize(key)) {
      return handle.createReadStream({ signal });
    }
  } catch (error) {
    await handle.close();
    throw error;
  }
  await handle.close();
  return null;
}

async function readBounded(provider, key) {
  const signal = AbortSignal.timeout(4000);
  let stream;
  if (provider.name === 'local') {
    stream = await localStream(provider, key, signal);
  } else if (['s3', 'r2'].includes(provider.name) && provider.bucket) {
    const result = await provider.client.send(
      new GetObjectCommand({ Bucket: provider.bucket, Key: key }),
      { abortSignal: signal }
    );
    stream = result.Body;
    if (result.ContentLength > MAX_BYTES) {
      stream?.destroy();
      return null;
    }
  }
  if (!stream) return null;
  const abort = () => stream.destroy();
  signal.addEventListener('abort', abort, { once: true });
  try {
    let size = 0;
    const chunks = [];
    signal.throwIfAborted();
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > MAX_BYTES) return null;
      chunks.push(chunk);
    }
    signal.throwIfAborted();
    return Buffer.concat(chunks);
  } finally {
    signal.removeEventListener('abort', abort);
    stream.destroy();
  }
}

export async function readInvoiceImage(storage, reference, owners) {
  try {
    const key = referenceKey(storage.provider, reference);
    const owner = key?.split('/')[1];
    if (!owner || !owners?.has(owner) || !storage.ownedKey(key, owner)) return null;
    const bytes = await readBounded(storage.provider, key);
    if (!bytes || !detectImageFormat(bytes)) return null;
    return await sharp(bytes, { limitInputPixels: 16000000, failOn: 'warning' })
      .rotate().resize(800, 800, { fit: 'inside', withoutEnlargement: true })
      .png().toBuffer();
  } catch {
    // Images are optional. Never log customer URLs, paths or SDK errors.
    return null;
  }
}
