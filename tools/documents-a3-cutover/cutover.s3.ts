// A3-6 copy job — the S3 adapter of ObjectPort: three buckets, each reached with ITS OWN service's
// principal, so the job needs no cross-bucket grant (A3 D-4: each service's IAM reaches only its
// own bucket):
//   ats        S3_RESUME_BUCKET      AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY (the ATS principal)
//   documents  DOCUMENTS_BUCKET      DOCUMENTS_AWS_ACCESS_KEY_ID / DOCUMENTS_AWS_SECRET_ACCESS_KEY
//   sign       SIGN_ARTIFACT_BUCKET  SIGN_ARTIFACT_AWS_ACCESS_KEY_ID / SIGN_ARTIFACT_AWS_SECRET_ACCESS_KEY
// A key pair is "both or neither"; neither = the SDK default credential chain. Bytes are read with
// one principal and written with another, through this process. Writes send ChecksumSHA256 (S3
// verifies the bytes) and no explicit encryption (each bucket's default SSE-KMS key applies).
// Values are never printed.

import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';

import { type BucketRole, CutoverRefusal, type ObjectHead, type ObjectPort, SOURCE_METADATA_KEY } from './cutover.lib.js';

export interface BucketConfig {
  bucket: string;
  region: string;
  endpoint: string | null;
  credentials: { accessKeyId: string; secretAccessKey: string } | null;
}

function val(env: Record<string, string | undefined>, name: string): string | null {
  const v = env[name]?.trim();
  return v === undefined || v === '' ? null : v;
}

function pair(env: Record<string, string | undefined>, id: string, secret: string): BucketConfig['credentials'] {
  const a = val(env, id);
  const b = val(env, secret);
  if ((a === null) !== (b === null)) throw new CutoverRefusal('BAD_ENV', `${id} and ${secret} must be set together`);
  return a !== null && b !== null ? { accessKeyId: a, secretAccessKey: b } : null;
}

/** The three bucket settings, or a refusal naming the first missing bucket variable (never a value). */
export function loadBucketConfigs(env: Record<string, string | undefined>): Record<BucketRole, BucketConfig> {
  const region = val(env, 'AWS_REGION') ?? 'us-east-1';
  const need = (name: string): string => {
    const v = val(env, name);
    if (v === null) throw new CutoverRefusal('BAD_ENV', `${name} is not set`);
    return v;
  };
  return {
    ats: { bucket: need('S3_RESUME_BUCKET'), region, endpoint: val(env, 'S3_ENDPOINT'), credentials: pair(env, 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY') },
    documents: { bucket: need('DOCUMENTS_BUCKET'), region, endpoint: val(env, 'S3_ENDPOINT'), credentials: pair(env, 'DOCUMENTS_AWS_ACCESS_KEY_ID', 'DOCUMENTS_AWS_SECRET_ACCESS_KEY') },
    sign: {
      bucket: need('SIGN_ARTIFACT_BUCKET'),
      region: val(env, 'SIGN_ARTIFACT_AWS_REGION') ?? region,
      endpoint: val(env, 'SIGN_ARTIFACT_S3_ENDPOINT'),
      credentials: pair(env, 'SIGN_ARTIFACT_AWS_ACCESS_KEY_ID', 'SIGN_ARTIFACT_AWS_SECRET_ACCESS_KEY'),
    },
  };
}

const MAX_OBJECT_BYTES = 100 * 1024 * 1024;

// A principal without s3:ListBucket gets 403 (not 404) for a missing key. Both read as "absent",
// which is fail-safe everywhere this port is used: a destination read as absent is re-written with
// the same bytes (a new version), a source read as absent is reported as a failure, a copy read as
// absent blocks the delete of its original. Writes never map an error.
function notFound(e: unknown): boolean {
  const x = e as { name?: string; $metadata?: { httpStatusCode?: number } };
  const code = x?.$metadata?.httpStatusCode;
  return x?.name === 'NoSuchKey' || x?.name === 'NotFound' || code === 404 || code === 403;
}

function b64ToHex(b64: string | undefined): string | null {
  // A multipart composite checksum ends in -<parts>; it is not the object's SHA-256.
  if (b64 === undefined || b64.includes('-')) return null;
  return Buffer.from(b64, 'base64').toString('hex');
}

export class S3ObjectPort implements ObjectPort {
  private readonly clients = new Map<BucketRole, S3Client>();

  constructor(private readonly config: Record<BucketRole, BucketConfig>) {}

  private client(role: BucketRole): S3Client {
    const existing = this.clients.get(role);
    if (existing !== undefined) return existing;
    const c = this.config[role];
    const client = new S3Client({
      region: c.region,
      forcePathStyle: c.endpoint !== null,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      maxAttempts: 3,
      ...(c.endpoint !== null ? { endpoint: c.endpoint } : {}),
      ...(c.credentials !== null ? { credentials: c.credentials } : {}),
    });
    this.clients.set(role, client);
    return client;
  }

  async head(role: BucketRole, key: string): Promise<ObjectHead | null> {
    try {
      const r = await this.client(role).send(new HeadObjectCommand({ Bucket: this.config[role].bucket, Key: key, ChecksumMode: 'ENABLED' }));
      return { sha256: b64ToHex(r.ChecksumSHA256), source: r.Metadata?.[SOURCE_METADATA_KEY] ?? null };
    } catch (e) {
      if (notFound(e)) return null;
      throw e;
    }
  }

  async get(role: BucketRole, key: string): Promise<Buffer | null> {
    try {
      const r = await this.client(role).send(new GetObjectCommand({ Bucket: this.config[role].bucket, Key: key }));
      if (r.ContentLength !== undefined && r.ContentLength > MAX_OBJECT_BYTES) throw new Error(`object larger than ${MAX_OBJECT_BYTES} bytes`);
      const bytes = await r.Body?.transformToByteArray();
      return Buffer.from(bytes ?? new Uint8Array());
    } catch (e) {
      if (notFound(e)) return null;
      throw e;
    }
  }

  async put(role: BucketRole, key: string, body: Buffer, contentType: string, sha256: string, source: string): Promise<void> {
    await this.client(role).send(
      new PutObjectCommand({
        Bucket: this.config[role].bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
        Metadata: { [SOURCE_METADATA_KEY]: source },
        ChecksumAlgorithm: 'SHA256',
        ChecksumSHA256: Buffer.from(sha256, 'hex').toString('base64'),
      }),
    );
  }

  async delete(role: BucketRole, key: string): Promise<void> {
    await this.client(role).send(new DeleteObjectCommand({ Bucket: this.config[role].bucket, Key: key }));
  }
}
