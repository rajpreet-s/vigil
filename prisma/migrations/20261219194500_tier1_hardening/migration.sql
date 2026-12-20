CREATE EXTENSION IF NOT EXISTS vector;

-- AlterEnum
ALTER TYPE "IncidentStatus" ADD VALUE IF NOT EXISTS 'RESOLVED';

-- CreateEnum
CREATE TYPE "JobType" AS ENUM ('SETTLE_INCIDENT', 'ANALYZE_INCIDENT');

-- CreateEnum
CREATE TYPE "JobStatus" AS ENUM ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED');

-- AlterTable: Organization credentials & Slack settings
ALTER TABLE "organizations"
  ADD COLUMN IF NOT EXISTS "prometheus_url" TEXT,
  ADD COLUMN IF NOT EXISTS "slack_bot_token" TEXT,
  ADD COLUMN IF NOT EXISTS "slack_oncall_user_id" VARCHAR(100),
  ADD COLUMN IF NOT EXISTS "slack_incidents_channel" VARCHAR(100),
  ADD COLUMN IF NOT EXISTS "slack_signing_secret" TEXT,
  ALTER COLUMN "github_webhook_secret" TYPE TEXT;

-- Backfill NULL org_id values cleanly before enforcing NOT NULL
DO $$
DECLARE
  default_org_id UUID;
BEGIN
  IF EXISTS (SELECT 1 FROM "services" WHERE "org_id" IS NULL)
     OR EXISTS (SELECT 1 FROM "topology" WHERE "org_id" IS NULL)
     OR EXISTS (SELECT 1 FROM "anomalies" WHERE "org_id" IS NULL)
     OR EXISTS (SELECT 1 FROM "runbooks" WHERE "org_id" IS NULL) THEN
    SELECT "id" INTO default_org_id FROM "organizations" ORDER BY "created_at" ASC LIMIT 1;
    IF default_org_id IS NULL THEN
      INSERT INTO "organizations" ("name", "slug", "api_key", "updated_at")
      VALUES (
        'Default Organization',
        'vigil-default',
        'vgl_default_' || replace(gen_random_uuid()::text, '-', ''),
        NOW()
      )
      RETURNING "id" INTO default_org_id;
    END IF;

    UPDATE "services" SET "org_id" = default_org_id WHERE "org_id" IS NULL;
    UPDATE "topology" SET "org_id" = default_org_id WHERE "org_id" IS NULL;
    UPDATE "anomalies" SET "org_id" = default_org_id WHERE "org_id" IS NULL;
    UPDATE "runbooks" SET "org_id" = default_org_id WHERE "org_id" IS NULL;
  END IF;
END $$;

-- Drop old constraints/indexes before modifying services, topology, anomalies, runbooks
ALTER TABLE "anomalies" DROP CONSTRAINT IF EXISTS "anomalies_service_name_fkey";
ALTER TABLE "anomalies" DROP CONSTRAINT IF EXISTS "anomalies_org_id_fkey";
ALTER TABLE "services" DROP CONSTRAINT IF EXISTS "services_org_id_fkey";
ALTER TABLE "topology" DROP CONSTRAINT IF EXISTS "topology_org_id_fkey";
ALTER TABLE "runbooks" DROP CONSTRAINT IF EXISTS "runbooks_org_id_fkey";

DROP INDEX IF EXISTS "services_name_key";
DROP INDEX IF EXISTS "topology_upstream_service_downstream_service_key";
DROP INDEX IF EXISTS "anomalies_metric_name_service_name_detected_at_key";
DROP INDEX IF EXISTS "runbooks_chroma_id_key";

-- AlterTable: Service
ALTER TABLE "services" ALTER COLUMN "org_id" SET NOT NULL;
CREATE UNIQUE INDEX "services_org_id_name_key" ON "services"("org_id", "name");
CREATE INDEX IF NOT EXISTS "services_org_id_idx" ON "services"("org_id");
ALTER TABLE "services"
  ADD CONSTRAINT "services_org_id_fkey"
  FOREIGN KEY ("org_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AlterTable: Topology
ALTER TABLE "topology" ALTER COLUMN "org_id" SET NOT NULL;
CREATE UNIQUE INDEX "topology_org_id_upstream_service_downstream_service_key"
  ON "topology"("org_id", "upstream_service", "downstream_service");
ALTER TABLE "topology"
  ADD CONSTRAINT "topology_org_id_fkey"
  FOREIGN KEY ("org_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AlterTable: Anomaly
ALTER TABLE "anomalies"
  ADD COLUMN "service_id" UUID,
  ADD COLUMN "alert_status" VARCHAR(20) NOT NULL DEFAULT 'firing',
  ADD COLUMN "resolved_at" TIMESTAMPTZ,
  ADD COLUMN "flap_transitions" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "last_state_change_at" TIMESTAMPTZ,
  ALTER COLUMN "org_id" SET NOT NULL;

UPDATE "anomalies" a
SET "service_id" = s."id"
FROM "services" s
WHERE a."service_name" = s."name"
  AND a."org_id" = s."org_id"
  AND a."service_id" IS NULL;

CREATE INDEX "anomalies_service_id_idx" ON "anomalies"("service_id");
CREATE UNIQUE INDEX "anomalies_org_id_metric_name_service_name_detected_at_key"
  ON "anomalies"("org_id", "metric_name", "service_name", "detected_at");
ALTER TABLE "anomalies"
  ADD CONSTRAINT "anomalies_service_id_fkey"
  FOREIGN KEY ("service_id") REFERENCES "services"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "anomalies"
  ADD CONSTRAINT "anomalies_org_id_fkey"
  FOREIGN KEY ("org_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AlterTable: Incident
ALTER TABLE "incidents"
  ADD COLUMN "scoring_breakdown" JSONB,
  ADD COLUMN "mttr_seconds" INTEGER,
  ADD COLUMN "auto_resolved" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "is_flapping" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "flap_count" INTEGER NOT NULL DEFAULT 0;

-- AlterTable: Runbook
ALTER TABLE "runbooks" RENAME COLUMN "chroma_id" TO "external_id";
ALTER TABLE "runbooks"
  ALTER COLUMN "org_id" SET NOT NULL,
  ADD COLUMN "content" TEXT NOT NULL DEFAULT '',
  ADD COLUMN "embedding" vector(768);

ALTER TABLE runbooks
  ADD COLUMN search_vector tsvector
  GENERATED ALWAYS AS (
    to_tsvector('english', coalesce(title, '') || ' ' || coalesce(service_name, '') || ' ' || coalesce(content, ''))
  ) STORED;

CREATE UNIQUE INDEX "runbooks_org_id_external_id_key" ON "runbooks"("org_id", "external_id");
CREATE INDEX IF NOT EXISTS runbooks_org_id_idx ON runbooks (org_id);
CREATE INDEX runbooks_search_vector_gin ON runbooks USING GIN (search_vector);
CREATE INDEX runbooks_embedding_hnsw ON runbooks USING hnsw (embedding vector_cosine_ops);
ALTER TABLE "runbooks"
  ADD CONSTRAINT "runbooks_org_id_fkey"
  FOREIGN KEY ("org_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- CreateTable: ScheduledJob
CREATE TABLE "scheduled_jobs" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "job_type" "JobType" NOT NULL,
  "status" "JobStatus" NOT NULL DEFAULT 'PENDING',
  "incident_id" UUID NOT NULL,
  "org_id" UUID,
  "payload" JSONB,
  "scheduled_at" TIMESTAMPTZ NOT NULL,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "max_attempts" INTEGER NOT NULL DEFAULT 5,
  "last_error" TEXT,
  "locked_at" TIMESTAMPTZ,
  "locked_by" VARCHAR(128),
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ NOT NULL,

  CONSTRAINT "scheduled_jobs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "scheduled_jobs_status_scheduled_at_idx" ON "scheduled_jobs"("status", "scheduled_at");
CREATE INDEX "scheduled_jobs_incident_id_job_type_status_idx" ON "scheduled_jobs"("incident_id", "job_type", "status");
CREATE UNIQUE INDEX scheduled_jobs_pending_incident_type_uidx
  ON scheduled_jobs (incident_id, job_type)
  WHERE status = 'PENDING';

ALTER TABLE "scheduled_jobs"
  ADD CONSTRAINT "scheduled_jobs_incident_id_fkey"
  FOREIGN KEY ("incident_id") REFERENCES "incidents"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "scheduled_jobs"
  ADD CONSTRAINT "scheduled_jobs_org_id_fkey"
  FOREIGN KEY ("org_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
