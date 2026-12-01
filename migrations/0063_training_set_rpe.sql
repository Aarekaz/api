-- How hard a set felt: RPE (rate of perceived exertion), 1–10 in half steps,
-- 10 being nothing left. Optional; sets logged before this, or without one,
-- stay NULL. Additive only: one nullable column.
ALTER TABLE training_sets ADD COLUMN rpe REAL;
