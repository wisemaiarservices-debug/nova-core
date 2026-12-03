import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, webcrypto } from "node:crypto";
globalThis.crypto ??= webcrypto;
import worker from "../src/index.mjs";

const SECRET = "test-only-internal-secret-with-32-bytes-minimum";
const ISSUER = "https://example.cloudflareaccess.com";
const SUBJECT = "classification-owner";
const TENANT = "tenant-a";
const SITE = "site-a";
const CAPABILITY = "capability-a";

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

async function signedRequest(path, body, requestId, idempotencyKey = "classification-route-key") {
  const method = "POST";
  const bodyText = JSON.stringify(body);
  const headers = new Headers({
    "content-type": "application/json",
    "x-nova-verified-subject": SUBJECT,
    "x-nova-verified-issuer": ISSUER,
    "x-nova-verified-audience": "aud",
    "x-nova-gateway-issued-at": String(Math.floor(Date.now() / 1000)),
    "x-nova-request-id": requestId,
    "x-nova-idempotency-key": idempotencyKey,
    "x-nova-body-sha256": createHash("sha256").update(bodyText).digest("hex"),
  });
  const canonical = JSON.stringify(["POST", path, SUBJECT, ISSUER, "aud",
    headers.get("x-nova-gateway-issued-at"), requestId,
    headers.get("x-nova-body-sha256"), null, idempotencyKey]);
  headers.set("x-nova-internal-signature",
    createHmac("sha256", SECRET).update(canonical).digest("hex"));
  return new Request("https://private.internal" + path, { method, headers, body: bodyText });
}
function env(db) {
  return { ACCESS_ISSUER: ISSUER, ACCESS_AUDIENCE: "aud",
    INTERNAL_AUTH_SECRET: SECRET, DB: db };
}
const createPath = `/internal/v1/tenants/${TENANT}/sites/${SITE}/source-capabilities/${CAPABILITY}/evidence-classification`;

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


const eventRouteCases = [
  ["approve", { reason: "approve route accepts no caller reason" }],
  ["reject", {}],
  ["revoke", { reason: "valid reason", actor_subject: "attacker-controlled" }],
];

for (const [eventType, invalidBody] of eventRouteCases) {
  test(`authenticated classification ${eventType} route rejects an invalid body before lifecycle writes`, async () => {
    const db = new ClassificationRouteDB();
    const path = `/internal/v1/tenants/${TENANT}/sites/${SITE}/source-evidence-classifications/classification-a/${eventType}`;
    const response = await worker.fetch(
      await signedRequest(path, invalidBody, `classification-${eventType}-invalid`),
      env(db));
    assert.equal(response.status, 422);
    assert.equal((await response.json()).error, "classification_event_request_invalid");
    assert.equal(db.batchCalls.length, 0);
    assert.equal(db.calls.some(call => call.sql.includes("source_capability_evidence_classification_events")), false);
  });
}
