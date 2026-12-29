-- fl0w 29.12.2026 (MS-5674): Die Projektuebersicht laesst sich nach "Zuletzt aktiv" sortieren. Der
-- Server kennt keine Projektaktivitaet; project.updated_at aendert er nur bei Aenderungen am Projekt
-- selbst. Dieser Trigger schiebt project.updated_at nach, sobald eine Karte des Projekts Aktivitaet
-- zeigt: Anlage, Einzug ins Projekt oder ein Fortschreiben von issue.last_activity_at (das der Server
-- bei Statuswechsel, Kommentar und anderen inhaltlichen Aenderungen setzt, nicht beim Umsortieren).
-- Ist die Projektzeile gerade von einer anderen Transaktion gesperrt, wird der Nachschub
-- uebersprungen (SKIP LOCKED): das verhindert Deadlocks, und die sperrende Projektaenderung setzt
-- updated_at ohnehin selbst. Idempotent, wird von ~/.multica/update-selfhost.sh nach jedem Update
-- erneut angewendet.
CREATE OR REPLACE FUNCTION fl0w_project_last_activity() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  activity_at timestamptz := GREATEST(COALESCE(NEW.last_activity_at, now()), now());
BEGIN
  IF TG_OP = 'UPDATE'
     AND NEW.last_activity_at IS NOT DISTINCT FROM OLD.last_activity_at
     AND NEW.project_id IS NOT DISTINCT FROM OLD.project_id THEN
    RETURN NULL;
  END IF;
  UPDATE project p
     SET updated_at = activity_at
   WHERE p.id IN (
           SELECT l.id FROM project l
            WHERE l.id IN (NEW.project_id, CASE WHEN TG_OP = 'UPDATE' THEN OLD.project_id END)
              AND l.updated_at < activity_at
              FOR UPDATE SKIP LOCKED);
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS fl0w_project_last_activity ON issue;
CREATE TRIGGER fl0w_project_last_activity
  AFTER INSERT OR UPDATE OF last_activity_at, project_id ON issue
  FOR EACH ROW EXECUTE FUNCTION fl0w_project_last_activity();
