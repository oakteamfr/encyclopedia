// Media storage: MinIO / any S3-compatible service, with a local-disk fallback.
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { S3Client, GetObjectCommand, DeleteObjectCommand, HeadBucketCommand, CreateBucketCommand } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { DATA_DIR } from './db.js';

const S3_ENDPOINT = process.env.S3_ENDPOINT || '';
const S3_BUCKET = process.env.S3_BUCKET || 'encyclopedia';
const S3_PREFIX = (process.env.S3_PREFIX || '').replace(/^\/+|\/+$/g, '');

export const driver = S3_ENDPOINT ? 's3' : 'local';
const LOCAL_DIR = path.join(DATA_DIR, 'media');

let s3 = null;
if (driver === 's3') {
  s3 = new S3Client({
    endpoint: S3_ENDPOINT,
    region: process.env.S3_REGION || 'us-east-1',
    forcePathStyle: (process.env.S3_FORCE_PATH_STYLE || 'true') !== 'false',
    credentials: { accessKeyId: process.env.S3_ACCESS_KEY || '', secretAccessKey: process.env.S3_SECRET_KEY || '' },
  });
} else {
  fs.mkdirSync(LOCAL_DIR, { recursive: true });
}

const fullKey = (key) => (S3_PREFIX ? `${S3_PREFIX}/${key}` : key);
const localPath = (key) => {
  const p = path.resolve(LOCAL_DIR, key);
  if (!p.startsWith(path.resolve(LOCAL_DIR) + path.sep)) throw new Error('Invalid key');
  return p;
};

export let storageStatus = { driver, ok: driver === 'local', message: driver === 'local' ? `Local disk (${LOCAL_DIR})` : 'Not checked yet', bucket: driver === 's3' ? S3_BUCKET : null, endpoint: S3_ENDPOINT || null };

export async function initStorage() {
  if (driver === 'local') return storageStatus;
  try {
    try {
      await s3.send(new HeadBucketCommand({ Bucket: S3_BUCKET }));
    } catch (e) {
      if (e?.$metadata?.httpStatusCode === 404 || e?.name === 'NotFound' || e?.name === 'NoSuchBucket') {
        await s3.send(new CreateBucketCommand({ Bucket: S3_BUCKET }));
        console.log(`[storage] Bucket "${S3_BUCKET}" created`);
      } else throw e;
    }
    storageStatus = { ...storageStatus, ok: true, message: `MinIO / S3 bucket "${S3_BUCKET}" at ${S3_ENDPOINT}` };
  } catch (e) {
    storageStatus = { ...storageStatus, ok: false, message: `Cannot reach MinIO / S3: ${e.name || ''} ${e.message || e}` };
    console.error('[storage]', storageStatus.message);
  }
  return storageStatus;
}

/** Store a file from a local temp path. */
export async function putFile(key, srcPath, mime) {
  if (driver === 's3') {
    const up = new Upload({
      client: s3,
      params: { Bucket: S3_BUCKET, Key: fullKey(key), Body: fs.createReadStream(srcPath), ContentType: mime || 'application/octet-stream' },
      partSize: 16 * 1024 * 1024, queueSize: 4,
    });
    await up.done();
  } else {
    const dest = localPath(key);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    try { fs.renameSync(srcPath, dest); return; } catch { /* cross-device: copy */ }
    await pipeline(fs.createReadStream(srcPath), fs.createWriteStream(dest));
  }
}

/** Store a buffer (used for small generated files). */
export async function putBuffer(key, buf, mime) {
  if (driver === 's3') {
    const up = new Upload({ client: s3, params: { Bucket: S3_BUCKET, Key: fullKey(key), Body: buf, ContentType: mime } });
    await up.done();
  } else {
    const dest = localPath(key);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, buf);
  }
}

function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header || '');
  if (!m) return null;
  let start = m[1] === '' ? null : Number(m[1]);
  let end = m[2] === '' ? null : Number(m[2]);
  if (start === null) { start = Math.max(0, size - end); end = size - 1; }
  else if (end === null || end >= size) end = size - 1;
  if (start > end || start >= size) return 'invalid';
  return { start, end };
}

/** Returns { status, headers, stream } — supports HTTP Range for video seeking. */
export async function getObject(key, rangeHeader, knownSize) {
  if (driver === 's3') {
    const params = { Bucket: S3_BUCKET, Key: fullKey(key) };
    if (rangeHeader && /^bytes=/.test(rangeHeader)) params.Range = rangeHeader;
    const r = await s3.send(new GetObjectCommand(params));
    const headers = { 'Accept-Ranges': 'bytes' };
    if (r.ContentLength != null) headers['Content-Length'] = String(r.ContentLength);
    if (r.ContentRange) headers['Content-Range'] = r.ContentRange;
    return { status: r.ContentRange ? 206 : 200, headers, stream: r.Body };
  }
  const p = localPath(key);
  const size = knownSize ?? fs.statSync(p).size;
  const range = rangeHeader ? parseRange(rangeHeader, size) : null;
  if (range === 'invalid') return { status: 416, headers: { 'Content-Range': `bytes */${size}` }, stream: null };
  if (range) {
    return {
      status: 206,
      headers: { 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${range.start}-${range.end}/${size}`, 'Content-Length': String(range.end - range.start + 1) },
      stream: fs.createReadStream(p, { start: range.start, end: range.end }),
    };
  }
  return { status: 200, headers: { 'Accept-Ranges': 'bytes', 'Content-Length': String(size) }, stream: fs.createReadStream(p) };
}

export async function removeObject(key) {
  try {
    if (driver === 's3') await s3.send(new DeleteObjectCommand({ Bucket: S3_BUCKET, Key: fullKey(key) }));
    else fs.rmSync(localPath(key), { force: true });
  } catch (e) { console.error('[storage] delete failed', key, e.message); }
}
