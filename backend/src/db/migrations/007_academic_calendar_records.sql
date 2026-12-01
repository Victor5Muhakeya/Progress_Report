ALTER TABLE academic_years
    ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();

ALTER TABLE terms
    ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();

DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM academic_years
        GROUP BY lower(btrim(label))
        HAVING count(*) > 1
    ) THEN
        RAISE EXCEPTION
            'Migration 007 cannot enforce unique academic-year labels: case-insensitive duplicates exist. Review and correct those records, then retry.';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM terms
        GROUP BY academic_year_id, lower(btrim(name))
        HAVING count(*) > 1
    ) THEN
        RAISE EXCEPTION
            'Migration 007 cannot enforce unique term names per year: case-insensitive duplicates exist. Review and correct those records, then retry.';
    END IF;
END
$$;

CREATE UNIQUE INDEX academic_years_label_normalized_uq
    ON academic_years (lower(btrim(label)));

CREATE UNIQUE INDEX terms_academic_year_name_normalized_uq
    ON terms (academic_year_id, lower(btrim(name)));
