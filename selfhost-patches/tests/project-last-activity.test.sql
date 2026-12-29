-- Checks fl0w_project_last_activity from ../project-last-activity.sql. apply.sh runs it right after
-- the patch inside one rolled-back transaction and only applies the patch when it passes.
DO $$
DECLARE
  ws uuid := (SELECT id FROM workspace ORDER BY created_at LIMIT 1);
  old_ts constant timestamptz := '2000-01-01 00:00:00+00';
  pa uuid;
  pb uuid;
  iss uuid;
  got timestamptz;
BEGIN
  INSERT INTO project (workspace_id, title, updated_at) VALUES (ws, 'fl0w-test A', old_ts) RETURNING id INTO pa;
  INSERT INTO project (workspace_id, title, updated_at) VALUES (ws, 'fl0w-test B', old_ts) RETURNING id INTO pb;

  -- create: new card bumps its project
  INSERT INTO issue (workspace_id, title, creator_type, creator_id, project_id)
  VALUES (ws, 'fl0w-test card', 'member', gen_random_uuid(), pa) RETURNING id INTO iss;
  SELECT updated_at INTO got FROM project WHERE id = pa;
  IF got <= old_ts THEN RAISE EXCEPTION 'create: project not bumped (%)', got; END IF;

  -- reorder only (no activity): project stays
  UPDATE project SET updated_at = old_ts WHERE id = pa;
  UPDATE issue SET position = position + 1 WHERE id = iss;
  SELECT updated_at INTO got FROM project WHERE id = pa;
  IF got <> old_ts THEN RAISE EXCEPTION 'reorder: project bumped (%)', got; END IF;

  -- activity (status change / comment advance last_activity_at): project bumped
  UPDATE issue SET last_activity_at = clock_timestamp() WHERE id = iss;
  SELECT updated_at INTO got FROM project WHERE id = pa;
  IF got <= old_ts THEN RAISE EXCEPTION 'activity: project not bumped (%)', got; END IF;

  -- move: both old and new project bumped
  UPDATE project SET updated_at = old_ts WHERE id IN (pa, pb);
  UPDATE issue SET project_id = pb WHERE id = iss;
  IF (SELECT updated_at FROM project WHERE id = pa) <= old_ts THEN RAISE EXCEPTION 'move: old project not bumped'; END IF;
  IF (SELECT updated_at FROM project WHERE id = pb) <= old_ts THEN RAISE EXCEPTION 'move: new project not bumped'; END IF;

  -- never moves backwards
  UPDATE project SET updated_at = '2999-01-01 00:00:00+00' WHERE id = pb;
  UPDATE issue SET last_activity_at = clock_timestamp() WHERE id = iss;
  IF (SELECT updated_at FROM project WHERE id = pb) <> '2999-01-01 00:00:00+00' THEN
    RAISE EXCEPTION 'backwards: project updated_at decreased';
  END IF;

  -- card without project: no error, no project touched
  UPDATE issue SET project_id = NULL WHERE id = iss;
  UPDATE issue SET last_activity_at = clock_timestamp() WHERE id = iss;
END $$;
