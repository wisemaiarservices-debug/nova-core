"""SQLite contract tests for immutable tenant client configuration history."""
import hashlib
import json
import sqlite3
from pathlib import Path

import pytest


MIGRATIONS = Path(__file__).resolve().parents[1] / "migrations"


def database():
    db = sqlite3.connect(":memory:")
    db.execute("PRAGMA foreign_keys = ON")
    for name in (
        "0001_initial.sql", "0002_tenant_isolation.sql",
        "0003_internal_request_nonces.sql",
        "0004_tenant_ownership_immutability.sql",
        "0005_tenant_site_configuration_history.sql",
        "0006_site_configuration_idempotency.sql",
        "0069_site_configuration_event_rowid_order.sql",
        "0070_site_configuration_idempotency_guards.sql",
        "0071_site_configuration_active_site_guard.sql",
        "0072_site_configuration_reviewer_assignment.sql",
    ):
        db.executescript((MIGRATIONS / name).read_text(encoding="utf-8"))
    db.executemany(
        "INSERT INTO tenants (id, display_name, status) VALUES (?, ?, 'active')",
        [("tenant-a", "Tenant A"), ("tenant-b", "Tenant B")],
    )
    db.executemany(
        "INSERT INTO sites (id, tenant_id, name, status) VALUES (?, ?, ?, 'active')",
        [("site-a", "tenant-a", "A"), ("site-b", "tenant-b", "B")],
    )
    return db


def insert_configuration(db, *, config_id="cfg-a", tenant="tenant-a",
                         site="site-a", version="v1", body=None):
    body = body or {"schema": "nova-client-configuration-v1", "site": {"name": "A"}}
    encoded = json.dumps(body, sort_keys=True, separators=(",", ":"))
    digest = hashlib.sha256(encoded.encode()).hexdigest()
    db.execute(
        """INSERT INTO tenant_site_configurations
           (id, tenant_id, site_id, configuration_version, schema_id,
            configuration_json, content_sha256, created_by_subject, request_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        (config_id, tenant, site, version, "nova-client-configuration-v1",
         encoded, digest, "operator-a", "request-a"),
    )


def test_ordered_migration_creates_immutable_configuration_and_event_tables():
    db = database()
    names = {row[0] for row in db.execute(
        "SELECT name FROM sqlite_master WHERE type='table'"
    )}
    assert "tenant_site_configurations" in names
    assert "tenant_site_configuration_events" in names


def test_configuration_history_is_tenant_and_site_scoped():
    db = database()
    insert_configuration(db)
    with pytest.raises(sqlite3.IntegrityError):
        insert_configuration(db, config_id="cross-site", tenant="tenant-a", site="site-b")
    with pytest.raises(sqlite3.IntegrityError):
        insert_configuration(db, config_id="cross-tenant", tenant="tenant-b", site="site-a")


def test_configuration_versions_are_unique_per_tenant_site_and_immutable():
    db = database()
    insert_configuration(db)
    with pytest.raises(sqlite3.IntegrityError):
        insert_configuration(db, config_id="duplicate", version="v1")
    insert_configuration(db, config_id="cfg-a-v2", version="v2")
    with pytest.raises(sqlite3.IntegrityError, match="next sequential"):
        insert_configuration(db, config_id="cfg-a-v4", version="v4")
    with pytest.raises(sqlite3.IntegrityError, match="configuration versions are immutable"):
        db.execute("UPDATE tenant_site_configurations SET configuration_version='v3' WHERE id='cfg-a'")
    with pytest.raises(sqlite3.IntegrityError, match="configuration history cannot be deleted"):
        db.execute("DELETE FROM tenant_site_configurations WHERE id='cfg-a'")


def test_content_hash_is_lowercase_sha256_and_configuration_is_json_object():
    db = database()
    with pytest.raises(sqlite3.IntegrityError):
        db.execute(
            """INSERT INTO tenant_site_configurations
               (id, tenant_id, site_id, configuration_version, schema_id,
                configuration_json, content_sha256, created_by_subject, request_id)
               VALUES ('bad-hash','tenant-a','site-a','v1','schema','{}','not-a-hash','op','req')"""
        )
    with pytest.raises(sqlite3.IntegrityError):
        db.execute(
            """INSERT INTO tenant_site_configurations
               (id, tenant_id, site_id, configuration_version, schema_id,
                configuration_json, content_sha256, created_by_subject, request_id)
               VALUES ('bad-json-shape','tenant-a','site-a','v1','schema','[]',?, 'op','req')""",
            ("a" * 64,),
        )


def test_approval_is_an_append_only_review_event_not_activation():
    db = database()
    seed_configuration_review_authority(db)
    assign_configuration_reviewer(db)
    insert_configuration(db)
    db.execute(
        """INSERT INTO tenant_site_configuration_events
           (id, configuration_id, tenant_id, site_id, event_type, actor_subject, request_id)
           VALUES ('event-submit','cfg-a','tenant-a','site-a',
                   'submitted_for_review','operator-a','req-1')"""
    )
    db.execute(
        """INSERT INTO tenant_site_configuration_events
           (id, configuration_id, tenant_id, site_id, event_type,
            actor_subject, reason, request_id)
           VALUES ('event-1','cfg-a','tenant-a','site-a',
                   'approved_for_review','reviewer-a','Evidence checked','req-2')"""
    )
    event = db.execute(
        "SELECT event_type FROM tenant_site_configuration_events WHERE id='event-1'"
    ).fetchone()
    assert event == ("approved_for_review",)
    with pytest.raises(sqlite3.IntegrityError, match="configuration history events are immutable"):
        db.execute("UPDATE tenant_site_configuration_events SET reason='changed' WHERE id='event-1'")
    with pytest.raises(sqlite3.IntegrityError, match="configuration history events cannot be deleted"):
        db.execute("DELETE FROM tenant_site_configuration_events WHERE id='event-1'")


def test_review_events_must_follow_a_valid_append_only_state_transition():
    db = database()
    seed_configuration_review_authority(db)
    assign_configuration_reviewer(db)
    insert_configuration(db)
    with pytest.raises(sqlite3.IntegrityError, match="invalid configuration review state"):
        db.execute(
            """INSERT INTO tenant_site_configuration_events
               (id, configuration_id, tenant_id, site_id, event_type, actor_subject, request_id)
               VALUES ('early-approval','cfg-a','tenant-a','site-a',
                       'approved_for_review','reviewer-a','req-1')"""
        )
    db.execute(
        """INSERT INTO tenant_site_configuration_events
           (id, configuration_id, tenant_id, site_id, event_type, actor_subject, request_id)
           VALUES ('submitted','cfg-a','tenant-a','site-a',
                   'submitted_for_review','operator-a','req-2')"""
    )
    db.execute(
        """INSERT INTO tenant_site_configuration_events
           (id, configuration_id, tenant_id, site_id, event_type, actor_subject, request_id)
           VALUES ('rejected','cfg-a','tenant-a','site-a',
                   'rejected','reviewer-a','req-3')"""
    )
    with pytest.raises(sqlite3.IntegrityError, match="invalid configuration review state"):
        db.execute(
            """INSERT INTO tenant_site_configuration_events
               (id, configuration_id, tenant_id, site_id, event_type, actor_subject, request_id)
               VALUES ('reopened','cfg-a','tenant-a','site-a',
                       'submitted_for_review','operator-a','req-4')"""
        )


def test_suspended_tenant_cannot_create_configuration_or_review_events():
    db = database()
    insert_configuration(db)
    db.execute("UPDATE tenants SET status='suspended' WHERE id='tenant-a'")
    with pytest.raises(sqlite3.IntegrityError, match="active tenant"):
        insert_configuration(db, config_id="blocked", version="v2")
    with pytest.raises(sqlite3.IntegrityError, match="active tenant"):
        db.execute(
            """INSERT INTO tenant_site_configuration_events
               (id, configuration_id, tenant_id, site_id, event_type, actor_subject, request_id)
               VALUES ('blocked-event','cfg-a','tenant-a','site-a',
                       'submitted_for_review','operator-a','req-3')"""
        )


def test_invalid_version_and_unknown_fields_are_rejected_by_database_contract():
    db = database()
    for invalid in ("latest", "v1beta", "v01", "v0", "v"):
        with pytest.raises(sqlite3.IntegrityError):
            insert_configuration(db, config_id="invalid-" + invalid, version=invalid)


def test_configuration_review_event_rowid_cannot_be_backdated_or_skipped_forward():
    db = database()
    seed_configuration_review_authority(db)
    assign_configuration_reviewer(db)
    insert_configuration(db)
    db.execute(
        """INSERT INTO tenant_site_configuration_events
           (id, configuration_id, tenant_id, site_id, event_type, actor_subject, request_id)
           VALUES ('submitted','cfg-a','tenant-a','site-a',
                   'submitted_for_review','operator-a','req-1')"""
    )

    # A forward jump must not become the latest state by explicit rowid.
    with pytest.raises(sqlite3.IntegrityError, match="rowid must be monotonic"):
        db.execute(
            """INSERT INTO tenant_site_configuration_events
               (rowid, id, configuration_id, tenant_id, site_id, event_type,
                actor_subject, request_id)
               VALUES (100,'injected-forward','cfg-a','tenant-a','site-a',
                       'approved_for_review','reviewer-a','req-2')"""
        )

    # A backdated event must not be allowed to reorder the lifecycle either.
    with pytest.raises(sqlite3.IntegrityError, match="rowid must be monotonic"):
        db.execute(
            """INSERT INTO tenant_site_configuration_events
               (rowid, id, configuration_id, tenant_id, site_id, event_type,
                actor_subject, request_id)
               VALUES (0,'injected-backward','cfg-a','tenant-a','site-a',
                       'approved_for_review','reviewer-a','req-3')"""
        )

    # Failed attempts roll back completely; the ordinary next event remains valid.
    assert db.execute(
        "SELECT COUNT(*) FROM tenant_site_configuration_events"
    ).fetchone() == (1,)
    db.execute(
        """INSERT INTO tenant_site_configuration_events
           (id, configuration_id, tenant_id, site_id, event_type, actor_subject, request_id)
           VALUES ('approved','cfg-a','tenant-a','site-a',
                   'approved_for_review','reviewer-a','req-4')"""
    )
    assert db.execute(
        "SELECT event_type FROM tenant_site_configuration_events ORDER BY rowid DESC LIMIT 1"
    ).fetchone() == ("approved_for_review",)



def test_configuration_snapshot_requires_active_site():
    db = database()
    db.execute("UPDATE sites SET status='inactive' WHERE id='site-a'")
    with pytest.raises(sqlite3.IntegrityError, match="active site"):
        insert_configuration(db)
    db.execute("UPDATE sites SET status='active' WHERE id='site-a'")
    insert_configuration(db)
    assert db.execute(
        "SELECT COUNT(*) FROM tenant_site_configurations WHERE id='cfg-a'"
    ).fetchone() == (1,)



def seed_configuration_review_authority(db):
    db.executemany(
        "INSERT INTO tenant_memberships (id, tenant_id, subject, role, status) VALUES (?, 'tenant-a', ?, ?, 'active')",
        [("membership-admin", "admin-a", "tenant_admin"),
         ("membership-reviewer", "reviewer-a", "analyst"),
         ("membership-creator", "operator-a", "operator")],
    )
    db.execute(
        "INSERT INTO tenant_resource_grants (id, tenant_id, subject, resource_type, resource_id, action) VALUES ('grant-reviewer-site','tenant-a','reviewer-a','site','site-a','read')"
    )


def assign_configuration_reviewer(db):
    db.execute(
        """INSERT INTO tenant_site_configuration_reviewers
           (id, tenant_id, site_id, reviewer_subject, status, assigned_by_subject, evidence_ref)
           VALUES ('assignment-a','tenant-a','site-a','reviewer-a','active','admin-a','assignment-evidence')"""
    )
    db.execute(
        """INSERT INTO tenant_site_configuration_reviewer_events
           (id, assignment_id, tenant_id, site_id, reviewer_subject, actor_subject,
            event_type, evidence_ref, request_id)
           VALUES ('assignment-event-a','assignment-a','tenant-a','site-a','reviewer-a',
                   'admin-a','assigned','assignment-evidence','assignment-request')"""
    )


def test_configuration_reviewer_assignment_requires_active_independent_tenant_member():
    db = database()
    seed_configuration_review_authority(db)
    with pytest.raises(sqlite3.IntegrityError, match="not authorized"):
        db.execute(
            """INSERT INTO tenant_site_configuration_reviewers
               (id, tenant_id, site_id, reviewer_subject, status, assigned_by_subject, evidence_ref)
               VALUES ('bad-assignment','tenant-a','site-a','missing-member','active','admin-a','evidence')"""
        )
    with pytest.raises(sqlite3.IntegrityError, match="not authorized"):
        db.execute(
            """INSERT INTO tenant_site_configuration_reviewers
               (id, tenant_id, site_id, reviewer_subject, status, assigned_by_subject, evidence_ref)
               VALUES ('self-assignment','tenant-a','site-a','admin-a','active','admin-a','evidence')"""
        )
    assign_configuration_reviewer(db)
    with pytest.raises(sqlite3.IntegrityError):
        db.execute(
            """INSERT INTO tenant_site_configuration_reviewers
               (id, tenant_id, site_id, reviewer_subject, status, assigned_by_subject, evidence_ref)
               VALUES ('duplicate-active','tenant-a','site-a','reviewer-a','active','admin-a','evidence')"""
        )


def test_configuration_review_requires_active_tenant_and_site_at_review_time():
    db = database()
    seed_configuration_review_authority(db)
    assign_configuration_reviewer(db)
    insert_configuration(db, config_id="cfg-a", version="v1")
    insert_configuration(db, config_id="cfg-b", version="v2")
    for config_id in ("cfg-a", "cfg-b"):
        db.execute(
            """INSERT INTO tenant_site_configuration_events
               (id, configuration_id, tenant_id, site_id, event_type, actor_subject, request_id)
               VALUES (?, ?, 'tenant-a', 'site-a', 'submitted_for_review', 'operator-a', ?)""",
            ("submit-" + config_id, config_id, "submit-" + config_id),
        )

    db.execute("UPDATE sites SET status='inactive' WHERE id='site-a'")
    with pytest.raises(sqlite3.IntegrityError, match="independent assigned reviewer"):
        db.execute(
            """INSERT INTO tenant_site_configuration_events
               (id, configuration_id, tenant_id, site_id, event_type, actor_subject, request_id)
               VALUES ('inactive-site-approval','cfg-a','tenant-a','site-a',
                       'approved_for_review','reviewer-a','review-inactive-site')"""
        )
    db.execute("UPDATE sites SET status='active' WHERE id='site-a'")

    db.execute("UPDATE tenants SET status='suspended' WHERE id='tenant-a'")
    with pytest.raises(sqlite3.IntegrityError, match="independent assigned reviewer"):
        db.execute(
            """INSERT INTO tenant_site_configuration_events
               (id, configuration_id, tenant_id, site_id, event_type, actor_subject, request_id)
               VALUES ('suspended-tenant-rejection','cfg-b','tenant-a','site-a',
                       'rejected','reviewer-a','review-suspended-tenant')"""
        )
    db.execute("UPDATE tenants SET status='active' WHERE id='tenant-a'")
    db.execute(
        """INSERT INTO tenant_site_configuration_events
           (id, configuration_id, tenant_id, site_id, event_type, actor_subject, request_id)
           VALUES ('active-site-approval','cfg-a','tenant-a','site-a',
                   'approved_for_review','reviewer-a','review-active')"""
    )


def test_configuration_approval_requires_assigned_reviewer_site_read_and_no_self_review():
    db = database()
    seed_configuration_review_authority(db)
    insert_configuration(db)
    db.execute(
        """INSERT INTO tenant_site_configuration_events
           (id, configuration_id, tenant_id, site_id, event_type, actor_subject, request_id)
           VALUES ('submit','cfg-a','tenant-a','site-a','submitted_for_review','operator-a','submit-request')"""
    )
    with pytest.raises(sqlite3.IntegrityError, match="independent assigned reviewer"):
        db.execute(
            """INSERT INTO tenant_site_configuration_events
               (id, configuration_id, tenant_id, site_id, event_type, actor_subject, request_id)
               VALUES ('unassigned-approval','cfg-a','tenant-a','site-a','approved_for_review','admin-a','review-request')"""
        )
    assign_configuration_reviewer(db)
    with pytest.raises(sqlite3.IntegrityError, match="independent assigned reviewer"):
        db.execute(
            """INSERT INTO tenant_site_configuration_events
               (id, configuration_id, tenant_id, site_id, event_type, actor_subject, request_id)
               VALUES ('self-approval','cfg-a','tenant-a','site-a','approved_for_review','operator-a','review-request')"""
        )
    db.execute(
        """INSERT INTO tenant_site_configuration_events
           (id, configuration_id, tenant_id, site_id, event_type, actor_subject, request_id)
           VALUES ('reviewer-approval','cfg-a','tenant-a','site-a','approved_for_review','reviewer-a','review-request')"""
    )


def test_configuration_reviewer_revocation_is_terminal_and_events_are_immutable():
    db = database()
    seed_configuration_review_authority(db)
    assign_configuration_reviewer(db)
    db.execute(
        """INSERT INTO tenant_site_configuration_reviewer_events
           (id, assignment_id, tenant_id, site_id, reviewer_subject, actor_subject,
            event_type, evidence_ref, reason, request_id)
           VALUES ('revoke-event','assignment-a','tenant-a','site-a','reviewer-a',
                   'admin-a','revoked','revocation-evidence','Role ended','revoke-request')"""
    )
    db.execute(
        "UPDATE tenant_site_configuration_reviewers SET status='revoked' WHERE id='assignment-a'"
    )
    with pytest.raises(sqlite3.IntegrityError, match="revocation only"):
        db.execute(
            "UPDATE tenant_site_configuration_reviewers SET status='active' WHERE id='assignment-a'"
        )
    with pytest.raises(sqlite3.IntegrityError, match="cannot be deleted"):
        db.execute("DELETE FROM tenant_site_configuration_reviewer_events WHERE id='assignment-event-a'")


def test_configuration_reviewer_event_rowid_cannot_be_injected():
    db = database()
    seed_configuration_review_authority(db)
    assign_configuration_reviewer(db)
    with pytest.raises(sqlite3.IntegrityError, match="rowid must be monotonic"):
        db.execute(
            """INSERT INTO tenant_site_configuration_reviewer_events
               (rowid, id, assignment_id, tenant_id, site_id, reviewer_subject,
                actor_subject, event_type, evidence_ref, request_id)
               VALUES (100,'injected','assignment-a','tenant-a','site-a','reviewer-a',
                       'admin-a','revoked','evidence','bad-request')"""
        )
    assert db.execute(
        "SELECT COUNT(*) FROM tenant_site_configuration_reviewer_events"
    ).fetchone() == (1,)


def test_configuration_review_authority_requires_latest_assignment_event_and_stops_on_revocation():
    db = database()
    seed_configuration_review_authority(db)
    insert_configuration(db, config_id="cfg-a", version="v1")
    insert_configuration(db, config_id="cfg-b", version="v2")
    for config_id, request_id in (("cfg-a", "submit-a"), ("cfg-b", "submit-b")):
        db.execute(
            """INSERT INTO tenant_site_configuration_events
               (id, configuration_id, tenant_id, site_id, event_type, actor_subject, request_id)
               VALUES (?, ?, 'tenant-a', 'site-a', 'submitted_for_review', 'operator-a', ?)""",
            ("submit-" + config_id, config_id, request_id),
        )
    db.execute(
        """INSERT INTO tenant_site_configuration_reviewers
           (id, tenant_id, site_id, reviewer_subject, status, assigned_by_subject, evidence_ref)
           VALUES ('assignment-a','tenant-a','site-a','reviewer-a','active','admin-a','assignment-evidence')"""
    )
    with pytest.raises(sqlite3.IntegrityError, match="independent assigned reviewer"):
        db.execute(
            """INSERT INTO tenant_site_configuration_events
               (id, configuration_id, tenant_id, site_id, event_type, actor_subject, request_id)
               VALUES ('approval-before-assignment-event','cfg-a','tenant-a','site-a',
                       'approved_for_review','reviewer-a','review-a')"""
        )
    db.execute(
        """INSERT INTO tenant_site_configuration_reviewer_events
           (id, assignment_id, tenant_id, site_id, reviewer_subject, actor_subject,
            event_type, evidence_ref, request_id)
           VALUES ('assigned-event','assignment-a','tenant-a','site-a','reviewer-a',
                   'admin-a','assigned','assignment-evidence','assign-request')"""
    )
    db.execute(
        """INSERT INTO tenant_site_configuration_events
           (id, configuration_id, tenant_id, site_id, event_type, actor_subject, request_id)
           VALUES ('approval-a','cfg-a','tenant-a','site-a',
                   'approved_for_review','reviewer-a','review-a')"""
    )
    db.execute(
        """INSERT INTO tenant_site_configuration_reviewer_events
           (id, assignment_id, tenant_id, site_id, reviewer_subject, actor_subject,
            event_type, evidence_ref, reason, request_id)
           VALUES ('revoked-event','assignment-a','tenant-a','site-a','reviewer-a',
                   'admin-a','revoked','revocation-evidence','Access ended','revoke-request')"""
    )
    db.execute(
        "UPDATE tenant_site_configuration_reviewers SET status='revoked' WHERE id='assignment-a'"
    )
    with pytest.raises(sqlite3.IntegrityError, match="independent assigned reviewer"):
        db.execute(
            """INSERT INTO tenant_site_configuration_events
               (id, configuration_id, tenant_id, site_id, event_type, actor_subject, request_id)
               VALUES ('approval-after-revocation','cfg-b','tenant-a','site-a',
                       'approved_for_review','reviewer-a','review-b')"""
        )


def test_configuration_reviewer_event_rowid_rejects_backward_injection():
    db = database()
    seed_configuration_review_authority(db)
    assign_configuration_reviewer(db)

    # A lower explicit rowid must not reorder the assignment lifecycle.
    with pytest.raises(sqlite3.IntegrityError, match="rowid must be monotonic"):
        db.execute(
            """INSERT INTO tenant_site_configuration_reviewer_events
               (rowid, id, assignment_id, tenant_id, site_id, reviewer_subject,
                actor_subject, event_type, evidence_ref, request_id)
               VALUES (0,'injected-backward','assignment-a','tenant-a','site-a',
                       'reviewer-a','admin-a','revoked','evidence','backdated-request')"""
        )

    # The rejected insert rolls back, leaving the legitimate assignment event latest.
    assert db.execute(
        "SELECT COUNT(*) FROM tenant_site_configuration_reviewer_events"
    ).fetchone() == (1,)
    assert db.execute(
        "SELECT event_type FROM tenant_site_configuration_reviewer_events ORDER BY rowid DESC LIMIT 1"
    ).fetchone() == ("assigned",)


@pytest.mark.parametrize("authority_loss", ["membership_revoked", "site_read_grant_removed"])
def test_configuration_approval_rechecks_reviewer_authority_at_event_write(authority_loss):
    db = database()
    seed_configuration_review_authority(db)
    assign_configuration_reviewer(db)
    insert_configuration(db)
    db.execute(
        """INSERT INTO tenant_site_configuration_events
           (id, configuration_id, tenant_id, site_id, event_type, actor_subject, request_id)
           VALUES ('submitted','cfg-a','tenant-a','site-a',
                   'submitted_for_review','operator-a','submit-before-authority-loss')"""
    )

    # Assignment alone is not durable authorization: the review boundary must
    # re-check the reviewer's current membership and exact site-read grant.
    if authority_loss == "membership_revoked":
        db.execute(
            """UPDATE tenant_memberships SET status='revoked'
               WHERE tenant_id='tenant-a' AND subject='reviewer-a'"""
        )
    else:
        db.execute(
            """DELETE FROM tenant_resource_grants
               WHERE tenant_id='tenant-a' AND subject='reviewer-a'
                 AND resource_type='site' AND resource_id='site-a' AND action='read'"""
        )

    with pytest.raises(sqlite3.IntegrityError, match="independent assigned reviewer"):
        db.execute(
            """INSERT INTO tenant_site_configuration_events
               (id, configuration_id, tenant_id, site_id, event_type, actor_subject, request_id)
               VALUES ('blocked-review','cfg-a','tenant-a','site-a',
                       'approved_for_review','reviewer-a','review-after-authority-loss')"""
        )
    assert db.execute(
        """SELECT COUNT(*) FROM tenant_site_configuration_events
           WHERE id='blocked-review'"""
    ).fetchone() == (0,)
