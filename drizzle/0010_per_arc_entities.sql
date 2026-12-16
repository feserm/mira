-- Every BrAPI table becomes per ARC (docs/adr/0005-faithful-arc-view.md). Formerly shared rows
-- (germplasm, contact, location, ...) cannot be given one arc_id, but all BrAPI data is derived from
-- ro_crate_staging.raw_ro_crate, so this empties the BrAPI tables, changes them, and queues a rebuild.
-- BrAPI lists are empty until the worker has run the queued jobs. Transform makes no outbound calls,
-- so the rebuild needs only the database.

-- 1. Empty every BrAPI table, and only those: the list is complete (no CASCADE), so a table outside it
-- that ever references one of them makes this fail instead of being emptied. Staging, etl_job, auth,
-- logging and dashboard tables are untouched.
TRUNCATE TABLE
  "person",
  "contact",
  "season",
  "location",
  "program",
  "trial",
  "trial_contact",
  "study",
  "study_contact",
  "study_season",
  "list",
  "breeding_method",
  "germplasm",
  "crossing_project",
  "crossing_project_potential_parent",
  "cross",
  "planned_cross",
  "pedigree_node",
  "pedigree_node_parent",
  "seed_lot",
  "seed_lot_content",
  "seed_lot_transaction",
  "germplasm_attribute",
  "germplasm_attribute_value",
  "ontology",
  "trait",
  "method",
  "scale",
  "observation_variable",
  "study_observation_variable",
  "observation_unit",
  "observation",
  "image",
  "observation_image",
  "event",
  "event_observation_unit";--> statement-breakpoint

-- 2. Schema (generated).
ALTER TABLE "contact" DROP CONSTRAINT "contact_email_unique";--> statement-breakpoint
ALTER TABLE "contact" DROP CONSTRAINT "contact_orcid_unique";--> statement-breakpoint
ALTER TABLE "location" DROP CONSTRAINT "location_name_institute_name_unique";--> statement-breakpoint
ALTER TABLE "person" DROP CONSTRAINT "person_email_address_unique";--> statement-breakpoint
ALTER TABLE "program" DROP CONSTRAINT "program_name_unique";--> statement-breakpoint
ALTER TABLE "season" DROP CONSTRAINT "season_season_name_year_unique";--> statement-breakpoint
ALTER TABLE "breeding_method" DROP CONSTRAINT "breeding_method_breeding_method_name_unique";--> statement-breakpoint
ALTER TABLE "germplasm" DROP CONSTRAINT "germplasm_germplasm_pui_unique";--> statement-breakpoint
ALTER TABLE "germplasm_attribute" DROP CONSTRAINT "germplasm_attribute_attribute_pui_unique";--> statement-breakpoint
ALTER TABLE "ontology" DROP CONSTRAINT "ontology_ontology_name_version_unique";--> statement-breakpoint
DROP INDEX "contact_name_institute_unique";--> statement-breakpoint
ALTER TABLE "contact" ADD COLUMN "arc_id" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "contact" ADD COLUMN "source_id" text;--> statement-breakpoint
ALTER TABLE "list" ADD COLUMN "arc_id" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "list" ADD COLUMN "source_id" text;--> statement-breakpoint
ALTER TABLE "location" ADD COLUMN "arc_id" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "location" ADD COLUMN "source_id" text;--> statement-breakpoint
ALTER TABLE "person" ADD COLUMN "arc_id" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "person" ADD COLUMN "source_id" text;--> statement-breakpoint
ALTER TABLE "program" ADD COLUMN "arc_id" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "program" ADD COLUMN "source_id" text;--> statement-breakpoint
ALTER TABLE "season" ADD COLUMN "arc_id" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "season" ADD COLUMN "source_id" text;--> statement-breakpoint
ALTER TABLE "breeding_method" ADD COLUMN "arc_id" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "breeding_method" ADD COLUMN "source_id" text;--> statement-breakpoint
ALTER TABLE "germplasm" ADD COLUMN "arc_id" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "germplasm" ADD COLUMN "source_id" text;--> statement-breakpoint
ALTER TABLE "germplasm_attribute" ADD COLUMN "arc_id" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "germplasm_attribute" ADD COLUMN "source_id" text;--> statement-breakpoint
ALTER TABLE "ontology" ADD COLUMN "arc_id" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "ontology" ADD COLUMN "source_id" text;--> statement-breakpoint
ALTER TABLE "contact" ADD CONSTRAINT "contact_arc_id_ro_crate_staging_arc_id_fk" FOREIGN KEY ("arc_id") REFERENCES "public"."ro_crate_staging"("arc_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "list" ADD CONSTRAINT "list_arc_id_ro_crate_staging_arc_id_fk" FOREIGN KEY ("arc_id") REFERENCES "public"."ro_crate_staging"("arc_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "location" ADD CONSTRAINT "location_arc_id_ro_crate_staging_arc_id_fk" FOREIGN KEY ("arc_id") REFERENCES "public"."ro_crate_staging"("arc_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person" ADD CONSTRAINT "person_arc_id_ro_crate_staging_arc_id_fk" FOREIGN KEY ("arc_id") REFERENCES "public"."ro_crate_staging"("arc_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "program" ADD CONSTRAINT "program_arc_id_ro_crate_staging_arc_id_fk" FOREIGN KEY ("arc_id") REFERENCES "public"."ro_crate_staging"("arc_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "season" ADD CONSTRAINT "season_arc_id_ro_crate_staging_arc_id_fk" FOREIGN KEY ("arc_id") REFERENCES "public"."ro_crate_staging"("arc_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "breeding_method" ADD CONSTRAINT "breeding_method_arc_id_ro_crate_staging_arc_id_fk" FOREIGN KEY ("arc_id") REFERENCES "public"."ro_crate_staging"("arc_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "germplasm" ADD CONSTRAINT "germplasm_arc_id_ro_crate_staging_arc_id_fk" FOREIGN KEY ("arc_id") REFERENCES "public"."ro_crate_staging"("arc_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "germplasm_attribute" ADD CONSTRAINT "germplasm_attribute_arc_id_ro_crate_staging_arc_id_fk" FOREIGN KEY ("arc_id") REFERENCES "public"."ro_crate_staging"("arc_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ontology" ADD CONSTRAINT "ontology_arc_id_ro_crate_staging_arc_id_fk" FOREIGN KEY ("arc_id") REFERENCES "public"."ro_crate_staging"("arc_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contact" ADD CONSTRAINT "contact_arc_id_source_id_unique" UNIQUE("arc_id","source_id");--> statement-breakpoint
ALTER TABLE "list" ADD CONSTRAINT "list_arc_id_source_id_unique" UNIQUE("arc_id","source_id");--> statement-breakpoint
ALTER TABLE "location" ADD CONSTRAINT "location_arc_id_source_id_unique" UNIQUE("arc_id","source_id");--> statement-breakpoint
ALTER TABLE "person" ADD CONSTRAINT "person_arc_id_source_id_unique" UNIQUE("arc_id","source_id");--> statement-breakpoint
ALTER TABLE "program" ADD CONSTRAINT "program_arc_id_source_id_unique" UNIQUE("arc_id","source_id");--> statement-breakpoint
ALTER TABLE "season" ADD CONSTRAINT "season_arc_id_source_id_unique" UNIQUE("arc_id","source_id");--> statement-breakpoint
ALTER TABLE "breeding_method" ADD CONSTRAINT "breeding_method_arc_id_source_id_unique" UNIQUE("arc_id","source_id");--> statement-breakpoint
ALTER TABLE "germplasm" ADD CONSTRAINT "germplasm_arc_id_source_id_unique" UNIQUE("arc_id","source_id");--> statement-breakpoint
ALTER TABLE "germplasm_attribute" ADD CONSTRAINT "germplasm_attribute_arc_id_source_id_unique" UNIQUE("arc_id","source_id");--> statement-breakpoint
ALTER TABLE "ontology" ADD CONSTRAINT "ontology_arc_id_source_id_unique" UNIQUE("arc_id","source_id");--> statement-breakpoint

-- 3. Transform and Load must run again for every ARC (as resetDownstream in pipeline.ts does).
UPDATE "ro_crate_staging" SET
  "transform_status" = 'pending', "transformed_at" = NULL, "transformed_by" = NULL, "transform_error" = NULL,
  "load_status" = 'pending', "loaded_at" = NULL, "loaded_by" = NULL, "load_error" = NULL;--> statement-breakpoint

-- 4. One transform job (Transform, then Load, from the staged crate) per ARC whose Extract succeeded.
-- etl_job_one_active_per_arc allows one queued or running job per ARC, so existing jobs are dealt with
-- first. A queued load job would now fail its precondition (Transform is pending): it becomes a
-- transform job. A queued full or transform job already rebuilds the ARC and stays. A running job
-- belongs to a worker of the previous version, whose Load no longer fits the schema: it is failed
-- here, which makes that worker's fenced writes match nothing (queue.ts), and the ARC gets a new job.
UPDATE "etl_job" SET "kind" = 'transform', "updated_at" = now()
  WHERE "state" = 'queued' AND "kind" = 'load';--> statement-breakpoint
UPDATE "etl_job" SET
  "state" = 'failed', "error" = 'Stopped by migration 0010_per_arc_entities; the ARC was queued again.',
  "locked_by" = NULL, "lease_expires_at" = NULL, "finished_at" = now(), "updated_at" = now()
  WHERE "state" = 'running';--> statement-breakpoint
-- requested_by must be a user (FK, and it becomes transformed_by/loaded_by): the user whose Extract
-- staged the crate, else whoever requested the ARC's latest job.
INSERT INTO "etl_job" ("arc_id", "kind", "requested_by")
SELECT "s"."arc_id", 'transform', "r"."user_id"
FROM "ro_crate_staging" "s"
CROSS JOIN LATERAL (
  SELECT coalesce(
    "s"."extracted_by",
    (SELECT "j"."requested_by" FROM "etl_job" "j" WHERE "j"."arc_id" = "s"."arc_id"
      ORDER BY "j"."created_at" DESC, "j"."id" DESC LIMIT 1)
  ) AS "user_id"
) "r"
WHERE "s"."extract_status" = 'success'
  AND "r"."user_id" IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM "etl_job" "a" WHERE "a"."arc_id" = "s"."arc_id" AND "a"."state" IN ('queued', 'running')
  );
