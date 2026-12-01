-- Refuse conflicting existing records; do not guess which period to close.
DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM academic_years
        WHERE is_active
        GROUP BY is_active
        HAVING count(*) > 1
    ) THEN
        RAISE EXCEPTION
            'Migration 004 cannot enforce one active academic year: multiple active years exist. Review and deactivate all but the approved year, then retry.';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM terms
        WHERE is_open
        GROUP BY academic_year_id
        HAVING count(*) > 1
    ) THEN
        RAISE EXCEPTION
            'Migration 004 cannot enforce one open term per academic year: an academic year has multiple open terms. Review and close the unapproved terms, then retry.';
    END IF;
END;
$$;

CREATE UNIQUE INDEX academic_years_at_most_one_active_uq
    ON academic_years (is_active)
    WHERE is_active;

CREATE UNIQUE INDEX terms_at_most_one_open_per_year_uq
    ON terms (academic_year_id)
    WHERE is_open;
