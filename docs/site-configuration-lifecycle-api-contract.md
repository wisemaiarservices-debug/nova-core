# Site configuration lifecycle API contract

Status: proposed contract; no runtime routes are enabled by this document.

## Purpose and boundary

Expose the existing immutable site-configuration snapshot and review ledger through the existing private tenant gateway/API. Reuse the current Cloudflare Access verification, signed gateway envelope, independently verified Supabase identity, approved dual-identity link, D1 database, and append-only audit/event model.

This API is administrative configuration governance only. It must not create a model registry, establish equipment truth from caller text, certify evidence, or authorize operational control. A configuration snapshot is not trusted assessment evidence until a separate resolver validates its exact tenant/site/asset references and current review state.

## Public gateway routes

All writes are POST with `Content-Type: application/json` and a required `Idempotency-Key` header.

- `POST /api/v1/tenants/{tenantId}/sites/{siteId}/configurations`
  - Create an immutable configuration snapshot in `submitted_for_review`.
- `POST /api/v1/tenants/{tenantId}/sites/{siteId}/configurations/{configurationId}/approve`
  - Approve only through a currently assigned independent reviewer.
- `POST /api/v1/tenants/{tenantId}/sites/{siteId}/configurations/{configurationId}/reject`
  - Reject only through a currently assigned independent reviewer.
- `POST /api/v1/tenants/{tenantId}/sites/{siteId}/configurations/{configurationId}/withdraw`
  - Withdraw a pending snapshot under the policy below.
- `POST /api/v1/tenants/{tenantId}/sites/{siteId}/configuration-reviewers/assign`
  - Assign a reviewer using a server-resolved active tenant membership.
- `POST /api/v1/tenants/{tenantId}/sites/{siteId}/configuration-reviewers/revoke`
  - Revoke an existing assignment; preserve its event history.

A read-only route may be added separately after its visibility policy is specified. Do not expose raw review tables or D1 identifiers as a substitute for an authorized read contract.

## Private API routes

The gateway maps each public route to a fixed `/internal/v1/...` path. It must never forward a caller-selected internal path.

- `POST /internal/v1/tenants/{tenantId}/sites/{siteId}/configurations`
- `POST /internal/v1/tenants/{tenantId}/sites/{siteId}/configurations/{configurationId}/approve`
- `POST /internal/v1/tenants/{tenantId}/sites/{siteId}/configurations/{configurationId}/reject`
- `POST /internal/v1/tenants/{tenantId}/sites/{siteId}/configurations/{configurationId}/withdraw`
- `POST /internal/v1/tenants/{tenantId}/sites/{siteId}/configuration-reviewers/assign`
- `POST /internal/v1/tenants/{tenantId}/sites/{siteId}/configuration-reviewers/revoke`

The gateway must preserve the exact method, canonical path, bounded JSON body, and idempotency key in the authenticated HMAC envelope; strip cookies and all caller-supplied identity headers. Supabase bearer tokens are forwarded only through the existing dedicated internal header and digest binding. No browser-to-D1 or browser-to-private-Worker access.

## Identity and authorization invariants

1. Derive Cloudflare Access issuer, audience, and immutable subject only from the gateway-verified JWT and signed internal envelope.
2. Independently verify the Supabase JWT in the private API. Never trust email, caller-supplied subjects, or unsigned identity headers.
3. Require exactly one approved `tenant_identity_link_requests` record matching tenant ID, Supabase issuer+subject, and Cloudflare issuer+subject. Recheck this exact pair inside the same D1 batch that commits each mutation.
4. Derive the actor subject from the verified Cloudflare identity. Tenant and site path values are selectors only and must be checked against active tenant/site rows and grants.
5. Reviewer assignment/revocation requires an active tenant owner/admin, active tenant and site, and exact site-scoped authority. The target reviewer must be a distinct active tenant member and hold the exact site-read grant. Do not inherit source-reviewer assignments.
6. Approval/rejection requires an active dedicated site-configuration reviewer assignment, active reviewer membership, exact site-read grant, active tenant/site, and actor different from `created_by_subject`. The latest assignment event must be `assigned`; a revoke event immediately removes authority.
7. Review authority must be rechecked in the D1 mutation statement/trigger boundary, not only in an earlier application query.
8. Withdrawal policy must be explicit. Proposed default: only the snapshot creator or active tenant owner/admin may withdraw while the latest event is `submitted_for_review`; never withdraw an approved/rejected snapshot. Confirm policy before implementation.

## Snapshot creation contract

- Reuse `tenant_site_configurations`, `tenant_site_configuration_events`, and `tenant_site_configuration_idempotency`; do not create a parallel configuration history table.
- Accept only the documented `nova.client-config.v1` payload and exact tenant/site scope. Reject unknown fields, malformed IDs, unbounded strings/arrays, non-finite numbers, and mismatched embedded tenant/site IDs.
- Resolve every referenced asset against the canonical `assets` table using exact tenant, site, ID, and allowed lifecycle status. Reject unknown, cross-tenant, cross-site, retired, or ambiguous references. Do not treat caller-supplied equipment descriptions as verified assets.
- Require the site to be active at the atomic snapshot insert boundary (migration 0071).
- Preserve immutable snapshot JSON, schema ID, monotonically increasing configuration version, canonical content SHA-256, creator subject, request ID, and timestamp.
- The current writer helper requires a site `create` grant, while initial site creation provisions only `read`. This is a deliberate unresolved policy gap: do not silently grant broader site permissions or bypass the helper. Product/security owners must choose and document a least-privilege policy before enabling this route.
- In one D1 batch: reserve the existing configuration-create idempotency key; insert snapshot; append `submitted_for_review`; write `audit_events`; complete idempotency response. Verify each statement changed exactly one row. On conflict, replay only a fully committed exact request; changed payload under the same key returns 409.

## Reviewer assignment and lifecycle event contract

- Use `tenant_site_configuration_reviewers` and `tenant_site_configuration_reviewer_events` (migration 0072).
- Assignment and revocation must write assignment state, append-only assignment event, audit event, and completed idempotency record in one D1 batch.
- Approval/rejection/withdrawal must write configuration lifecycle event, audit event, and completed idempotency record in one D1 batch.
- Use migration 0073's tenant/actor idempotency ledger for `assign_reviewer`, `revoke_reviewer`, `approve_configuration`, `reject_configuration`, and `withdraw_configuration`.
- Idempotency comparison must bind tenant, verified actor, operation, resource ID, and canonical request digest. Same key + exact committed request returns the original response; same key with any changed operation/resource/body returns 409. A pending/incomplete row is never treated as success.
- D1 batch atomicity is mandatory. No separate preflight write followed by event/audit writes. A concurrent identical request may replay only after reading the complete committed row and matching all bound fields.
- Preserve rowid monotonic guards, immutable records, terminal revoke semantics, no self-approval, and active tenant/site predicates from migrations 0069–0073.

## Required route-level tests before enabling

- Each route: method, canonical path, body bounds, content type, missing/invalid idempotency key, no query/hash, and gateway signed forwarding.
- Access JWT invalid issuer/audience/subject; Supabase JWT invalid issuer/audience/signature; missing, pending, revoked, or mismatched dual-identity link.
- Caller-supplied tenant, site, actor, reviewer, creator, or identity fields are ignored or rejected; actor and scope are server-derived.
- Cross-tenant/site asset references, unknown/retired assets, inactive site/tenant, and site deactivation between preflight and batch.
- Assignment authorization, unassigned reviewer, inactive reviewer, missing site-read grant, self-assignment, self-review, revoked assignment, and latest-event ordering.
- Exact retry replay; changed body/operation/resource under same key returns 409; pending row is not replayed; concurrent identical requests commit one event/audit and return one stable response.
- Failure injection at every batch statement proves no partial snapshot/event/audit/idempotency state.
- Audit actor, entity, action, request ID, and details digest match the committed event and verified principal.
- Existing full ordered disposable-D1 migration suite and private Worker smoke pass on the exact commit.

## Release gate

This contract does not authorize merge, migration, or deployment. Keep the configuration writer and routes disabled until the site-create permission policy is resolved, route-level tests pass, remote Cloudflare Access and D1 are provisioned and verified, required secrets/bindings are configured, identity bootstrap is operational, and a human release gate approves the exact commit. Never expose a private tenant Worker through an unprotected `workers.dev` endpoint. No new paid resources or production changes are required for this contract.
