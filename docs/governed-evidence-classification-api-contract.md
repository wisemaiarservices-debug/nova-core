# Governed evidence-classification API contract

Status: implementation contract only. This document does not claim that the routes, gateway forwarding, idempotency ledger, or UI exist.

## Purpose and boundary

Expose migration 0067's governed evidence-classification lifecycle through the existing Cloudflare Access gateway and authenticated tenant API. Do not create a second service, accept caller-supplied actor/tenant/site/source/capability version, or let the browser write to D1.

The gateway must authenticate the Cloudflare Access JWT, derive the immutable Access subject and configured issuer, sign the exact method and canonical internal path, and forward only the explicit routes below through the existing private Service Binding. The tenant API must verify the signed envelope and consume the request nonce before any mutation. Actor identity comes only from the verified gateway subject. Tenant/site/capability/source/version are resolved from persisted rows and the path, not trusted from JSON.

## External routes

All routes are under `/api/v1/tenants/{tenantId}/sites/{siteId}`. Reject query strings, fragments, trailing slashes, encoded path separators, unknown methods, and unknown actions. The gateway must map each public route to one fixed `/internal/v1` path and sign that exact path.

| Method and route | Purpose | JSON body |
|---|---|---|
| POST `/source-capabilities/{capabilityId}/evidence-classification` | Create an immutable classification and append its initial `submitted` event in one operation | Exactly `{ "evidence_class": "<allowlisted value>" }` |
| POST `/source-evidence-classifications/{classificationId}/approve` | Independently approve the latest submitted classification | Empty object |
| POST `/source-evidence-classifications/{classificationId}/reject` | Reject the latest submitted classification | Exactly `{ "reason": "..." }` |
| POST `/source-evidence-classifications/{classificationId}/revoke` | Terminally revoke the latest approved classification | Exactly `{ "reason": "..." }` |

The seven accepted classes are `field_observation`, `provider_observation`, `satellite_derived`, `reanalysis`, `gridded_model_product`, `model_estimate`, and `scenario_simulation`. The server rejects aliases, case folding, unknown values, extra keys, blank/control-character reasons, and oversized inputs.

Every mutation requires an `Idempotency-Key` header. The gateway validates and forwards it in the signed envelope. The browser never supplies `actor_subject`, `created_by_subject`, `tenant_id`, `site_id`, `source_id`, `capability_version`, classification/event IDs, timestamps, audit IDs, request IDs, or a digest.

## Server-owned canonical classification

For creation, load the capability by exact `tenant_id`, `site_id`, and path `capabilityId`. Require its latest lifecycle event to be `approved`, its status to be approved, the source to remain verified, the tenant/site to remain active, and any non-null asset to remain active and within the same tenant/site. Require an active owner/admin membership and site-read grant for the verified actor.

Read the persisted integer capability version and exact scope. Construct a fixed canonical object with keys in a deterministic order:

```json
{
  "schema": "nova.evidence-classification.v1",
  "tenant_id": "<resolved>",
  "site_id": "<resolved>",
  "source_id": "<resolved>",
  "asset_id": null,
  "capability_id": "<resolved>",
  "capability_version": 1,
  "evidence_class": "field_observation"
}
```

The example values are illustrative only. Canonicalize with the repository's shared canonicalization contract and calculate SHA-256 on the server. Never accept a client digest or silently hash arbitrary client metadata. The classification row stores this digest and immutable scope/version. Any future schema extension must version the canonical schema and be covered by deterministic test vectors.

## Independent review and lifecycle

Submission is performed only by the creator during the atomic create operation. Approval/rejection/revocation requires an active `tenant_source_reviewers` assignment, active tenant membership, active site, and site-read grant at write time. The reviewer must differ from the creator. Approval and rejection are allowed only after the latest event is `submitted`; revocation is allowed only after the latest event is `approved`. Revocation is terminal. A rejected or revoked classification is never edited or re-opened; a replacement is a new immutable classification and must be submitted and independently reviewed.

The database triggers in migration 0067 remain authoritative. Application checks improve error handling but do not replace trigger enforcement. The resolver returns only a uniquely latest approved classification whose reviewed digest exactly equals the immutable classification digest. Missing, stale, revoked, rejected, ambiguous, mismatched, or unavailable state must abstain.

## Atomic audit and idempotency

Add a migration for a dedicated classification request ledger, unique on `(tenant_id, site_id, capability_id, actor_subject, idempotency_key)` for create and on `(tenant_id, site_id, classification_id, actor_subject, idempotency_key)` for review operations (or one normalized ledger with an explicit operation scope). Persist the canonical request digest, request ID, event/classification IDs, and exact response JSON.

An exact retry returns the stored response without another write. Reusing the same key with a different canonical request returns HTTP 409. The ledger must not turn a revoked classification back into an approved one or bypass current-state checks for a new operation.

For create, one D1 `batch()` must atomically insert, in trigger-compatible order:
1. audit row for `source_capability_evidence_classification.created`;
2. immutable classification row;
3. audit row for `source_capability_evidence_classification.submitted`;
4. submitted event row;
5. idempotency ledger row.

For approve/reject/revoke, one D1 `batch()` must atomically insert:
1. the matching audit row;
2. the append-only lifecycle event;
3. the idempotency ledger row.

Validate every batch result and read back the ledger before returning success. On a uniqueness race, re-read the ledger and return only an exact-digest replay; otherwise fail closed. Never write the audit/event/ledger in separate non-atomic calls.

## HTTP and error contract

- `201`: newly committed classification or lifecycle event.
- `200`: exact idempotent replay.
- `400`: missing/invalid idempotency key or malformed JSON.
- `404`: resource absent or caller not authorized; do not leak cross-tenant existence.
- `409`: idempotency-key conflict or lifecycle transition conflict.
- `422`: invalid evidence class, extra body fields, or invalid reason.
- `503`: D1 unavailable, invalid batch result, identity verification unavailable, or uncertain commit state.

Do not return raw SQL errors, secrets, access tokens, evidence bytes, or internal assertion material. Log stable error codes only.

## Required tests before source approval

1. Public gateway route allowlist forwards only the four exact POST patterns; wrong method, unknown action, extra path segment, query/hash, encoded separator, and missing idempotency key are rejected.
2. Tenant API rejects missing/invalid signed envelope, stale/replayed request nonce, mismatched tenant/site/path, malformed body, and caller-supplied identity/scope/digest fields.
3. Creation resolves capability/source/asset/version from D1 and computes the digest server-side; test deterministic digest vectors and version/scope mismatches.
4. Creation writes both audit records, classification, submitted event, and idempotency ledger atomically; injected failure at each batch position leaves no partial state.
5. Reviewer approval/rejection/revocation rechecks active membership, reviewer assignment, and site grant at commit time; creator self-review is denied.
6. Exact retries return the original response with no duplicate audit/event rows; changed payload with same key returns 409.
7. Rejected/revoked records remain terminal; replacements receive new IDs and require a new independent approval.
8. Resolver accepts one latest approved classification and abstains for missing, duplicate/ambiguous, mismatched digest/version/scope, rejected, revoked, and unavailable states.
9. Full ordered migration chain and disposable local-D1 integration suite pass on the exact PR head; Worker package smoke passes.

## Release boundary

This work remains source-only until a human-approved operational plan exists for Cloudflare Access, the private tenant Worker, D1 migration, secrets, identity-link bootstrap, and rollback. Do not deploy a public Worker route, create paid resources, change remote D1, or enable a public fallback as part of this API implementation.
