-- Every arc-scoped BrAPI row gets a deterministic id, brapiId(arcId, table, sourceId)
-- (src/lib/server/brapi/ids.ts, docs/write-back-plan.md W2). Load sets the id only when it inserts a row
-- and an upsert keeps the existing id, so rows loaded before this version would keep their random ids
-- for ever. No migration rewrites ids (other rows reference them, and uuid v5 is computed in the app):
-- as 0010 did, this empties the BrAPI tables and queues a rebuild, and Load gives every row its
-- deterministic id. BrAPI lists are empty until the worker has run the queued jobs. Transform makes
-- no outbound calls, so the rebuild needs only the database. No schema change.

-- 1. Empty every BrAPI table, and only those (the same list as 0010; no CASCADE, so a table outside it
-- that ever references one of them makes this fail instead of being emptied). Staging, etl_job, auth,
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

-- 2. Transform and Load must run again for every ARC (as resetDownstream in pipeline.ts does).
UPDATE "ro_crate_staging" SET
  "transform_status" = 'pending', "transformed_at" = NULL, "transformed_by" = NULL, "transform_error" = NULL,
  "load_status" = 'pending', "loaded_at" = NULL, "loaded_by" = NULL, "load_error" = NULL;--> statement-breakpoint

-- 3. One transform job (Transform, then Load, from the staged crate) per ARC whose Extract succeeded.
-- etl_job_one_active_per_arc allows one queued or running job per ARC, so existing jobs are dealt with
-- first. A queued load job would now fail its precondition (Transform is pending): it becomes a
-- transform job. A queued full or transform job already rebuilds the ARC and stays. A running job
-- belongs to a worker of the previous version, whose Load still sets random ids: it is failed here,
-- which makes that worker's fenced writes match nothing (queue.ts), and the ARC gets a new job.
UPDATE "etl_job" SET "kind" = 'transform', "updated_at" = now()
  WHERE "state" = 'queued' AND "kind" = 'load';--> statement-breakpoint
UPDATE "etl_job" SET
  "state" = 'failed', "error" = 'Stopped by migration 0012_deterministic_ids; the ARC was queued again.',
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
