import { createHash } from 'node:crypto';

import { type Logger } from '@nestjs/common';
import { AramoError } from '@aramo/common';
import { type DocumentStoragePort, type TemplatesRepository, type TemplateTenantLogoPort } from '@aramo/documents';
import { type LetterheadModel } from '@aramo/documents-rendering';
import { type RtrHtmlLogoRef } from '@aramo/template-html';

// The letterhead an RTR-content template version renders with. Shared by the ATS RTR
// orchestrator and (DOC-TEMPLATE-LIB-1 T-5) the Aramo Sign template render, so an Aramo
// default carries the SAME tenant branding whichever product generates the document.
// TEMPLATE-PRODUCT-1 §5.6 — generalised by document type: any editable type's version
// (rtr-html-v1) uses it; `documentLabel` names the type in the refusal (absent ⇒ the ATS
// RTR wording, unchanged).

export interface LetterheadDeps {
  readonly templates: TemplatesRepository;
  readonly storage: DocumentStoragePort;
  readonly tenantLogo?: TemplateTenantLogoPort;
  readonly logger: Logger;
}

// DOC-TEMPLATE-LIB-1 T-3 (§4.3) — brand an Aramo default with the tenant's logo, captured
// through the existing tenant-logo seam (https only, no redirects, 5 s, 1 MB, PNG/JPEG
// magic-checked) into a per-render tenant TemplateAsset, then read back + sha-verified
// exactly like a tenant template's frozen logo. No profile logo ⇒ no letterhead. A logo
// that cannot be captured (bad URL, fetch failure, wrong type) degrades to no letterhead
// rather than blocking the document: branding is presentation, the legal content is the
// Aramo default's own, and the frozen revision records exactly what was rendered.
// Amendment A1-3 — org-service being unavailable is NOT a logo that cannot be captured: it
// fails closed (ORG_SERVICE_UNAVAILABLE rethrown), never a silently different document.
export async function captureTenantLetterhead(
  deps: LetterheadDeps,
  tenant_id: string,
  actor_id: string,
  requestId: string,
): Promise<LetterheadModel | undefined> {
  if (deps.tenantLogo === undefined) return undefined;
  const info = await deps.tenantLogo.info(tenant_id);
  if (!info.available) return undefined;
  let captured;
  try {
    captured = await deps.tenantLogo.capture({ tenant_id, requestId });
  } catch (e) {
    if (!(e instanceof AramoError) || e.code === 'ORG_SERVICE_UNAVAILABLE') throw e;
    const reason = (e.context.details as { reason?: unknown } | undefined)?.reason;
    deps.logger.warn(`tenant logo not captured for an Aramo default (request ${requestId}): ${String(reason ?? e.code)}`);
    return undefined;
  }
  const asset = await deps.templates.createAsset({
    tenant_id,
    asset_kind: 'LOGO',
    sha256: captured.sha256,
    mime_type: captured.mime,
    storage_provider: captured.storage_provider,
    storage_locator: captured.storage_locator,
    name: 'tenant.logo',
    created_by: actor_id,
  });
  return loadLetterhead(deps, tenant_id, { asset_id: asset.id, sha256: captured.sha256, mime: captured.mime }, requestId);
}

// FIXED-PREVIEW-1 A1-1 — an Aramo default's preview letterhead: the tenant's CURRENT profile
// logo, fetched and checked exactly like capture but never stored (no asset, no object). A
// logo that cannot be read degrades to no letterhead, as in captureTenantLetterhead.
export async function previewTenantLetterhead(
  deps: Pick<LetterheadDeps, 'tenantLogo' | 'logger'>,
  tenant_id: string,
  requestId: string,
): Promise<LetterheadModel | undefined> {
  const port = deps.tenantLogo;
  if (port?.fetchForPreview === undefined) return undefined;
  if (!(await port.info(tenant_id)).available) return undefined;
  try {
    const logo = await port.fetchForPreview({ tenant_id, requestId });
    return { image_bytes: new Uint8Array(logo.bytes), image_format: logo.mime === 'image/png' ? 'PNG' : 'JPG', image_sha256: logo.sha256, name: null };
  } catch (e) {
    if (!(e instanceof AramoError) || e.code === 'ORG_SERVICE_UNAVAILABLE') throw e;
    deps.logger.warn(`tenant logo not read for a preview (request ${requestId}): ${String((e.context.details as { reason?: unknown } | undefined)?.reason ?? e.code)}`);
    return undefined;
  }
}

// A1 §2.4 — a TENANT version's FROZEN logo: bytes read from the TemplateAsset's storage
// and sha-verified against both the asset row and the content's reference.
export async function loadLetterhead(
  deps: Pick<LetterheadDeps, 'templates' | 'storage'>,
  tenant_id: string,
  logo: RtrHtmlLogoRef,
  requestId: string,
  documentLabel = 'Right to Represent',
): Promise<LetterheadModel> {
  const invalid = (reason: string): AramoError =>
    new AramoError('RTR_TEMPLATE_CONFIGURATION_INVALID', `The active ${documentLabel} template logo is not usable`, 422, {
      requestId,
      details: { reason },
    });
  const asset = await deps.templates.findAssetById(tenant_id, logo.asset_id);
  if (asset === null) throw invalid('logo_asset_missing');
  const bytes = await deps.storage.getArtifact({ storage_key: asset.storage_locator, requestId, maxBytes: 1024 * 1024 });
  const sha = createHash('sha256').update(bytes).digest('hex');
  if (sha !== asset.sha256 || sha !== logo.sha256) throw invalid('logo_asset_hash_mismatch');
  return { image_bytes: new Uint8Array(bytes), image_format: logo.mime === 'image/png' ? 'PNG' : 'JPG', image_sha256: sha, name: null };
}
