===========================================
Migrating the database from Neon to Supabase
===========================================

This is the runbook for moving every row — schema, data, and the Drizzle
migration ledger — out of Neon and into Supabase. It is a one-time, manual
operation: it needs both connection strings and a machine with ``pg_dump`` /
``pg_restore`` installed, and it must not run while a deploy is mid-flight.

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
  against Supabase is a clean no-op instead of a re-run of 130 migration files.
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
``server/db/migrations/meta/_journal.json`` (130 at the time of writing).

Rollback
========

The migration is reversible until Neon is decommissioned: keep
``DATABASE_URL`` pointing at Neon in a saved environment, and re-point it back
the same way. Nothing about this dump/restore mutates Neon, so the old database
is intact throughout.
