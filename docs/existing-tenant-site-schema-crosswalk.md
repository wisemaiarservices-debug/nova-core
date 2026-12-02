# Existing tenant/site and evidence schema crosswalk

**Status:** read-only source inventory, 2 December 2026. This is not a migration proposal and does not authorize D1 changes.

## Scope and evidence inspected

The inventory was performed against the PR #449 source stack at commit `5253ef95c094172b9ff30c736b807842f2189afe`, including:

- `apps/api/migrations/0002_tenant_isolation.sql`
- `apps/api/migrations/0067_governed_evidence_classification_lifecycle.sql`
- `apps/api/migrations/0068_governed_evidence_classification_idempotency.sql`
- `apps/tenant-api/wrangler.d1-test.toml` and `.github/workflows/ci.yml` for the disposable migration harness
- `apps/api/services/tenant_authorization.py`
- `apps/api/services/client_configuration.py`
- `apps/api/services/equipment_capabilities.py`
- `apps/api/services/experiment_registry.py`

The original baseline migration was subsequently recovered at `apps/api/migrations/0001_initial.sql` (blob `52dd7f9466973250d2ee5012153ee8b494a8fa08`). The exact canonical columns and constraints are now recorded below. The local D1 harness is confirmed to use `migrations_dir = "../api/migrations"` and CI applies that directory with Wrangler's ordered migration runner before the resolver/lifecycle integration tests. The repository tree is now available and the combined evidence-classification API branch contains 67 migration files spanning 0001–0068; 0009 is absent. The inventory confirms 0005 and 0006 are existing site-configuration history/idempotency migrations. The full per-file content review remains in progress; successful CI proves the configured chain applies, not that every migration has been security-reviewed. Do not treat this crosswalk as a complete migration audit.

## Existing canonical records

| Existing table / contract | Confirmed responsibility | Relevant confirmed scope / fields | Registry implication |
|---|---|---|---|
| `tenants` | Tenant identity and lifecycle | `id`, `display_name`, `status` | Reuse. Do not introduce a second tenant table. |
| `tenant_memberships` | Tenant membership and role | `tenant_id`, `subject`, `role`, `status`; unique `(tenant_id, subject)` | Reuse for authenticated actors and membership checks; not a model-registry reviewer assignment by itself. |
| `tenant_resource_grants` | Exact resource/action grants | `tenant_id`, `subject`, `resource_type`, `resource_id`, `action`; wildcard characters forbidden | Reuse exact site-read and asset-read checks. |
| `sites` | Canonical site identity | Migration 0001 defines `id`, `name`, `description`, `latitude`, `longitude`, `timezone`, `status` (`unconfigured`, `active`, `inactive`, `archived`), `metadata_json`, `created_at`, `updated_at`; coordinates must be both null or both present and within geographic bounds. Migration 0002 adds `tenant_id`, `(tenant_id,status)` index, and active-tenant guards. | Reuse site identity. `metadata_json` is mutable row metadata, not immutable configuration history. |
| `assets` | Canonical site-owned assets | Migration 0001 defines `id`, `site_id`, `name`, `asset_type`, `external_ref`, `status` (`unconfigured`, `active`, `inactive`, `retired`), `metadata_json`, `created_at`, `updated_at`; unique `(id,site_id)` and restrictive site FK. Migration 0002 adds `tenant_id`, `(tenant_id,site_id,status)` index, and tenant/site consistency guards. | Reuse asset identity and status. `metadata_json` is mutable row metadata, not an immutable equipment-capability revision. Do not duplicate assets in a new capability registry. |
| `sources` | Source identity and site/module scope | `tenant_id`; source site must match tenant when non-null; verified state used by evidence lifecycle | Reuse source identity. |
| `observations` | Tenant/site/source/optional asset measurements | `tenant_id`; guards enforce tenant/site/source/asset consistency | Reuse observation records and resolver; do not snapshot raw observation rows into a new profile table. |
| `audit_events` | Audit trail | Tenant-scoped event requirements for tenant-owned entity types | Reuse atomic audit conventions. |
| `source_capabilities` | Governed source capability versions | Migration 0067 references `id`, `tenant_id`, `site_id`, `source_id`, `asset_id`, `version`, `status`, `module`; latest approval is ordered by rowid | Reuse capability lifecycle and exact scope as evidence-classification parent. |
| `source_capability_evidence_classifications` | Immutable classification of a capability | Exact tenant/site/source/asset/capability/version; seven evidence classes; canonical digest field | Reuse. This is evidence classification, not a general model registry. |
| `source_capability_evidence_classification_events` | Submitted/approved/rejected/revoked classification history | Append-only events; independent reviewer assignment; rowid-based latest event | Reuse lifecycle semantics as a design precedent, not the same tables for model registry. |
| `tenant_source_reviewers` | Source review assignments | Migration 0067 checks reviewer subject, tenant, site, and active status | Existing assignment is source-review scoped. Do not assume it grants model-registry review authority. |

## Existing persisted site-configuration history (important correction)

**Migration-level security findings (review in progress):**

- Migration 0005 derives configuration review state from the latest event ordered by `rowid`, but does not add a monotonic-rowid guard. SQLite permits explicit rowid insertion; therefore a direct database writer could attempt to alter which event is considered latest. Later migrations 0065–0067 explicitly harden event ordering. Do not expose or reuse this ledger as an assessment approval source until a follow-up migration adds an equivalent monotonic guard and adversarial tests prove backward/forward rowid injection is rejected.
- Migration 0005's event transition trigger checks state transitions only. It does not itself authenticate the actor, enforce independent reviewer assignment, or bind review events to an audit event. The inspected application write helper only creates the initial `submitted_for_review` event; no authenticated approval/rejection/withdrawal route was found. Any future review handler must verify active reviewer assignment, active membership and exact site grant, reject creator self-review, write audit + event atomically, and recheck authority at the D1 mutation boundary.
- The existing site configuration JSON includes tenant/site identifiers, but the inspected persistence path does not establish relational validation of every embedded asset reference against canonical `assets`. That must be resolved by a server-owned schema-aware validator/resolver before assessment consumes the snapshot.


Migrations `0005_tenant_site_configuration_history.sql` and `0006_site_configuration_idempotency.sql` already create a tenant/site-scoped immutable configuration snapshot ledger and idempotency table. Migration 0005 stores `tenant_id`, `site_id`, sequential `configuration_version`, `schema_id`, canonical JSON snapshot, SHA-256 digest, creator subject, request ID and creation time; it has composite tenant/site FKs, sequential-version guard, immutable snapshot triggers, and append-only review events (`submitted_for_review`, `approved_for_review`, `rejected`, `withdrawn`, `superseded`). Migration 0006 provides per-tenant/subject/idempotency-key request hashes and a one-way pending-to-completed response transition.

The application source also contains `configuration-write-authorization.mjs`, `configuration-write-contract.mjs`, and `configuration-write-persistence.mjs`. The persistence helper performs exact active owner/admin membership and site-create-grant checks, canonicalizes and hashes the payload, validates tenant/site scope, and batches reservation, snapshot, submitted event, audit event and idempotency completion. **However, these modules are not imported or routed by the inspected `apps/tenant-api/src/index.mjs`; no authenticated HTTP endpoint was found invoking `createSiteConfiguration`, and no approve/reject/withdraw review handler was found in the inspected route set.** The DDL event transition trigger does not by itself establish reviewer identity or independent-review authorization. Therefore this is an existing schema and dormant/unwired write implementation, not a proven operational configuration API or an assessment-ready approved configuration source.

### Client/site configuration contracts

`apps/api/services/client_configuration.py` defines frozen validation contracts:
- `TenantProfile` with tenant ID, display name, version, and optional region;
- `SiteProfile` with site and tenant IDs, display name, version, timezone, optional land area/boundary/country/region, crops, irrigation, energy, and metadata;
- `ClientConfiguration` binding tenant and site profiles.

The module explicitly says it validates supplied configuration and does not register tenants/sites, authenticate users, infer missing specifications, or persist records. A version string in a Pydantic model is not a persisted immutable revision or proof of approval.

### Equipment capability

`apps/api/services/equipment_capabilities.py` defines frozen contracts for equipment, sensors, ratings, measurement capability, calibration declarations, and a tenant/site-scoped `CapabilityRegistry`. Its module documentation explicitly states that these contracts do not prove device identity, calibration, installation, protocol interoperability, or live connectivity.

Do not treat the in-memory `CapabilityRegistry` as the canonical asset inventory. It can validate a snapshot but does not persist, authenticate, or govern that snapshot.

### Experiment registry

`apps/api/services/experiment_registry.py` validates experiment manifests and computes offline regression metrics. Its module documentation states it does not train models, load datasets, persist records, or certify results. It is not a server-owned model registry.

## Existing write paths and lifecycle boundaries

The tenant Worker source on the evidence-classification stack includes these existing write/read modules:

- `site-creation.mjs`: creates the canonical `sites` row, initial owner site-read grant, grant event, site-created event, and idempotency record in one D1 batch. The request body is deliberately restricted to `name`; it does not accept caller-supplied tenant/site IDs or profile metadata.
- `asset-registration.mjs`: creates the canonical `assets` row, initial owner asset-read grant, grant event, asset-created event, and idempotency record in one D1 batch. The request body is restricted to `name`, `asset_type`, and optional `external_ref`; it initializes `metadata_json='{}'` and status `unconfigured`.
- `site-lifecycle.mjs`: records deactivate/reactivate events in `tenant_site_lifecycle_events`; it checks active tenant, owner/admin membership and exact site-read grant. This is lifecycle status history, not configuration revision history.
- `index.mjs`: exposes canonical site and asset reads through `RESOURCE_SQL`, and imports the site/asset creation and lifecycle handlers. This confirms existing site/asset resource APIs, but the source inspected here does not establish a profile-edit endpoint that writes versioned configuration snapshots.

The create handlers bind approved dual-identity link records to the actor and keep identity/resource scope server-derived. Any future configuration write path must preserve that model, and must not overload site lifecycle events or mutable `metadata_json` as the configuration revision ledger.

## What is not yet proven to exist

This read-only pass did not establish:
1. a routed/authenticated configuration snapshot write and history-read API, including independent approval/rejection lifecycle handlers;
2. proof that configuration snapshots are resolved by a trusted assessment path and that their payload asset references are relationally bound to canonical assets;
3. an authoritative equipment capability registry linked to canonical asset IDs with independent verification history;
4. a persisted server-owned model definition/version registry and lifecycle;
5. a model-registry-specific reviewer assignment/authorization policy;
6. a private assessment record table binding evaluator version to exact model, configuration, and evidence digests.

These are gaps in the inspected source, not claims that no related record exists anywhere in the repository or remote environment. The site-configuration schema itself is not missing; its authenticated HTTP integration and trusted-consumption path are the outstanding gaps. The original baseline DDL for sites/assets is now confirmed from migration 0001; the remaining migrations still require a complete filename/content inventory and individual review before any schema change is proposed.

## Design decisions

1. Keep `tenants`, `sites`, `assets`, `sources`, `observations`, `source_capabilities`, `tenant_site_configurations`, and their lifecycle/audit tables canonical; do not create a duplicate site-configuration ledger.
2. Do not create parallel tenant, site, or asset identity tables.
3. Reuse the existing `tenant_site_configurations` ledger. Before connecting it to assessment, verify payload-to-asset references against canonical `assets`, add a trusted history resolver, and implement independent review authorization/handlers; do not create a second configuration revision table.
4. Equipment capabilities should be linked to existing asset IDs. A profile declaration must not override asset lifecycle state or evidence-based calibration/connectivity verification.
5. The model registry is a distinct server-owned concern. Model definitions and lifecycle require immutable versions and model-registry-specific independent review; source reviewers must not silently inherit this authority.
6. No assessment route should accept authoritative client profile or model contract objects from the caller.
7. Before a migration, retrieve and review the baseline `sites`/`assets` DDL and the complete ordered migrations through 0068; identify all existing history, indexes, triggers, foreign keys, and write paths.

## Migration harness and verification evidence

The tenant Worker CI config uses Wrangler D1 migrations from `apps/api/migrations` via `apps/tenant-api/wrangler.d1-test.toml`. The exact test command applies the full migration directory to disposable local D1 before running the trusted evidence resolver, lifecycle, authorization and integration suites. The latest exact-head CI run previously recorded for the classification API stack, `46687712585`, completed all four jobs successfully, including ordered local-D1 migrations and private Worker package readiness. That run is historical evidence for its own tested commit, not a substitute for re-running CI after future migration changes.

The harness has no production D1 binding in `apps/tenant-api/wrangler.toml`; `workers_dev=false`, `preview_urls=false`, no routes, and the D1-test UUID is explicitly a local placeholder. This remains consistent with the deployment hold.

## Remaining read-only verification checklist

- [x] Retrieve the exact baseline migration defining `sites` and `assets` (`0001_initial.sql`).
- [x] Obtain the migration filename inventory for 0001–0068; 67 files are present and 0009 is absent.
- [ ] Review every migration's full content in execution order, including the implications of the missing 0009 number; the harness confirms ordered application but does not replace security review.
- [x] Inspect existing asset metadata and site/asset creation paths for reusable persisted fields; the current create APIs initialize metadata to an empty object and do not persist versioned profiles.
- [x] Inspect the current tenant Worker site/asset lifecycle and route handlers; no immutable site-profile revision API was established in the inspected paths.
- [x] Confirm current site write authorization for the inspected handlers: creation and lifecycle transitions derive tenant/actor from the approved identity path and enforce membership/grants. No general site-profile edit endpoint was found in the inspected route set; therefore no existing profile revision or edit semantics can be reused.
- [x] Confirm migration harness and trigger conventions from the test config, CI workflow, and migrations 0067–0068; new DDL must follow ordered D1 application, restrictive composite FKs, append-only guards, rowid lifecycle ordering where relevant, and atomic audit/idempotency batches.
- [ ] Complete the individual migration content review before proposing new DDL; resolve/document the 0009 gap.

**Release status:** no migration, remote D1 operation, Access change, secret, Worker deployment, or spend was performed.


## Follow-up review: configuration lifecycle integrity (2 December 2026)

A focused source/DDL review of migrations 0005–0006 and the dormant configuration writer found additional constraints that must be addressed before wiring this ledger into a private API:

- **Review-event ordering:** migration 0005 chooses the current review state with `ORDER BY rowid DESC`, but does not prevent callers with database write access from supplying an explicit rowid. Append-only update/delete triggers do not prevent this ordering attack. A candidate hardening change is tracked separately in [PR #452](https://github.com/wisemaiarservices-debug/nova-core/pull/452): migration 0069 adds a monotonic rowid guard and adversarial forward/backward-injection tests. The latest PR #452 head still requires exact-head CI and Worker smoke; this is not yet part of the merged migration chain.
- **Review authorization is not in the DDL:** migration 0005's transition trigger validates event order only. It does not authenticate `actor_subject`, require an active reviewer assignment, prevent creator self-approval, or bind a review event to a matching audit event. Any future review handler must enforce these conditions and atomically write both audit and lifecycle records. Do not treat a raw `approved_for_review` row as independently authorized approval.
- **No configuration-specific reviewer assignment was found:** `tenant_source_reviewers` governs source review, not configuration review. Reusing it would silently grant source reviewers a different authority. A dedicated configuration-review assignment/authorization model or an explicitly approved shared governance policy is required.
- **The write helper is not a routed API:** `createSiteConfiguration` remains unimported by `apps/tenant-api/src/index.mjs`. It requires a previously verified principal, active owner/admin membership and a site `create` grant, then batches idempotency reservation, immutable snapshot, submitted event, audit and completion. This is useful dormant implementation, not an operational endpoint. The existing site-creation path initially grants the owner site `read`; the configuration helper's `create` grant is a separate authorization requirement and must be reconciled deliberately rather than assumed.
- **No trusted asset-reference binding:** the helper structurally validates the supplied JSON and binds its tenant/site IDs, but the inspected path does not resolve every embedded asset/equipment reference against canonical `assets` rows in the same tenant and site, nor verify each asset's active lifecycle. The snapshot must not feed assessment until a schema-aware server resolver proves those relationships and emits a trusted, digest-bound result.
- **Site lifecycle policy must be explicit:** migration 0005 checks active tenant but not active site when inserting configuration snapshots/events. The application helper's atomic write predicates also do not include an active-site predicate. Before adding a site-status guard, decide whether inactive sites may still have historical review events (for example withdrawal); at minimum, new assessment resolution must require the site to be active.

**Decision:** retain migrations 0005–0006 and their existing immutable ledger; do not add a parallel configuration table. Keep assessment integration blocked until the event-ordering fix is validated, configuration-specific reviewer authorization and audit linkage exist, asset references are resolved against canonical records, and the private route is authenticated and tested. No production D1 changes were made.

## Follow-up review: dormant writer authorization and identity binding (2 December 2026)

The current source was re-opened at the site-configuration writer and the existing site-creation route. This adds two concrete blockers to the previous review:

- **The grant required by the configuration writer is not provisioned by site creation.** createTenantSite creates only the initial owner grant with action='read'. The dormant createSiteConfiguration helper independently queries and requires a site grant with action='create', both during its preflight authorization and in its first atomic-batch statement. Therefore, even an active tenant owner who created the site cannot pass this writer's grant check under the currently inspected site-creation path. This is a deterministic authorization mismatch, not a reason to silently broaden site grants. Resolve the intended policy explicitly: either use a narrowly defined configuration-write permission with a deliberate grant lifecycle, or align the helper to an already-authorized action only after reviewing the tenant/site authorization model and tests.
- **The writer does not itself bind the identity-link record into its atomic write.** The helper accepts principalSubject and tenant/site identifiers as arguments and documents that the caller must supply a previously verified gateway principal. It rechecks active membership, role, and site grant in the batch, but its batch predicates do not recheck the approved Supabase-issuer/subject ↔ Cloudflare-issuer/subject link. A future route must derive all identity values from the verified request context, and the atomic mutation must bind/recheck the exact approved identity-link tuple (or an equivalent revocation-safe authorization invariant) rather than relying solely on an earlier route-level lookup. The current helper is not safe to expose by simply importing it into index.mjs.
- **Route inventory remains negative for configuration writes.** The inspected current index.mjs route matcher and method allowlist include site creation, asset creation, evidence classification and existing governance routes, but no configuration snapshot create/read/review route and no import of createSiteConfiguration. Keep this helper dormant until the identity, permission, lifecycle and asset-resolution contracts are implemented and covered by exact-head tests.

**Updated implementation gate:** (1) settle the configuration-write grant policy; (2) pass a verified identity-link tuple from the gateway and recheck it in the atomic D1 batch; (3) ensure site status and all referenced canonical assets are validated in a server-owned resolver; (4) implement independent configuration reviewer assignment and audit-linked transitions; (5) only then add authenticated private routes and gateway allowlisting. Do not make a production migration or deploy as part of this source-only work.
