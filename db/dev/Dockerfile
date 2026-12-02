# The init script is copied in rather than bind-mounted: Docker Desktop cannot mount files from the
# network share the repository lives on (decision 0019).
FROM pgvector/pgvector:0.8.1-pg18
COPY init.sql /docker-entrypoint-initdb.d/01-init.sql
