-- ADR-0008: per-building switch to confirm areas with a cleaning charge (default: wait for payment).
ALTER TABLE "tenant_settings" ADD COLUMN "confirm_with_cleaning_charge" BOOLEAN NOT NULL DEFAULT false;
