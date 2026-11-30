# Trusted Evidence Resolver V1 — Implementation Crosswalk

Status: resolver module implemented and exact-head local CI passed; authenticated route integration and release gates remain open.
Date: 2026-11-30
Implementation: PR #439, exact head `6647f5f7f582db2c0d0e59e6433a3cd56fe1fb8d`.
Prerequisites: observation/evidence governance PR #311, capability event ordering PR #438 / migration 0066, private tenant gateway and API stack PRs #375–#390.

## 1. What is implemented

PR #439 adds `apps/tenant-api/src/trusted-evidence-resolution.mjs`, a read-only resolver that returns a minimal trusted evidence envelope only when one exact authorized observation resolves across persisted governance records.

The resolver verifies, in one bounded D1 query and subsequent stored-document digest checks:

- active tenant and site, verified source, active membership, exact site and observation read grants;
- approved capability and its latest lifecycle event;
- exact tenant/site/source/asset/module/metric/unit/measurement/protocol/sampling binding;
- latest observation verification event and current persisted `verified` state;
- exact evidence document, latest verification event, reviewed digest and recomputed SHA-256 of stored bytes;
- exact rights declaration, supporting evidence digest, latest approval event, effective interval and fixed server-selected `analytics` purpose;
- observation retention and capability-defined freshness/future-skew bounds;
- for calibration-required capabilities, exact calibration profile, mapping, latest mapping verification event, exact sensor calibration, latest calibration-verification event, exact laboratory certificate row, matching certificate reference, certificate byte length and recomputed SHA-256, mapping validity at observation and assessment time, and calibration validity at observation and assessment time.

The result excludes document bytes and includes evidence and lifecycle provenance identifiers. Missing, ambiguous, stale, revoked, malformed or unauthorized state abstains.

## 2. Calibration semantics

Calibration-required capability resolution is conditional and fail-closed. A capability with `calibration_required=1` cannot resolve unless the profile and mapping match exact tenant/site/asset/source/metric/unit scope, the latest mapping event is `verified`, and the exact sensor calibration's latest verification event is `verified`.

The calibration verification event must point to the exact laboratory certificate row. The certificate's tenant/site, ID, digest, byte length and stored bytes are checked; the digest is recomputed from the stored bytes. Certificate bytes are never returned.

Calibration must have been performed no later than the observation, must remain valid at the observation instant, and must not have expired by assessment time. The source mapping must be effective at both instants. A later mapping revocation or calibration-verification revocation causes the latest-event join to fail.

Migration 0066 adds the missing monotonic-rowid guard for source capability lifecycle events; do not describe migration 0065 as providing that guard.

## 3. Validation status

At exact head `6647f5f7f582db2c0d0e59e6433a3cd56fe1fb8d`, CI run #2339 (run ID `46460255669`) completed successfully across all four jobs:

- tenant Worker tests, including the complete ordered disposable local-D1 migration chain and trusted resolver integration step;
- Python API tests;
- research raster tests;
- private tenant Worker package readiness without deployment.

The D1 integration suite exercises the non-calibration resolver happy path and freshness/retention abstentions. Unit tests cover calibration success and missing, revoked, mismatched-certificate, altered-byte and out-of-window mapping/calibration states. A dedicated local-D1 mutation test that appends revoked mapping and calibration events and observes resolver abstention remains a follow-up validation task.

These are source and disposable-local-D1 results. They do not establish remote D1 compatibility, production Access policy, identity bootstrap, deployed runtime behavior, or live evidence availability.

## 4. Integration boundary — not yet implemented

The resolver module is not yet exposed through the private authenticated tenant API or tenant gateway. The private API's current generic resource reader cannot simply call this resolver: the resolver needs a verified principal and an approved Supabase-to-Cloudflare identity link, and it must derive both identity sides from trusted server context.

The current gateway verifier validates the Cloudflare Access JWT issuer but returns only the Access subject. The internal HMAC assertion currently carries that subject but not the original Access issuer. The private Python verifier exposes the internal assertion issuer, which is a different identity and must never be substituted for the Cloudflare Access issuer.

The integration must:

1. extend the private API's exact canonical GET path contract for a trusted-evidence selector;
2. extend the gateway's verified identity object and signed internal assertion with a distinct Access-issuer claim (e.g. `access_iss`), then validate and propagate that claim in the private API's verified principal; preserve strict JWT verification, HMAC signature, audience, expiry, request binding and replay protection;
3. verify the internal HMAC assertion and consume its nonce before membership/resource lookups, preserving the existing replay protections;
4. derive the Cloudflare Access issuer/subject only from those verified signed claims and resolve the linked Supabase issuer/subject from the approved tenant identity-link record in D1; never accept either pair from request body or query parameters;
5. check tenant membership, active tenant/site and exact site/observation read grants inside the resolver query;
6. invoke the resolver with a fixed server-side purpose and bounded expected metric/unit/protocol selectors;
7. add only the exact route to the gateway allowlist and private Worker path contract, with negative tests for alternate paths, query strings, wrong methods, missing identity links, replay and cross-tenant access;
8. adapt model capability assessment to consume only the server-generated envelope, never caller-supplied evidence references.

## 5. Release boundary

Keep PR #439 and this crosswalk draft/stacked until the issuer propagation, private API and gateway integration are implemented and exact-head tests pass. Remote D1, Cloudflare Access, identity bootstrap, secrets, migrations, deployment and production promotion remain separate human-reviewed release gates.

No remote resource, secret, migration, route, deployment, paid service or domain is provisioned by this work.
