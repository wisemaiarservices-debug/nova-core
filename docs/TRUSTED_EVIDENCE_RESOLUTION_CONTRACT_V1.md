# Trusted Evidence Resolution Contract V1

Status: engineering contract / not yet implemented
Date: 2026-11-29
Related work: observation and evidence enforcement PR #311; client capability assessment PR #436; private tenant gateway stack PRs #375-#377 and private API/D1 stack #378-#390.

## 1. Purpose

Define the server-side boundary that may turn a caller's feature/evidence reference into an evidence-backed model input. A reference supplied by a browser, client adapter, model caller, sensor declaration, or ingestion payload is an identifier only. It is never proof of provenance, verification, authorization, currentness, or data rights.

This contract does not grant model execution, write access, autonomous control, or permission to infer missing measurements.

## 2. Trust boundary

The resolver MUST execute behind the authenticated tenant API, or an equivalent server-side service with the same verified-principal and tenant authorization guarantees. It MUST NOT execute in browser code and MUST NOT expose D1 bindings, service credentials, HMAC keys, Cloudflare Access signing material, or privileged Supabase credentials.

The resolver MUST receive identity from the already verified request context. It MUST NOT accept a subject, tenant, role, issuer, or authorization decision from the request body as authoritative.

The resolver MUST enforce all of the following for every lookup:
- exactly one active tenant and membership context for the verified subject;
- active tenant and site;
- a read grant for the requested site and any requested resource;
- exact tenant/site/source/observation/capability/evidence joins in storage;
- verified source registration and compatible site scope;
- current capability lifecycle state, including approval and absence of later revocation/rejection;
- current evidence lifecycle state, including verification and absence of later revocation/rejection;
- current data-rights declaration state and effective window, with no later revocation or expiry;
- observation's stored source, site, metric, unit, measurement semantics and capability binding match the requested feature.

If any query returns zero rows, multiple ambiguous rows, malformed storage results, stale state, or a failed authorization check, the resolver MUST fail closed. For caller-facing model assessment, return an abstention / unavailable-evidence result without revealing whether another tenant owns the referenced identifier.

## 3. Required resolution input

The caller may provide only a bounded selector:
- tenant context selected by the authenticated route, not trusted from body;
- site identifier;
- observation identifier (preferred) or a bounded evidence/capability selector;
- expected metric, unit, measurement kind and acquisition protocol where the model feature requires them.

The caller-provided evidence reference is retained only for traceability. It MUST NOT be used as the authorization key or as proof that a document is verified.

The API MUST reject unknown fields, duplicate/ambiguous selectors, blank identifiers, unbounded arrays and unsupported query parameters.

## 4. Required storage joins

A successful resolution must be based on authoritative persisted rows, joined by exact identifiers and tenant scope:

1. Active tenant + active site + verified principal membership + site read grant.
2. Observation row scoped to that tenant and site, with compatible active asset when present.
3. Verified source row scoped to the same tenant and compatible site.
4. Approved source capability row scoped to the same tenant/site/source and matching observation's metric, unit, module, measurement kind, acquisition protocol, protocol version, sampling semantics and quality constraints.
5. Latest effective capability lifecycle event; the effective state must be approved and not subsequently revoked or rejected. Event ordering must use the canonical persisted sequence/order contract, not caller timestamps.
6. Evidence document row scoped to the same tenant/site/source, with digest equal to the digest reviewed by its current verification event.
7. Latest effective evidence lifecycle event; it must be verified and not subsequently revoked or rejected.
8. Data-rights declaration row scoped to the same tenant/site/source and bound to the exact supporting evidence digest; latest effective rights event must be approved, not revoked/rejected, and the current time must fall within the declaration's effective interval.
9. Any source capability's evidence/rights references must resolve to those exact persisted records; textual reference equality alone is insufficient.

No record may be joined solely by an untrusted external reference, email, file name, or user-supplied URL.


### 4.1 Additional persisted-state checks

The current schema makes several distinctions that the resolver must preserve:

- Observation acceptance is not observation verification. Ingestion writes observations with `verification_status='unverified'`; a separate assigned measurement reviewer workflow records `observation_verification_events` and transitions the observation state. A model envelope MUST require the persisted observation state to be `verified` and a matching verification event. A later revoke returns the observation to `unverified`, so subsequent resolution MUST abstain.
- Source capability, evidence and rights have separate lifecycle authorities. Read the capability's persisted current status and its corresponding append-only lifecycle history; read evidence and rights current states from their append-only event tables. For evidence and rights, migration 0065 explicitly protects monotonically increasing rowid ordering; use that ordering, never timestamps supplied by a caller. Do not invent a shared event-ordering scheme across the three lifecycle systems.
- Evidence document SHA-256 is stored alongside immutable PDF bytes. Before returning a trusted envelope, the resolver MUST recompute SHA-256 over the stored bytes and compare it with both the document row digest and the digest reviewed by the latest verification event. A matching digest column alone is not a content-integrity check.
- The rights declaration's nullable `asset_id` must match the capability's asset scope exactly (including NULL), and the observation asset must match that same scope. Tenant/site/source equality alone is insufficient.
- Rights purposes are explicit. A model-assessment envelope requires the applicable permitted purpose to be present in the persisted declaration (at minimum `analytics` for analytics/inference use). `model_training` is a separate purpose and MUST NOT be inferred from `analytics`, storage, measurement ingestion, or quality assessment. The resolver must receive a fixed server-side purpose from the calling route or service, not a caller-selected purpose that widens rights.
- The observation's persisted verification state, source verification state, capability state, evidence state and rights state must all be checked in the same bounded read operation or under a documented consistent snapshot. If the D1 access pattern cannot provide that consistency, the resolver must detect a state change and abstain rather than return a mixed-time envelope.


### 4.2 Concrete V1 storage mapping

The resolver implementation must use the current #311 migration and route schema, not invent parallel evidence tables:

- `observations`: `id, tenant_id, site_id, asset_id, source_id, module, metric, value, unit, observed_at, ingested_at, verification_status, provenance_json, quality_flags_json, retention_until, source_capability_id, measurement_kind, acquisition_protocol, protocol_version, sampling_mode, sampling_interval_seconds`. Capability metadata and measurement fields are immutable; observation verification is a separate mutable state transition with an append-only `observation_verification_events` record.
- `source_capabilities`: use the persisted `status`, exact tenant/site/source/asset scope, module, metric, unit, quantity semantics, evidence reference, rights reference, measurement kind, protocol/version and sampling fields. The latest `source_capability_events` row (ordered by rowid descending) must agree with the current approved status; the observation insert guard already requires this relationship at ingestion time, but resolver must re-check it at assessment time.
- `source_evidence_documents`: authoritative immutable PDF BLOB, byte length and SHA-256, exact tenant/site/source, and nullable effective interval. `source_evidence_events` is append-only; the latest row by rowid must be `verified` and its `reviewed_sha256` must equal the recomputed bytes digest.
- `source_data_rights_declarations`: exact tenant/site/source/nullable asset, supporting evidence ID and SHA-256, `permitted_purposes_json`, restrictions and effective interval. `source_data_rights_events` is append-only; the latest row by rowid must be `approved`, with reviewed declaration/evidence digests matching the declaration and document.
- `source_capabilities.evidence_ref` and `data_rights_ref` are expected to resolve to the same document and rights declaration linked above. Both must be checked by exact IDs and scope; a textual ref alone is not enough.
- Source capability approval and observation commit guards in migrations 0064/0065 require the rights declaration to include both `measurement_ingestion` and `storage`. Those are ingestion-time prerequisites, not proof that the later model-assessment purpose is allowed. At assessment time require the fixed server-selected purpose (e.g. `analytics`) to be explicitly present. Require `model_training` separately for any training use.
- The observation `retention_until` must be present and later than the assessment instant; an expired or missing retention boundary is not eligible. Document and declaration effective intervals use UTC ISO timestamps and half-open intervals: `effective_from <= now < effective_to`, with NULL end meaning no declared end.

The migration 0065 monotonic-rowid guard applies to evidence and data-rights event tables (and tenant source events). Capability events are also read by rowid in the capability commit guard, but migration 0065 does not add the same explicit monotonic-rowid guard to `source_capability_events`. The resolver must not describe capability event ordering as protected by migration 0065; it must inspect the capability event schema/guards and add an explicit safe ordering guarantee before treating caller-injectable rowid as an authority boundary. Until that gap is closed, capability current-state resolution must abstain if event ordering cannot be established safely.

## 5. Result contract

A successful result is a minimal immutable evidence envelope:
- tenant_id, site_id, observation_id, source_id, capability_id;
- evidence_document_id and SHA-256 digest;
- rights_declaration_id and effective interval;
- metric, value, unit, observed_at, ingested_at;
- measurement/acquisition/sampling semantics;
- quality flags;
- explicit verification states and lifecycle event identifiers;
- resolver version and request/audit correlation identifier.

Do not return raw document bytes, signed URLs, personal data, or unrelated tenant metadata to the model layer. Document bytes remain accessible only through the separately authorized evidence-document route, if one exists.

A non-success result MUST be one of a small stable set such as `evidence_unavailable`, `evidence_not_current`, `evidence_scope_mismatch`, or `evidence_storage_unavailable`. Avoid existence leaks across tenants.

## 6. Temporal and replay semantics

- Re-evaluate current capability, evidence and rights state on every new resolution; do not treat a previously resolved envelope as permanently valid.
- A cached envelope, if ever introduced, must have a short bounded lifetime and be invalidated by lifecycle changes; default V1 behavior is no cache.
- Revocation and expiry take effect immediately for new model assessments.
- Historical accepted observations remain immutable and auditable. A previously accepted ingestion retry may return its original idempotent result, but that does not make the observation eligible for a new model assessment after rights or capability revocation.
- Use the database's canonical event ordering rules. Do not infer latest state from client-provided timestamps.

## 7. Failure and abstention behavior

The resolver MUST abstain when:
- evidence reference is missing, caller-only, unresolvable or ambiguous;
- observation is absent, unverified, expired/retained-out, or does not match the capability;
- source or capability is not currently verified/approved;
- evidence is not currently verified or its digest differs from the reviewed digest;
- rights are absent, ineffective, expired, revoked, or bound to another evidence digest;
- tenant/site/resource grants do not authorize the verified principal;
- D1/storage is unavailable or returns malformed/incomplete results.

No fallback to public/demo data, stale cache, caller metadata, another tenant, or inferred values is allowed.

## 8. Required tests before implementation approval

Use isolated disposable D1 fixtures with the complete ordered migration chain. Cover:
- valid same-tenant, same-site observation + approved capability + verified evidence + effective rights;
- wrong tenant, wrong site, wrong source, wrong metric/unit/protocol and cross-asset mismatch;
- pending, rejected, revoked and superseded capability states;
- unverified, rejected, revoked evidence and digest mismatch;
- missing, pending, expired, revoked and mismatched rights declarations;
- exact effective-window boundaries and timezone normalization;
- duplicate rows, malformed D1 result envelopes, storage outage and partial writes;
- concurrent lifecycle revocation during lookup (define transaction/snapshot behavior);
- no existence leak for cross-tenant identifiers;
- historical ingestion retry remains idempotent while subsequent assessment abstains after revocation;
- no browser credential or privileged binding exposure;
- regression tests proving client-supplied evidence references never produce a trusted envelope on their own.

## 9. Integration sequence

1. Complete and validate the private tenant API, D1 migration and gateway security dependency stack; do not enable a public gateway.
2. Implement a read-only resolver module with unit and full-migration D1 integration tests.
3. Add a tenant API GET route behind the existing verified identity and site-grant checks.
4. Add an authenticated gateway allowlist entry only after route contract and tests are complete.
5. Adapt the client capability assessment to consume only the resolver's trusted envelope. Keep its existing side-effect-free behavior and human-review/abstention gates.
6. Run exact-head CI and Worker smoke; perform a read-only schema/ACL inventory and migration rehearsal against an authorized staging D1 before any remote migration.
7. Require explicit reviewer approval before provisioning, remote migration, secrets, Access policy, or deployment.

## 10. Current release boundary

This document is a contract, not an implementation claim. PR #311 currently contains the source evidence, rights and observation persistence/enforcement layer; PR #436 contains the client capability assessment layer. Neither fact alone proves this resolver exists.

No remote D1 target, Cloudflare Access application, protected private gateway, or completed identity bootstrap has been verified. Therefore no live evidence-resolution claim, merge authorization, remote migration, or deployment approval follows from this document.
