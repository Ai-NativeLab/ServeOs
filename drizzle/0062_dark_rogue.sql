-- G9: a nullable column with no default is a catalogue-only change: no table
-- rewrite, and only a momentary lock on "products".
ALTER TABLE "products" ADD COLUMN "archived_at" timestamp with time zone;