import { createHash, X509Certificate } from 'node:crypto';

/** A host-reviewed public byte sequence. Never accepted from a model, renderer,
 * repository file, or an image's own declaration. Provenance records the review;
 * the caller is responsible for verifying the immutable public source. */
export interface PublicResourceGrant {
  kind: 'reviewed-public-source'; path: string; sha256: string;
  source: { url: string; revision: string };
}
const protectedNames = new Set([
  '.git', '.hg', '.svn', '.ssh', '.aws', '.azure', '.gnupg', '.config', '.codex', '.claude', '.gemini', '.kube', '.docker',
  '.npmrc', '.pypirc', '.netrc', '.envrc', '.gitconfig', '.git-credentials', '.ds_store',
  'secrets.json', 'deepfield.sqlite', 'deepfield.sqlite-wal', 'deepfield.sqlite-shm',
  'trace.sqlite', 'trace.sqlite-wal', 'trace.sqlite-shm', 'trace-content.sqlite', 'trace-content.sqlite-wal', 'trace-content.sqlite-shm',
]);
const environments = new Set(['node_modules', '.venv', 'venv', '.pnpm-store']);
export function snapshotOmission(name: string): 'protected' | 'dependency_environment' | undefined {
  name = name.toLowerCase();
  if (protectedNames.has(name) || name === '.env' || name.startsWith('.env.') || /\.(pem|key|p12|pfx)$/i.test(name)) return 'protected';
  if (environments.has(name)) return 'dependency_environment';
  return undefined;
}
/** Only a regular leaf can qualify; aliases and protected ancestors never do. */
export function publicResourcePath(path: string): boolean {
  if (!path || path.length > 4096 || /[\\\x00-\x1f\x7f:]/u.test(path)) return false;
  const parts = path.split('/'), leaf = parts.pop()!;
  if ([...parts, leaf].some(part => !part || part === '.' || part === '..' || Buffer.byteLength(part) > 255 || part.endsWith('.') || part.endsWith(' ')) || parts.some(part => snapshotOmission(part))) return false;
  return /^\.env(?:\..+)?$/i.test(leaf) || /\.pem$/i.test(leaf);
}
export function validatePublicResourceGrants(input: readonly PublicResourceGrant[] = []): PublicResourceGrant[] {
  if (!Array.isArray(input) || input.length > 50_000) throw new Error('public_resource_grant_invalid');
  const seen = new Set<string>();
  return input.map(grant => {
    let source: URL;
    try { source = new URL(grant?.source?.url); } catch { throw new Error('public_resource_grant_invalid'); }
    if (grant.kind !== 'reviewed-public-source' || typeof grant.path !== 'string' || !publicResourcePath(grant.path) || seen.has(grant.path) ||
      typeof grant.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(grant.sha256) || source.protocol !== 'https:' || source.username || source.password || source.search || source.hash ||
      typeof grant.source.revision !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(grant.source.revision)) throw new Error('public_resource_grant_invalid');
    seen.add(grant.path);
    return { kind: grant.kind, path: grant.path, sha256: grant.sha256, source: { url: grant.source.url, revision: grant.source.revision } };
  });
}
export function isPublicSourceResource(path: string, content: Uint8Array, grants: readonly PublicResourceGrant[] = []): boolean {
  if (!publicResourcePath(path) || content.byteLength > 1024 * 1024) return false;
  const text = Buffer.from(content).toString('utf8');
  // A public-content approval never permits a private key PEM object.
  if (/-----BEGIN [^-\r\n]*PRIVATE KEY-----/u.test(text)) return false;
  if (grants.some(grant => grant.path === path && grant.sha256 === createHash('sha256').update(content).digest('hex'))) return true;
  if (!/\.pem$/i.test(path)) return false;
  const certificate = /-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----/gu;
  const blocks = [...text.matchAll(certificate)];
  if (!blocks.length || text.replace(certificate, '').trim()) return false;
  try {
    for (const block of blocks) {
      const encoded = block[0].slice('-----BEGIN CERTIFICATE-----'.length, -'-----END CERTIFICATE-----'.length).replace(/\s/gu, '');
      const der = Buffer.from(encoded, 'base64');
      if (der.toString('base64') !== encoded || !new X509Certificate(der).raw.equals(der)) return false;
    }
    return true;
  } catch { return false; }
}
