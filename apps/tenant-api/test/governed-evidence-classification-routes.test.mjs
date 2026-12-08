import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, generateKeyPairSync, sign, webcrypto } from "node:crypto";
globalThis.crypto ??= webcrypto;
import worker from "../src/index.mjs";

const SECRET = "test-only-internal-secret-with-32-bytes-minimum";
const ISSUER = "https://example.cloudflareaccess.com";
const SUBJECT = "classification-owner";
const TENANT = "tenant-a";
const SITE = "site-a";
const CAPABILITY = "capability-a";
const SUPABASE_ISSUER = "https://supabase.example/auth/v1";
const { privateKey: supabasePrivateKey, publicKey: supabasePublicKey } =
  generateKeyPairSync("rsa", { modulusLength: 2048 });
const supabaseJwk = { ...supabasePublicKey.export({ format: "jwk" }),
  kid: "classification-test-key", use: "sig", alg: "RS256", key_ops: ["verify"] };
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => new Response(JSON.stringify({ keys: [supabaseJwk] }), {
  status: 200, headers: { "content-type": "application/json" },
});
test.after(() => { globalThis.fetch = originalFetch; });
function supabaseToken(subject = "supabase-classification-owner") {
  const now = Math.floor(Date.now() / 1000);
  const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode({ alg: "RS256", typ: "JWT", kid: "classification-test-key" });
  const payload = encode({ iss: SUPABASE_ISSUER, aud: "authenticated", sub: subject,
    role: "authenticated", iat: now, exp: now + 300 });
  const input = header + "." + payload;
  return input + "." + sign("RSA-SHA256", Buffer.from(input), supabasePrivateKey).toString("base64url");
}

class ClassificationRouteDB {
  constructor() { this.calls = []; this.batchCalls = []; this.ledger = null; }
  prepare(sql) {
    const db = this;
    return {
      bind(...args) {
        return {
          sql, args,
          async all() {
            db.calls.push({ sql, args });
            if (sql.includes("FROM tenant_identity_link_requests"))
              return { results: [{ id: "identity-link-route" }] };
            if (sql.includes("FROM tenant_memberships m JOIN tenants t")) {
              if (sql.includes("JOIN sites s ON s.tenant_id=m.tenant_id AND s.id=?"))
                return { results: [{ role: "tenant_admin" }] };
              return { results: [{
                subject: SUBJECT, tenant_id: TENANT, role: "tenant_admin",
                membership_status: "active", tenant_status: "active",
              }] };
            }
            if (sql.includes("FROM tenant_resource_grants")) {
              if (sql.includes("SELECT 1 AS allowed")) return { results: [{ allowed: 1 }] };
              return { results: [{
                subject: SUBJECT, tenant_id: TENANT, resource_type: "site",
                resource_id: SITE, action: "read",
              }] };
            }
            if (sql.includes("source_capability_evidence_classification_create_requests"))
              return { results: db.ledger ? [db.ledger] : [] };
            if (sql.includes("FROM source_capabilities c JOIN sources src"))
              return { results: [{
                id: CAPABILITY, tenant_id: TENANT, site_id: SITE, source_id: "source-a",
                asset_id: null, version: 1, status: "approved", verification_status: "verified",
              }] };
            if (sql.includes("FROM source_capability_events"))
              return { results: [{ event_type: "approved" }] };
            throw new Error("unexpected classification route SQL: " + sql);
          },
          async run() {
            db.calls.push({ sql, args });
            if (sql.includes("INSERT INTO internal_request_nonces")) return { meta: { changes: 1 } };
            throw new Error("unexpected classification route write SQL: " + sql);
          },
        };
      },
    };
  }
  async batch(statements) {
    this.batchCalls.push(statements);
    assert.equal(statements.length, 5);
    const ledger = statements[4];
    this.ledger = { request_sha256: ledger.args[6], response_json: ledger.args[11] };
    return statements.map(() => ({ success: true, meta: { changes: 1 } }));
  }
}

async function signedRequest(path, body, requestId, idempotencyKey = "classification-route-key", token = supabaseToken(), principalSubject = SUBJECT) {
  const method = "POST";
  const bodyText = JSON.stringify(body);
  const headers = new Headers({
    "content-type": "application/json",
    "x-nova-verified-subject": principalSubject,
    "x-nova-verified-issuer": ISSUER,
    "x-nova-verified-audience": "aud",
    "x-nova-gateway-issued-at": String(Math.floor(Date.now() / 1000)),
    "x-nova-request-id": requestId,
    "x-nova-idempotency-key": idempotencyKey,
    "x-nova-body-sha256": createHash("sha256").update(bodyText).digest("hex"),
  });
  if (token !== null) {
    headers.set("x-nova-supabase-access-token", token);
    headers.set("x-nova-supabase-token-sha256", createHash("sha256").update(token).digest("hex"));
  }
  const canonical = JSON.stringify(["POST", path, principalSubject, ISSUER, "aud",
    headers.get("x-nova-gateway-issued-at"), requestId,
    headers.get("x-nova-body-sha256"), headers.get("x-nova-supabase-token-sha256"), idempotencyKey]);
  headers.set("x-nova-internal-signature",
    createHmac("sha256", SECRET).update(canonical).digest("hex"));
  return new Request("https://private.internal" + path, { method, headers, body: bodyText });
}
function env(db) {
  return { ACCESS_ISSUER: ISSUER, ACCESS_AUDIENCE: "aud",
    INTERNAL_AUTH_SECRET: SECRET, SUPABASE_AUTH_ISSUER: SUPABASE_ISSUER,
    SUPABASE_AUTH_AUDIENCE: "authenticated", DB: db };
}
const createPath = `/internal/v1/tenants/${TENANT}/sites/${SITE}/source-capabilities/${CAPABILITY}/evidence-classification`;

test("classification routes reject missing independently verified Supabase identity", async () => {
  const db = new ClassificationRouteDB();
  const response = await worker.fetch(
    await signedRequest(createPath, { evidence_class: "field_observation" },
      "classification-route-missing-supabase", "classification-route-key", null),
    env(db));
  assert.equal(response.status, 401);
  assert.equal((await response.json()).error, "supabase_identity_required");
  assert.equal(db.batchCalls.length, 0);
});

test("authenticated classification creation route writes one atomic governed record", async () => {
  const db = new ClassificationRouteDB();
  const response = await worker.fetch(
    await signedRequest(createPath, { evidence_class: "field_observation" }, "classification-route-request"),
    env(db));
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(body.data.status, "submitted");
  assert.equal(body.data.evidence_class, "field_observation");
  assert.equal(body.replayed, false);
  assert.equal(db.batchCalls.length, 1);
  assert.equal(db.batchCalls[0].length, 5);
  assert.equal(db.batchCalls[0][1].sql.includes("INSERT INTO source_capability_evidence_classifications"), true);
  assert.equal(db.batchCalls[0][3].sql.includes("INSERT INTO source_capability_evidence_classification_events"), true);
});

test("classification creation route rejects extra caller-controlled scope fields", async () => {
  const db = new ClassificationRouteDB();
  const response = await worker.fetch(
    await signedRequest(createPath, {
      evidence_class: "field_observation", tenant_id: "tenant-attacker", site_id: "site-attacker",
    }, "classification-route-invalid"),
    env(db));
  assert.equal(response.status, 422);
  assert.equal((await response.json()).error, "classification_request_invalid");
  assert.equal(db.batchCalls.length, 0);
});


class ClassificationEventRouteDB {
  constructor(previousEvent) {
    this.previousEvent = previousEvent;
    this.calls = [];
    this.batchCalls = [];
    this.ledger = null;
  }
  prepare(sql) {
    const db = this;
    return {
      bind(...args) {
        return {
          sql, args,
          async all() {
            db.calls.push({ sql, args });
            if (sql.includes("FROM tenant_identity_link_requests"))
              return { results: [{ id: "identity-link-reviewer" }] };
            if (sql.includes("FROM tenant_memberships m JOIN tenants t")) {
              if (sql.includes("JOIN sites s"))
                return { results: [{ subject: "classification-reviewer" }] };
              return { results: [{
                subject: "classification-reviewer", tenant_id: TENANT, role: "viewer",
                membership_status: "active", tenant_status: "active",
              }] };
            }
            if (sql.includes("FROM tenant_resource_grants")) {
              if (sql.includes("SELECT 1 AS allowed")) return { results: [{ allowed: 1 }] };
              return { results: [{
                subject: "classification-reviewer", tenant_id: TENANT, resource_type: "site",
                resource_id: SITE, action: "read",
              }] };
            }
            if (sql.includes("FROM tenant_source_reviewers"))
              return { results: [{ allowed: 1 }] };
            if (sql.includes("FROM source_capability_evidence_classifications"))
              return { results: [{
                id: "classification-a", tenant_id: TENANT, site_id: SITE,
                source_id: "source-a", capability_id: CAPABILITY, capability_version: 1,
                classification_sha256: "a".repeat(64), created_by_subject: SUBJECT,
              }] };
            if (sql.includes("source_capability_evidence_classification_event_requests"))
              return { results: db.ledger ? [db.ledger] : [] };
            if (sql.includes("FROM source_capability_evidence_classification_events"))
              return { results: [{ event_type: db.previousEvent }] };
            throw new Error("unexpected classification event route SQL: " + sql);
          },
          async run() {
            db.calls.push({ sql, args });
            if (sql.includes("INSERT INTO internal_request_nonces")) return { meta: { changes: 1 } };
            throw new Error("unexpected classification event route write SQL: " + sql);
          },
        };
      },
    };
  }
  async batch(statements) {
    this.batchCalls.push(statements);
    assert.equal(statements.length, 3);
    const ledger = statements[2];
    this.ledger = { request_sha256: ledger.args[7], response_json: ledger.args[10] };
    return statements.map(() => ({ success: true, meta: { changes: 1 } }));
  }
}

for (const scenario of [
  { action: "approve", previous: "submitted", body: {}, expected: "approved" },
  { action: "reject", previous: "submitted", body: { reason: "Evidence scope needs correction" }, expected: "rejected" },
  { action: "revoke", previous: "approved", body: { reason: "Evidence approval is no longer valid" }, expected: "revoked" },
]) {
  test(`authenticated classification ${scenario.action} route records an atomic reviewer event`, async () => {
    const db = new ClassificationEventRouteDB(scenario.previous);
    const path = `/internal/v1/tenants/${TENANT}/sites/${SITE}/source-evidence-classifications/classification-a/${scenario.action}`;
    const response = await worker.fetch(
      await signedRequest(path, scenario.body, `classification-route-${scenario.action}`,
        `classification-${scenario.action}-key`, supabaseToken("supabase-classification-reviewer"),
        "classification-reviewer"),
      env(db));
    const body = await response.clone().json();
    assert.equal(response.status, 201, JSON.stringify({ body, calls: db.calls.map(call => call.sql) }));
    assert.equal(body.data.event_type, scenario.expected);
    assert.equal(body.data.status, scenario.expected);
    assert.equal(body.replayed, false);
    assert.equal(db.batchCalls.length, 1);
    assert.equal(db.batchCalls[0].length, 3);
    assert.equal(db.batchCalls[0][0].sql.includes("INSERT INTO audit_events"), true);
    assert.equal(db.batchCalls[0][1].sql.includes("INSERT INTO source_capability_evidence_classification_events"), true);
    assert.equal(db.batchCalls[0][2].sql.includes("INSERT INTO source_capability_evidence_classification_event_requests"), true);
  });
}
