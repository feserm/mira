CREATE TABLE "ro_crate_data_file" (
	"arc_id" integer NOT NULL,
	"path" text NOT NULL,
	"content" "bytea",
	"sha256" text,
	"error" text,
	"fetched_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "ro_crate_data_file_arc_id_path_pk" PRIMARY KEY("arc_id","path")
);
--> statement-breakpoint
ALTER TABLE "method" DROP CONSTRAINT "method_method_pui_unique";--> statement-breakpoint
ALTER TABLE "observation_variable" DROP CONSTRAINT "observation_variable_observation_variable_pui_unique";--> statement-breakpoint
ALTER TABLE "scale" DROP CONSTRAINT "scale_scale_pui_unique";--> statement-breakpoint
ALTER TABLE "trait" DROP CONSTRAINT "trait_trait_pui_unique";--> statement-breakpoint
ALTER TABLE "method" ADD COLUMN "arc_id" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "method" ADD COLUMN "source_id" text;--> statement-breakpoint
ALTER TABLE "observation_variable" ADD COLUMN "arc_id" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "observation_variable" ADD COLUMN "source_id" text;--> statement-breakpoint
ALTER TABLE "scale" ADD COLUMN "arc_id" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "scale" ADD COLUMN "source_id" text;--> statement-breakpoint
ALTER TABLE "trait" ADD COLUMN "arc_id" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "trait" ADD COLUMN "source_id" text;--> statement-breakpoint
ALTER TABLE "ro_crate_staging" ADD COLUMN "import_report" jsonb;--> statement-breakpoint
ALTER TABLE "ro_crate_data_file" ADD CONSTRAINT "ro_crate_data_file_arc_id_ro_crate_staging_arc_id_fk" FOREIGN KEY ("arc_id") REFERENCES "public"."ro_crate_staging"("arc_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "method" ADD CONSTRAINT "method_arc_id_ro_crate_staging_arc_id_fk" FOREIGN KEY ("arc_id") REFERENCES "public"."ro_crate_staging"("arc_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "observation_variable" ADD CONSTRAINT "observation_variable_arc_id_ro_crate_staging_arc_id_fk" FOREIGN KEY ("arc_id") REFERENCES "public"."ro_crate_staging"("arc_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scale" ADD CONSTRAINT "scale_arc_id_ro_crate_staging_arc_id_fk" FOREIGN KEY ("arc_id") REFERENCES "public"."ro_crate_staging"("arc_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trait" ADD CONSTRAINT "trait_arc_id_ro_crate_staging_arc_id_fk" FOREIGN KEY ("arc_id") REFERENCES "public"."ro_crate_staging"("arc_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "observation_observation_unit_id_idx" ON "observation" USING btree ("observation_unit_id");--> statement-breakpoint
CREATE INDEX "observation_observation_variable_id_idx" ON "observation" USING btree ("observation_variable_id");--> statement-breakpoint
CREATE INDEX "observation_study_id_idx" ON "observation" USING btree ("study_id");--> statement-breakpoint
ALTER TABLE "method" ADD CONSTRAINT "method_arc_id_source_id_unique" UNIQUE("arc_id","source_id");--> statement-breakpoint
ALTER TABLE "observation_variable" ADD CONSTRAINT "observation_variable_arc_id_source_id_unique" UNIQUE("arc_id","source_id");--> statement-breakpoint
ALTER TABLE "scale" ADD CONSTRAINT "scale_arc_id_source_id_unique" UNIQUE("arc_id","source_id");--> statement-breakpoint
ALTER TABLE "trait" ADD CONSTRAINT "trait_arc_id_source_id_unique" UNIQUE("arc_id","source_id");