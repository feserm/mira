CREATE TABLE "arc_write_credential" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"arc_id" integer NOT NULL,
	"kind" text DEFAULT 'project_service_account' NOT NULL,
	"secret_encrypted" text,
	"bot_user_id" integer NOT NULL,
	"bot_username" text NOT NULL,
	"bot_name" text,
	"expires_at" timestamp with time zone NOT NULL,
	"scopes" text[] NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"validated_at" timestamp with time zone,
	"last_error" text,
	"removed_at" timestamp with time zone,
	"removed_by" text,
	CONSTRAINT "arc_write_credential_kind_check" CHECK ("arc_write_credential"."kind" in ('project_service_account')),
	CONSTRAINT "arc_write_credential_secret_check" CHECK (("arc_write_credential"."removed_at" is null) = ("arc_write_credential"."secret_encrypted" is not null))
);
--> statement-breakpoint
ALTER TABLE "arc_write_credential" ADD CONSTRAINT "arc_write_credential_arc_id_ro_crate_staging_arc_id_fk" FOREIGN KEY ("arc_id") REFERENCES "public"."ro_crate_staging"("arc_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "arc_write_credential" ADD CONSTRAINT "arc_write_credential_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "arc_write_credential" ADD CONSTRAINT "arc_write_credential_removed_by_user_id_fk" FOREIGN KEY ("removed_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "arc_write_credential_one_active_per_arc" ON "arc_write_credential" USING btree ("arc_id") WHERE "arc_write_credential"."removed_at" is null;--> statement-breakpoint
CREATE INDEX "arc_write_credential_arc_id_idx" ON "arc_write_credential" USING btree ("arc_id");