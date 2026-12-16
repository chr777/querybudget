-- QueryBudget research experiment: can PostgreSQL 18 statistics import
-- reproduce production plans in a CI database?
-- Run: docker run --rm -e POSTGRES_PASSWORD=postgres postgres:18 ... | psql -f this-file
\pset pager off
SELECT version();

-- 1. Baseline: empty table, no stats
DROP TABLE IF EXISTS orders;
CREATE TABLE orders (id bigint PRIMARY KEY, customer_id bigint NOT NULL, status text NOT NULL, created_at timestamptz NOT NULL);
CREATE INDEX orders_customer_idx ON orders (customer_id);
\echo '--- 1. empty table, never analyzed'
EXPLAIN SELECT * FROM orders WHERE customer_id = 42;

-- 2. Inject production-like relation stats onto the EMPTY table
SELECT pg_restore_relation_stats('schemaname','public','relname','orders','relpages',125000::integer,'reltuples',10000000::real,'relallvisible',120000::integer);
SELECT pg_restore_relation_stats('schemaname','public','relname','orders_customer_idx','relpages',27000::integer,'reltuples',10000000::real);
SELECT pg_restore_attribute_stats('schemaname','public','relname','orders','attname','customer_id','inherited',false,'null_frac',0::real,'avg_width',8,'n_distinct',-0.05::real);
SELECT relpages, reltuples FROM pg_class WHERE relname = 'orders';
\echo '--- 2. empty table + injected stats (reltuples=10M, relpages=125k)'
EXPLAIN SELECT * FROM orders WHERE customer_id = 42;
EXPLAIN SELECT * FROM orders WHERE status = 'pending';

-- 3. Small physical table (5k rows) + injected stats
INSERT INTO orders SELECT g, g % 500, CASE WHEN g % 10 = 0 THEN 'pending' ELSE 'delivered' END, now() - g * interval '1 minute' FROM generate_series(1, 5000) g;
SELECT pg_restore_relation_stats('schemaname','public','relname','orders','relpages',125000::integer,'reltuples',10000000::real,'relallvisible',120000::integer);
SELECT pg_relation_size('orders') / 8192 AS physical_pages;
\echo '--- 3. 5k physical rows (~physical_pages) + injected stats'
EXPLAIN SELECT * FROM orders WHERE customer_id = 42;
EXPLAIN SELECT * FROM orders WHERE status = 'pending';

-- 4. Real ANALYZE on the small table (what CI normally has)
ANALYZE orders;
\echo '--- 4. 5k rows, real ANALYZE'
EXPLAIN SELECT * FROM orders WHERE customer_id = 42;

-- 5. Generic plans for parameterized SQL without parameter values (PG16+)
\echo '--- 5. EXPLAIN (GENERIC_PLAN)'
EXPLAIN (GENERIC_PLAN, FORMAT JSON) SELECT * FROM orders WHERE customer_id = $1 LIMIT $2;
EXPLAIN (GENERIC_PLAN) SELECT * FROM orders WHERE created_at > $1::timestamptz ORDER BY created_at DESC;

-- 6. EXPLAIN (without ANALYZE) of DML inside a READ ONLY transaction
\echo '--- 6. EXPLAIN INSERT/UPDATE inside READ ONLY transaction'
BEGIN READ ONLY;
EXPLAIN (GENERIC_PLAN) INSERT INTO orders (id, customer_id, status, created_at) VALUES ($1, $2, $3, $4);
EXPLAIN (GENERIC_PLAN) UPDATE orders SET status = $1 WHERE id = $2;
ROLLBACK;
\echo '--- 6b. EXPLAIN ANALYZE of DML inside READ ONLY transaction must fail'
BEGIN READ ONLY;
EXPLAIN ANALYZE UPDATE orders SET status = 'x' WHERE id = 1;
ROLLBACK;

-- 7. Privileges: a role without MAINTAIN cannot inject stats
\echo '--- 7. privilege check'
DROP ROLE IF EXISTS ci_reader;
CREATE ROLE ci_reader LOGIN;
GRANT SELECT ON orders TO ci_reader;
SET ROLE ci_reader;
SELECT pg_restore_relation_stats('schemaname','public','relname','orders','reltuples',1::real);
RESET ROLE;

-- 8. pg_stats exposes real column values (privacy relevance)
\echo '--- 8. pg_stats most_common_vals contain real data values'
SELECT attname, most_common_vals FROM pg_stats WHERE tablename = 'orders' AND attname = 'status';
