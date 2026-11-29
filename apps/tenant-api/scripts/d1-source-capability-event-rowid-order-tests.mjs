import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

const args = [
  "--yes", "wrangler@4.13.2", "d1", "execute", "DB", "--local",
  "--config", "wrangler.d1-test.toml", "--persist-to", "./.wrangler-d1-test",
  "--command",
];
const q = value => "'" + String(value).replaceAll("'", "''") + "'";
function execute(label, sql, expectedError = null) {
  const result = spawnSync("npx", [...args, sql], { encoding: "utf8" });
  const output = (result.stdout || "") + "\n" + (result.stderr || "");
  if (expectedError) {
    assert.notEqual(result.status, 0, label + " unexpectedly succeeded\n" + output);
    assert.match(output, new RegExp(expectedError), label + " failed for an unexpected reason\n" + output);
    console.log("Rejected as expected: " + label);
    return output;
  }
  assert.equal(result.status, 0, label + " failed\n" + output);
  console.log("Passed: " + label);
  return output;
}

const capabilityId = "capability-http-grant";
const reviewer = "ci-measurement-reviewer";
for (const [kind, rowid] of [["backdated", 0], ["forward-injected", 999]]) {
  const eventId = "event-ci-capability-rowid-" + kind;
  const requestId = "req-ci-capability-rowid-" + kind;
  execute("audit attempted capability revocation " + kind, `
    INSERT INTO audit_events
      (id,tenant_id,actor_type,actor_id,action,entity_type,entity_id,occurred_at,request_id,details_json)
    VALUES (${q("audit-ci-capability-rowid-" + kind)},'tenant-http-a','operator',${q(reviewer)},
      'source_capability.revoked','source_capability',${q(capabilityId)},
      strftime('%Y-%m-%dT%H:%M:%fZ','now'),${q(requestId)},'{}')
  `);
  execute("reject " + kind + " capability lifecycle rowid", `
    INSERT INTO source_capability_events
      (rowid,id,capability_id,tenant_id,site_id,source_id,actor_subject,event_type,evidence_ref,reason,request_id)
    VALUES (${rowid},${q(eventId)},${q(capabilityId)},'tenant-http-a','site-http-a',
      'source-http-grant',${q(reviewer)},'revoked','fixture:capability-rowid-order',
      'CI lifecycle ordering regression',${q(requestId)})
  `, "source capability event rowid must be monotonic");
}

const state = execute("confirm rejected capability event rowids preserve approved state", `
  SELECT CASE WHEN
    (SELECT status FROM source_capabilities WHERE id=${q(capabilityId)})='approved'
    AND (SELECT event_type FROM source_capability_events
      WHERE capability_id=${q(capabilityId)} ORDER BY rowid DESC LIMIT 1)='approved'
    AND (SELECT COUNT(*) FROM source_capability_events
      WHERE capability_id=${q(capabilityId)} AND event_type='revoked')=0
    THEN 'ok' ELSE 'bad' END AS result
`);
assert.match(state, /"result"\s*:\s*"ok"/, "rejected rowid inserts must not persist or revoke capability; expected exact SQL result envelope\n" + state);
console.log("Source capability lifecycle rowid ordering tests passed");
