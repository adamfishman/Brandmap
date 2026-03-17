-- Run: wrangler d1 execute brandmap --file=migrations/001_add_include_in_global.sql
ALTER TABLE brands ADD COLUMN include_in_global INTEGER NOT NULL DEFAULT 1;
