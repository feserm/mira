-- API token scopes (ADR 0001 amendment, ADR 0007 section 8). Every existing token gets {read}, so it
-- stays read-only; write is chosen when a token is created, and never added to an existing one.
ALTER TABLE "api_token" ADD COLUMN "scopes" text[] DEFAULT '{read}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "api_token" ADD CONSTRAINT "api_token_scopes_check" CHECK ("api_token"."scopes" <@ array['read', 'write']::text[] and 'read' = any("api_token"."scopes"));