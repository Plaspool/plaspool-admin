===========================================
Migrating the database from Neon to Supabase
===========================================

This is the runbook for moving every row — schema, data, and the Drizzle
migration ledger — out of Neon and into Supabase. It is a one-time, manual
operation: it needs both connection strings and a machine with ``pg_dump`` /
``pg_restore`` installed, and it must not run while a deploy is mid-flight.
Where those binaries are unavailable, or the Supabase direct host is
unreachable, see `The pure-Node copy`_ instead.

The code side of this migration (swapping the driver from
``@neondatabase/serverless`` to ``postgres``) is already done in this branch and
does not need to be repeated. This document only covers the data.

Why this is a plain dump/restore
================================

Both Neon and Supabase are stock PostgreSQL. The schema under
``server/db/migrations`` uses nothing Neon-specific and nothing Supabase cannot
run: no ``CREATE EXTENSION``, no custom types, no roles, no databases — just
tables, indexes (including GIN full-text search), generated columns, triggers,
functions, and ``gen_random_uuid()`` (core since PostgreSQL 13). It restores
verbatim.

Two things make this move faithful rather than merely "mostly there":

* **The ``drizzle`` schema travels with the data.** ``drizzle.__drizzle_migrations``
  is the ledger ``server/db/replay.ts`` reconciles against on every
  ``npm run db:migrate``. Dumping and restoring it means the new database
  already believes every migration is applied, so the first ``db:migrate``
  against Supabase is a clean no-op instead of a re-run of 80 migration files.
* **``--no-owner --no-privileges``** strips the ``neondb_owner`` role that Neon
  stamps on every object, so the restore does not try to create a role Supabase
  does not have.

Prerequisites
=============

#. ``pg_dump`` / ``pg_restore`` from PostgreSQL 15 or later (match or exceed the
   server version — dumping an older format than the server is fine, dumping
   with a *newer* ``pg_dump`` than the server is not).
#. The Neon **direct (TCP) connection string** — the one labelled "Direct
   connection" / "psql" in the Neon console (``ep-…aws.neon.tech:5432``), not the
   HTTP endpoint the old driver used.
#. The Supabase **direct connection string** — ``…@db.<project-ref>.supabase.co:5432/postgres``,
   from Supabase → Project → Connect → "Direct connection". Do **not** use the
   pooler (``pooler.supabase.com``) for the restore; the pooler cannot carry
   ``pg_restore``'s session-level operations.

   Note that the direct host may be IPv6-only. Some project refs resolve
   ``db.<ref>.supabase.co`` to an ``AAAA`` record and no ``A`` record, which makes
   it unreachable from any v4-only machine. If that is the case, use
   `The pure-Node copy`_.

Steps
=====

1. Dump Neon
------------

.. code-block:: bash

   pg_dump "$NEON_DIRECT_URL" \
     --no-owner --no-privileges \
     --format=custom \
     --file=plaspool-neon.dump

Leave the dump on a machine you trust: it contains every customer, order, hash
and session in the database.

2. Restore into Supabase
------------------------

.. code-block:: bash

   pg_restore "$SUPABASE_DIRECT_URL" \
     --no-owner --no-privileges \
     --clean --if-exists \
     --dbname=postgres \
     --jobs=4 \
     plaspool-neon.dump

``--clean --if-exists`` only drops objects the dump itself contains (``public``
and ``drizzle``). Supabase's own ``auth`` / ``storage`` / ``realtime`` schemas
are not in the dump and are left alone.

3. Point the app at Supabase
----------------------------

Set ``DATABASE_URL`` to the Supabase **pooler** URL (session mode, port 5432, is
the safe default for the driver this branch uses):

.. code-block:: bash

   DATABASE_URL=postgresql://postgres.<project-ref>:<password>@aws-0-<region>.pooler.supabase.com:5432/postgres

Apply this in every environment the app runs in (Vercel env vars, ``.env``,
``.prod.env``, preview, and CI).

4. Verify before trusting it
----------------------------

.. code-block:: bash

   # (a) The ledger reconciles and nothing needs applying — a clean no-op:
   npm run db:migrate

   # (b) Row counts moved over. Spot-check a few hot tables:
   psql "$SUPABASE_DIRECT_URL" -c "SELECT count(*) FROM shop_orders;"
   psql "$SUPABASE_DIRECT_URL" -c "SELECT count(*) FROM shop_products;"
   psql "$SUPABASE_DIRECT_URL" -c "SELECT count(*) FROM users;"
   psql "$SUPABASE_DIRECT_URL" -c "SELECT count(*) FROM drizzle.__drizzle_migrations;"

The ``drizzle.__drizzle_migrations`` count must equal the number of entries in
``server/db/migrations/meta/_journal.json`` (80 at the time of writing — the
"130" that an earlier revision of this document quoted was the highest
migration *number*, not the number of applied files; see
`Ledger caveat`_).

The pure-Node copy
==================

``scripts/neon-to-supabase.ts`` moves the same rows without ``pg_dump``,
without ``psql``, and without the direct connection — it talks to the session
pooler over ``pg`` and copies table by table::

   npx tsx --env-file=.env.admin-dev --env-file=.env.supabase \
     scripts/neon-to-supabase.ts \
     --check --migrate --copy --sequences --verify --truncate

It reads ``NEON_URL`` as the source and ``SUPABASE_URL`` as the target, and
falls back to ``DATABASE_URL`` for whichever is absent. The phases are
independent flags, so any one of them can be re-run alone. The TLS anchor for
the target defaults to ``server/db/supabase-root-ca.pem`` — the public root that
signs ``*.pooler.supabase.com``, which no OS trust store carries — and
``--ca=<file>`` overrides it.

Triggers rewrite the rows you hand them
---------------------------------------

This is the reason a naive ``INSERT … SELECT`` loop fails and ``pg_dump`` does
not. ``pg_dump`` emits ``CREATE TRIGGER`` after the data, so the triggers never
fire over the copy. Loading through an ordinary client runs them, and several
of this schema's triggers recompute the very column being copied:

* ``shop_fulfillment_lines_apply`` is an ``AFTER INSERT`` trigger on
  ``shop_fulfillment_lines`` that writes back to ``shop_order_lines``:
  ``fulfilled_qty = fulfilled_qty + NEW.qty``. Replaying fulfilment lines on top
  of an already-correct ``fulfilled_qty`` double-counts and breaches
  ``shop_order_lines_fulfilled_ck CHECK (fulfilled_qty >= 0 AND fulfilled_qty <= qty)``.
* The four ``*_lifecycle_generation`` triggers bump generation counters that
  are supposed to arrive verbatim, so the copy silently disagrees with the
  source without any error.

The script therefore opens the load window with
``SET session_replication_role = replica`` and closes it with ``origin`` in a
``finally`` — the same dump/restore semantics, and it suspends the foreign-key
triggers too. Supabase's ``postgres`` role is not a superuser but still accepts
the setting; the script reads it back and refuses to load if the pooler dropped
it.

Verify compares content, not counts
-----------------------------------

A row count survives a trigger that recomputes a column, so ``--verify``
canonicalises every row of every table and diffs the two sides. A difference is
reported as one of two things, and the distinction is the whole point:

* **BEHIND** — every target row also exists in the source, and the source has
  extra rows. That is ordinary lag against a database that is still being
  written to, and is fine while staging is live.
* **diverged** — the target holds a row the source does not have, or a different
  value for one it does. Nothing legitimate does that, so the script throws.

Ledger caveat
-------------

16 of the 80 ledger hashes match the CRLF checkout of their migration file
rather than the LF one, because those files were committed before
``.gitattributes`` pinned ``server/db/migrations/** text eol=lf``. Those rows
hash differently on every machine, so ``assertJournalApplied`` never passes on
either database. This is pre-existing and identical on both sides of the copy;
it is not migration damage, and it is why ``npm run db:migrate`` reports rather
than aborts. Do not "fix" it by re-hashing the ledger — the mismatch is the
historical record of what was actually applied.

What this route proved
----------------------

Running it against the staging project produced 80 truncated and reloaded
tables, 3,235 rows, 65 non-empty tables compared row-for-row with zero
divergences, the one sequence carried, and the ledger byte-identical to the
source. The one BEHIND table was ``auth_attempts`` — ephemeral rate-limit data
that staging itself writes.

Row parity does not prove the *application* is using the new database, because a
Hyperdrive binding is not readable back out of the runtime. `scripts/verify-cutover.mjs
<../scripts/verify-cutover.mjs>`_ answers that by making one anonymous write
through the deployed host and reporting which database moved. It exits non-zero
unless exactly the target changed.

Rollback
========

The migration is reversible until Neon is decommissioned: keep
``DATABASE_URL`` pointing at Neon in a saved environment, and re-point it back
the same way. Nothing about this dump/restore mutates Neon, so the old database
is intact throughout.
