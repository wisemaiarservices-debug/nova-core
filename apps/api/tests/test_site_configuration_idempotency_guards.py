"""SQLite regression tests for site configuration idempotency invariants."""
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
    ):
        db.executescript((MIGRATIONS / name).read_text(encoding="utf-8"))
    db.execute(
        "INSERT INTO tenants (id, display_name, status) VALUES ('tenant-a', 'Tenant A', 'active')"
    )
    return db


def insert_pending(db, *, key="key-a"):
    db.execute(
        """INSERT INTO tenant_site_configuration_idempotency
           (tenant_id, subject, idempotency_key, request_sha256,
            configuration_id, status)
           VALUES ('tenant-a', 'subject-a', ?, ?, 'configuration-a', 'pending')""",
        (key, "a" * 64),
    )


def test_direct_completed_insert_is_rejected():
    db = database()
    with pytest.raises(sqlite3.IntegrityError, match="inserted pending"):
        db.execute(
            """INSERT INTO tenant_site_configuration_idempotency
               (tenant_id, subject, idempotency_key, request_sha256,
                configuration_id, status, response_json)
               VALUES ('tenant-a', 'subject-a', 'forged', ?, 'configuration-a',
                       'completed', '{"configuration_id":"attacker-controlled"}')""",
            ("a" * 64,),
        )
    assert db.execute(
        "SELECT COUNT(*) FROM tenant_site_configuration_idempotency"
    ).fetchone() == (0,)


def test_pending_to_completed_transition_preserves_creation_timestamp():
    db = database()
    insert_pending(db)
    created_at = db.execute(
        "SELECT created_at FROM tenant_site_configuration_idempotency"
    ).fetchone()[0]
    db.execute(
        """UPDATE tenant_site_configuration_idempotency
           SET status='completed', response_json='{"configuration_id":"configuration-a"}'
           WHERE tenant_id='tenant-a' AND subject='subject-a' AND idempotency_key='key-a'"""
    )
    assert db.execute(
        "SELECT status, created_at FROM tenant_site_configuration_idempotency"
    ).fetchone() == ("completed", created_at)


def test_pending_to_completed_cannot_rewrite_creation_timestamp():
    db = database()
    insert_pending(db)
    with pytest.raises(sqlite3.IntegrityError, match="created_at is immutable"):
        db.execute(
            """UPDATE tenant_site_configuration_idempotency
               SET status='completed',
                   response_json='{"configuration_id":"configuration-a"}',
                   created_at='1900-01-01T00:00:00.000Z'
               WHERE tenant_id='tenant-a' AND subject='subject-a' AND idempotency_key='key-a'"""
        )
    assert db.execute(
        "SELECT status, response_json FROM tenant_site_configuration_idempotency"
    ).fetchone() == ("pending", None)


def test_completed_idempotency_record_remains_immutable():
    db = database()
    insert_pending(db)
    db.execute(
        """UPDATE tenant_site_configuration_idempotency
           SET status='completed', response_json='{"configuration_id":"configuration-a"}'
           WHERE tenant_id='tenant-a' AND subject='subject-a' AND idempotency_key='key-a'"""
    )
    with pytest.raises(sqlite3.IntegrityError, match="one pending-to-completed"):
        db.execute(
            """UPDATE tenant_site_configuration_idempotency
               SET response_json='{"configuration_id":"tampered"}'
               WHERE tenant_id='tenant-a' AND subject='subject-a' AND idempotency_key='key-a'"""
        )
