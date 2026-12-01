-- story.5036 PROOF FIXTURE, never merged: an unmerged, additive migration for the candidate-a
-- served-ahead proof. A build without it must still serve on this database.
CREATE TABLE IF NOT EXISTS "candidate_ahead_probe" ("id" integer);
