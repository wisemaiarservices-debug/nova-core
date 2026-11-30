# Trusted Evidence Resolver V1 — Implementation Crosswalk

Status: resolver module implemented and exact-head local CI passed; authenticated route integration and release gates remain open.
Date: 2026-11-30
Implementation: PR #439, head `55b7a23cd090b2c77fc27a4f7e1528b40307fda1`.
Prerequisites: observation/evidence governance PR #311, capability event ordering PR #438 / migration 0066, private tenant gateway and API stack PRs #375–#390.

## 1. What is implemented

PR #439 adds `apps/tenant-api/src/trusted-evidence-resolution.mjs`, a read-only resolver that returns a minimal trusted evidence envelope only when one exact authorized observation resolves across the persisted governance records.

The resolver verifies, in one bounded D1 query and a subsequent stored-document digest check:

- active tenant and site, verified source, active membership, exact site and observation read grants;
- approved capability and its latest lifecycle event;
- exact tenant/site/source/asset/module/metric/unit/measurement/protocol/sampling binding;
- latest observation verification event and current persisted `verified` state;
- exact evidence document, latest verification event, reviewed digest and recomputed SHA-256 of stored bytes;
- exact rights declaration, supporting evidence digest, latest approval event, effective interval and fixed server-selected `analytics` purpose;
- observation retention and capability-defined freshness/future-skew bounds;
- for calibration-required capabilities, exact calibration profile, mapping, latest mapping verification event, exact sensor calibration, latest calibration-verification event, mapping validity at observation and assessment time, and calibration validity at observation and assessment time.

The result excludes document bytes and includes evidence and lifecycle provenance identifiers. Missing, ambiguous, stale, revoked, malformed or unauthorized state abstains.

## 2. Calibration semantics

Calibration-required capability resolution is conditional and fail-closed. A capability with `calibration_required=1` cannot resolve unless the profile and mapping match exact tenant/site/asset/source/metric/unit scope, the latest mapping event is `verified`, and the exact sensor calibration's latest verification event is `verified`.

Calibration must have been performed no later than the observation, must remain valid at the observation instant, and must not have expired by assessment time. The source mapping must be effective at both instants. A later mapping revocation or calibration-verification revocation causes the latest-event join to fail.

The resolver uses the same latest-event rowid convention used by the observation commit guard for these lifecycle tables. Migration 0066 adds the missing monotonic-rowid guard for source capability lifecycle events; do not describe migration 0065 as providing that guard.

## 3. Validation status

At exact head `55b7a23cd090b2c77fc27a4f7e1528b40307fda1`, CI run #2335 (run ID `46458220293`) completed successfully:

- tenant Worker tests, including the complete ordered disposable local-D1 migration chain and resolver integration;
- Python API tests;
- research raster tests;
- private tenant Worker package readiness without deployment.

Unit tests cover positive calibration resolution and missing/revoked/out-of-window mapping and calibration results. The D1 integration suite currently exercises the resolver's non-calibration happy path and freshness/retention abstentions. A dedicated local-D1 mutation test that appends revoked mapping and calibration events and observes resolver abstention remains a follow-up validation task.

These are source and disposable-local-D1 results. They do not establish remote D1 compatibility, production Access policy, identity bootstrap, deployed runtime behavior, or live evidence availability.

## 4. Integration boundary — not yet implemented

The resolver module is not yet exposed through the private authenticated tenant API or tenant gateway. The private API's current generic resource reader cannot simply call this resolver: the resolver needs a verified principal and an approved Supabase-to-Cloudflare identity link, and it must derive both identity sides from trusted server context.

The integration must:

1. extend the private API's exact canonical GET path contract for a trusted-evidence selector;
2. verify the internal HMAC assertion and consume its nonce before membership/resource lookups, preserving the existing replay protections;
3. derive the Cloudflare Access issuer/subject from the verified gateway assertion and resolve the linked Supabase issuer/subject from the approved tenant identity-link record in D1; never accept either pair from request body or query parameters;
4. check tenant membership, active tenant/site and exact site/observation read grants inside the resolver query;
5. invoke the resolver with a fixed server-side purpose and bounded expected metric/unit/protocol selectors;
6. add only the exact route to the gateway allowlist and private Worker path contract, with negative tests for alternate paths, query strings, wrong methods, missing identity links, replay and cross-tenant access;
7. adapt model capability assessment to consume only the server-generated envelope, never caller-supplied evidence references.

The current gateway verifier signs the Access subject into an internal assertion. Confirm that the assertion's verified claims expose the original Access issuer as a distinct trusted claim before using it for identity-link lookup; do not substitute the internal gateway issuer for the Cloudflare Access issuer. If the claim is not carried, extend the signed assertion contract and tests without weakening its signature, audience, expiry, or request binding.

## 5. Release boundary

Keep PR #439 and this crosswalk draft/stacked until the private API and gateway integration is implemented and exact-head tests pass. Remote D1, Cloudflare Access, identity bootstrap, secrets, migrations, deployment and production promotion remain separate human-reviewed release gates.

No remote resource, secret, migration, route, deployment, paid service or domain is provisioned by this work.
