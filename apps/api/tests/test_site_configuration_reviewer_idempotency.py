"""SQLite regression tests for site-configuration reviewer idempotency."""
import sqlite3
from pathlib import Path

import pytest


MIGRATIONS = Path(__file__).resolve().parents[1] / "migrations"


def database():
    db = sqlite3.connect(":memory:")
    db.execute("PRAGMA foreign_keys = ON")
    for name in (
        "0001_initial.sql",
        "0002_tenant_isolation.sql",
        "0003_internal_request_nonces.sql",
        "0004_tenant_ownership_immutability.sql",
        "0005_tenant_site_configuration_history.sql",
        "0006_site_configuration_idempotency.sql",
        "0069_site_configuration_event_rowid_order.sql",
        "0070_site_configuration_idempotency_guards.sql",
        "0071_site_configuration_active_site_guard.sql",
        "0072_site_configuration_reviewer_assignment.sql",
        "0073_site_configuration_reviewer_idempotency.sql",
    ):
        db.executescript((MIGRATIONS / name).read_text(encoding="utf-8"))
    db.execute(
        "INSERT INTO tenants (id, display_name, status) VALUES ('tenant-a', 'Tenant A', 'active')"
    )
    return db


def insert_pending(db, *, key="key-a"):
    db.execute(
        """INSERT INTO tenant_site_configuration_reviewer_idempotency
           (tenant_id, actor_subject, idempotency_key, operation, request_sha256,
            resource_id, status)
           VALUES ('tenant-a', 'owner-a', ?, 'assign_reviewer', ?, 'assignment-a', 'pending')""",
        (key, "a" * 64),
    )


def test_direct_completed_insert_is_rejected():
    db = database()
    with pytest.raises(sqlite3.IntegrityError, match="inserted pending"):
        db.execute(
            """INSERT INTO tenant_site_configuration_reviewer_idempotency
               (tenant_id, actor_subject, idempotency_key, operation, request_sha256,
                resource_id, status, response_json)
               VALUES ('tenant-a', 'owner-a', 'forged', 'assign_reviewer', ?, 'assignment-a',
                       'completed', '{"status":"active"}')""",
            ("a" * 64,),
        )
    assert db.execute(
        "SELECT COUNT(*) FROM tenant_site_configuration_reviewer_idempotency"
    ).fetchone() == (0,)


def test_pending_to_completed_transition_preserves_timestamp():
    db = database()
    insert_pending(db)
    created_at = db.execute(
        "SELECT created_at FROM tenant_site_configuration_reviewer_idempotency"
    ).fetchone()[0]
    db.execute(
        """UPDATE tenant_site_configuration_reviewer_idempotency
           SET status='completed', response_json='{"status":"active"}'
           WHERE tenant_id='tenant-a' AND actor_subject='owner-a' AND idempotency_key='key-a'"""
    )
    assert db.execute(
        "SELECT status, created_at FROM tenant_site_configuration_reviewer_idempotency"
    ).fetchone() == ("completed", created_at)


def test_pending_to_completed_cannot_rewrite_timestamp():
    db = database()
    insert_pending(db)
    with pytest.raises(sqlite3.IntegrityError, match="created_at is immutable"):
        db.execute(
            """UPDATE tenant_site_configuration_reviewer_idempotency
               SET status='completed', response_json='{"status":"active"}',
                   created_at='1900-01-01T00:00:00.000Z'
               WHERE tenant_id='tenant-a' AND actor_subject='owner-a' AND idempotency_key='key-a'"""
        )
    assert db.execute(
        "SELECT status, response_json FROM tenant_site_configuration_reviewer_idempotency"
    ).fetchone() == ("pending", None)


def test_completed_record_cannot_be_rewritten_or_reused():
    db = database()
    insert_pending(db)
    db.execute(
        """UPDATE tenant_site_configuration_reviewer_idempotency
           SET status='completed', response_json='{"status":"active"}'
           WHERE tenant_id='tenant-a' AND actor_subject='owner-a' AND idempotency_key='key-a'"""
    )
    with pytest.raises(sqlite3.IntegrityError, match="one pending-to-completed"):
        db.execute(
            """UPDATE tenant_site_configuration_reviewer_idempotency
               SET response_json='{"status":"revoked"}'
               WHERE tenant_id='tenant-a' AND actor_subject='owner-a' AND idempotency_key='key-a'"""
        )
    with pytest.raises(sqlite3.IntegrityError, match="cannot be deleted"):
        db.execute(
            """DELETE FROM tenant_site_configuration_reviewer_idempotency
               WHERE tenant_id='tenant-a' AND actor_subject='owner-a' AND idempotency_key='key-a'"""
        )


def test_idempotency_key_is_scoped_to_tenant_and_actor():
    db = database()
    insert_pending(db)
    with pytest.raises(sqlite3.IntegrityError):
        insert_pending(db)
    db.execute(
        """INSERT INTO tenant_site_configuration_reviewer_idempotency
           (tenant_id, actor_subject, idempotency_key, operation, request_sha256,
            resource_id, status)
           VALUES ('tenant-a', 'owner-b', 'key-a', 'assign_reviewer', ?, 'assignment-b', 'pending')""",
        ("b" * 64,),
    )
    assert db.execute(
        "SELECT COUNT(*) FROM tenant_site_configuration_reviewer_idempotency WHERE idempotency_key='key-a'"
    ).fetchone() == (2,)


@pytest.mark.parametrize(
    ("column", "replacement"),
    [
        ("tenant_id", "tenant-b"),
        ("actor_subject", "owner-b"),
        ("idempotency_key", "key-b"),
        ("operation", "revoke_reviewer"),
        ("request_sha256", "b" * 64),
        ("resource_id", "assignment-b"),
    ],
)
def test_completed_record_cannot_rebind_immutable_request_scope(column, replacement):
    db = database()
    insert_pending(db)
    db.execute(
        "INSERT INTO tenants (id, display_name, status) VALUES ('tenant-b', 'Tenant B', 'active')"
    )
    db.execute(
        """UPDATE tenant_site_configuration_reviewer_idempotency
           SET status='completed', response_json='{"status":"active"}'
           WHERE tenant_id='tenant-a' AND actor_subject='owner-a' AND idempotency_key='key-a'"""
    )

    with pytest.raises(sqlite3.IntegrityError, match="one pending-to-completed"):
        db.execute(
            f"UPDATE tenant_site_configuration_reviewer_idempotency SET {column}=? "
            "WHERE tenant_id='tenant-a' AND actor_subject='owner-a' AND idempotency_key='key-a'",
            (replacement,),
        )

    assert db.execute(
        """SELECT tenant_id, actor_subject, idempotency_key, operation, request_sha256, resource_id,
                  status, response_json
           FROM tenant_site_configuration_reviewer_idempotency"""
    ).fetchone() == (
        "tenant-a", "owner-a", "key-a", "assign_reviewer", "a" * 64, "assignment-a",
        "completed", '{"status":"active"}',
    )
