/** Both history and Wrapped group training_sets AS s by day and routine. Round only the final total. */
export const SESSION_VOLUME_KG = "ROUND(SUM(COALESCE(s.weight, 0) * (CASE WHEN LOWER(s.unit) = 'lb' THEN 0.45359237 ELSE 1 END) * COALESCE(s.reps, 0)))";
