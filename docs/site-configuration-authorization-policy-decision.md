# Site configuration authorization policy decision

Status: recommended policy for reviewer decision; no runtime authorization changes are made by this document.

## Decision requested

Resolve the dormant site-configuration writer's permission mismatch without silently widening tenant grants or weakening tenant/site isolation.

## Observed implementation facts

- `tenant_site_configurations` is an append-only, versioned site configuration history; creating a new row does not create a new site.
- `createSiteConfiguration` currently requires an active `tenant_owner` or `tenant_admin` membership and exactly one `site/create` grant.
- The site-creation transaction initially grants the creating owner only `site/read`.
- The grant action vocabulary includes `read`, `create`, `update`, `delete`, `ingest`, and `manage_members`; there is no dedicated `configure` action.
- Existing site-scoped mutation guards in migration 0033 use active tenant owner/admin authority plus an exact `site/read` grant at the database mutation boundary.
- The configuration writer is not routed from the tenant API index and is not enabled.

## Recommended least-privilege policy

**Configuration submission:** require all of the following:

1. Active tenant and active site, checked at the D1 mutation boundary.
2. Active `tenant_owner` or `tenant_admin` membership for the verified actor.
3. Exactly one active, exact `site/read` grant for that actor and site.
4. Exactly one approved identity-link record matching the independently verified Supabase issuer+subject and Cloudflare Access issuer+subject for that tenant.
5. Canonical validation of the snapshot and every referenced asset against the same tenant and site.
6. An atomic D1 batch that rechecks conditions 1–4 and writes the idempotency reservation, immutable snapshot, submitted event, audit event, and completed response.

This mirrors the established site-scoped mutation pattern in migration 0033. It does not treat `site/read` alone as write authority: the active owner/admin role is independently required. It avoids granting the broad generic `site/create` action merely to unlock a configuration-version write, and avoids introducing a new permission vocabulary/table before there is a demonstrated need.

**Reviewer authority:** continue to require the dedicated `tenant_site_configuration_reviewers` assignment, active reviewer membership, exact `site/read` grant, and actor != snapshot creator. A source reviewer assignment must not confer configuration-review rights.

**Withdrawal:** permit only the original snapshot creator or an active tenant owner/admin with the exact site-read grant, while the latest configuration event is `submitted_for_review`. Withdrawal is terminal for that snapshot. Never withdraw an approved, rejected, withdrawn, or superseded snapshot.

**Future delegated editors:** if non-admin operators need to submit configurations, introduce a dedicated site-configuration-writer assignment with its own append-only lifecycle and independent authorization. Do not overload the generic `site/create` grant or infer write authority from read access.

## Required implementation changes if this recommendation is accepted

- Change the dormant pure authorization helper from `action=create` to a fixed configuration-submission decision that requires active owner/admin membership plus exactly one exact `site/read` grant.
- Change the preflight query and every atomic D1 statement to recheck the exact active tenant, active site, active membership role, exact site-read grant, and exact approved identity-link tuple.
- Extend `createSiteConfiguration` to accept only the already verified identity-link tuple from request context; never accept identity claims from the request body.
- Bind the identity-link check inside the same batch as the snapshot, event, audit, and idempotency writes. A preflight-only check is insufficient because the link may be revoked before commit.
- Resolve asset IDs against canonical `assets` rows using exact `tenant_id`, `site_id`, and explicitly allowed lifecycle statuses. Reject unknown, cross-tenant, cross-site, inactive/retired, or ambiguous references. Do not infer calibration, source verification, or operational readiness from asset status.
- Keep all routes dormant until gateway forwarding, independent Supabase JWT verification, verified Access envelope, exact approved identity link, route-level tests, and atomic failure/race tests are complete.

## Required tests

- Owner with exact site-read grant can submit; owner without grant cannot.
- Admin with exact site-read grant can submit; admin without grant cannot.
- Operator/analyst/viewer/service is denied even if a site-read grant exists.
- Generic site-create grant without active owner/admin + site-read does not authorize configuration submission.
- Missing, pending, revoked, duplicate, wrong-tenant, wrong-Supabase-identity, or wrong-Access-identity link is denied.
- Identity-link revocation between preflight and D1 batch prevents the write.
- Site deactivation, tenant suspension, membership revocation, or site-read grant revocation between preflight and batch prevents the write.
- Asset ID cross-tenant/site, unknown, inactive, retired, and allowed unconfigured/active cases follow explicit policy.
- Withdrawal creator/admin rules and every terminal-state rejection.
- Idempotency exact replay, changed request conflict, concurrent identical requests, and injected failure at each batch statement leave no partial records.

## Non-goals and release gate

This decision does not create or modify grants, change migrations, add routes, migrate production D1, deploy Workers, or approve release. It is a recommendation for an explicit reviewer decision. Until accepted and implemented with exact-head tests, the configuration writer remains dormant.