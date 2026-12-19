# Eagles Progress Report API

This folder contains the Node.js and Express backend. The frontend communicates only with this API; database credentials and database connections remain server-side. Administrator login/session identity, dashboard statistics, academic-calendar management, and teacher OTP/result workflows are implemented.

## Database design

- `users` stores login identities and roles; `teacher_profiles` extends teacher users.
- `students` stores learner details. `classes` and `subjects` are reusable references, while `academic_years` own `terms`.
- `teacher_subject_assignments` links teachers, subjects, and academic periods; legacy class-based assignments remain supported. `student_class_assignments` records student enrollment history and permits one active class per student per year.
- `student_subject_marks` is the canonical result store. It links an enrollment, teacher assignment, subject, class, term, and academic year; uniqueness protects one mark per student/subject/class/period, and the database calculates the grade.
- `student_term_report_summaries` stores refreshed expected/marked subject counts, average, overall grade/position, pass status, and completion state.
- `teacher_auth_sessions` stores hashed opaque teacher sessions and CSRF tokens. `teacher_subject_results` remains only as a legacy source for migration/backfill and older admin analysis.
- `otp_authentication_records` remains an unused legacy foundation; teacher one-time passwords are issued and verified by Supabase Auth and are never stored in this database.
- Migration 002 adds `subject_form_offerings` for verified curriculum mappings, constrained teacher identity fields, and a hashed-token `auth_sessions` foundation.
- Migration 004 adds partial unique indexes allowing at most one active academic year and at most one open term per academic year. It aborts without changing data if existing rows conflict.
- Migration 007 adds creation timestamps and case-insensitive uniqueness for academic-year labels and term names. It aborts if existing calendar names conflict.
- Migration 008 adds teacher contact/status fields, period-specific subject assignments, teacher sessions, and teacher-submitted results while preserving legacy class assignments and marks.
- Migration 009 adds guardian details used by the live administrator student records.
- Migration 011 moves teacher mark entry to `student_subject_marks`, adds generated grades and tie-aware subject positions, backfills compatible legacy results, creates report summaries, and enables assignment-scoped RLS.
- Migration 013 adds an administrator-only, subject-scoped DELETE policy for permanent cleanup of subject marks.
- Migration 014 stores append-only class-teacher assignment and report-remark revisions by student, class, academic year, and term.

## Local environment

Use Node.js 20 or newer. From this folder, copy `.env.example` to `.env` and set values as needed:

```powershell
Copy-Item .env.example .env
```

`NODE_ENV` defaults to `development`, `PORT` defaults to `3000`, and local frontend origins default to `http://localhost:5501`, `http://127.0.0.1:5501`, and `http://[::1]:5501`. A database URL is optional for starting the API outside production, but database-backed endpoints—including administrator login—require `DATABASE_URL`. Production requires `DATABASE_URL` and `FRONTEND_ORIGINS`. The application database and administrator provisioning must target the same database and schema.

Keep `.env` out of version control. The repository ignores it; do not commit, paste into frontend files, or expose database credentials in logs or support requests. The production database URL must be a server-side PostgreSQL connection URL using `postgres://` or `postgresql://`. Do not add SSL parameters to the URL: the backend requires TLS with certificate verification enabled.

Supabase PostgreSQL is the intended database target. Stage 1 has not connected to Supabase; the frontend must never connect to it directly.
Authentication uses opaque server-side sessions in `HttpOnly` cookies, not JWTs in browser
storage. There is intentionally no `JWT_SECRET`; the only frontend session storage is the per-tab
CSRF token.

## Render configuration

Set these variables in the Render service's environment settings. Store the database URL only as a server-side secret:

```text
NODE_ENV=production
DATABASE_URL=<server-side PostgreSQL connection URL>
FRONTEND_ORIGINS=https://eaglesprogressreport.vercel.app
SUPABASE_URL=https://<project-ref>.supabase.co
SUPABASE_ANON_KEY=<project-anon-key>
# Optional server-side secret for Admin inviteUserByEmail requests:
# SUPABASE_SERVICE_ROLE_KEY=<server-side-service-role-key>
# Set this to the frontend origin or set-password URL; teacher invites always redirect to
# <configured origin>/set-password.html. Add the exact callback URLs below to Supabase Auth
# > URL Configuration > Redirect URLs (include every origin used for testing/deployment):
# http://localhost:5501/set-password.html
# http://127.0.0.1:5501/set-password.html
# http://[::1]:5501/set-password.html
# https://eaglesprogressreport.vercel.app/set-password.html
# SUPABASE_AUTH_REDIRECT_URL=https://eaglesprogressreport.vercel.app/set-password.html
```

If the frontend is tested on another local port or deployed on another hostname, add that exact `<origin>/set-password.html` URL as well.

Add any additional frontend origins as exact comma-separated HTTP/HTTPS origins, without paths, query strings, or fragments. Credentialed CORS is allowed only for these exact origins. The API permits requests without an `Origin` header.

## Frontend deployment

The static frontend has no build-time environment substitution. Before deployment, set the
`eagles-api-base` meta tag in **all** of `login.html`, `admin-dashboard.html`,
`teacher-dashboard.html`, `analysis.html`, and `set-password.html` to the backend's public HTTPS
origin, for example:

```html
<meta name="eagles-api-base" content="https://api.example.com">
```

Replace the example with the actual backend origin; do not leave the tag empty or put a database
URL in it. The browser clients append `/api` themselves. Add the exact frontend origin (without a
path) to the backend's comma-separated `FRONTEND_ORIGINS`. Configure `SUPABASE_AUTH_REDIRECT_URL`
and the matching Supabase Auth callback URL to the deployed frontend's
`/set-password.html` address. `FRONTEND_ORIGINS` is the CORS setting used by this backend;
`CORS_ORIGIN`, `FRONTEND_URL`, and `JWT_SECRET` are not application settings.

For reliable cookie authentication across browsers, preferably serve the frontend and API on the
same site using separate subdomains (for example, `reports.example.com` and
`api.example.com`) or a same-origin reverse proxy. Browsers may block cookies when the frontend
and API are on unrelated sites, even when credentialed CORS is configured. Verify teacher login
from a clean browser on the deployed origins before rollout.

The PostgreSQL pool is limited to 10 connections per Render process, with bounded connection and query timeouts. Pool capacity is per process: account for the maximum number of Render instances and other clients when staying within Supabase connection limits.

## Private administrator provisioning

The first administrator is provisioned only after migrations 001 and 002 and before migration 003. Use the private `scripts/provision-admin.js` CLI; there is no HTTP registration endpoint. The CLI fails closed unless all three target settings are provided separately from the migration connection:

```text
ADMIN_PROVISIONING_DATABASE_URL=<server-side provisioning connection URL>
ADMIN_PROVISIONING_DATABASE_NAME=<expected database name>
ADMIN_PROVISIONING_SCHEMA=<expected schema name>
ADMIN_PROVISIONING_DATABASE_SSL_CA_FILE=<optional provisioning CA path>
```

Before using the provisioning CLI, a trusted, non-superuser function-owner connection must install the protected function. The installer retains its no-argument local-test mode, which accepts only the fixed loopback provisioning-test database and its external identity marker. Production installation requires all of:

```text
ADMIN_PROVISIONING_FUNCTION_DATABASE_URL=<trusted PostgreSQL URL>
ADMIN_PROVISIONING_FUNCTION_DATABASE_HOST=<exact Supabase hostname>
ADMIN_PROVISIONING_FUNCTION_DATABASE_NAME=<expected database name>
ADMIN_PROVISIONING_FUNCTION_SCHEMA=public
ADMIN_PROVISIONING_FUNCTION_OWNER=<connected non-superuser function-owner role>
ADMIN_PROVISIONING_FUNCTION_ROLE=<least-privilege provisioning role>
ADMIN_PROVISIONING_FUNCTION_DATABASE_SSL_CA_FILE=<optional trusted CA file>
```

The function-owner and provisioning roles must already exist. The owner must be a non-elevated role with schema `USAGE`/`CREATE`, `users` column `INSERT` on email/role/active/password, and `SELECT` on role and migration version; it must not have direct `users` update/delete/truncate privileges. The provisioning role must have schema `USAGE`, the required read-only column privileges for `users` and `schema_migrations`, and no direct `users` write privileges or elevated role attributes. The installer verifies those conditions; it grants no schema/table privileges. It uses the shared advisory lock, validates the Supabase hostname, URL username, actual database, `public` schema, exact 001/002 migration checkpoint, users indexes, and absence of an existing administrator or provisioning function before DDL. It requires a command-line confirmation matching the configured `host/database/schema`, uses the backend TLS configuration with certificate verification enabled, and installs only the fixed `SECURITY DEFINER` function plus its owner and execute ACL. It never creates an administrator.

After separately approving and configuring the trusted target, production installation is explicitly invoked as:

```powershell
npm run db:install-provisioning-function -- --production --confirm-target <host>/<database>/public
```

The command refuses other schemas, non-Supabase hosts, mismatched confirmations, unverified TLS, malformed prerequisites, and provisioner roles with direct write or elevated privileges. Do not pass credentials in command-line arguments. The trusted connection URL and CA path remain environment configuration; installer errors suppress target details. The production installer is not the local test installer and must not be used until the target and required roles have been separately reviewed and approved.

The CLI verifies the connected database, schema, `users.id` UUID default, expected email and administrator uniqueness indexes, and the exact `schema_migrations` checkpoint (`001_initial_schema.sql` and `002_integrity_and_auth_foundation.sql`) before prompting for a concealed password. It uses Argon2id, the migration runner's transaction-scoped advisory lock, parameterized SQL, and refuses existing administrators and duplicate emails. It never uses `DATABASE_URL`, accepts passwords only through concealed input, and never modifies `schema_migrations`. Status mode performs an unlocked, read-only diagnostic check and may become stale if another process changes the database concurrently.

If the commit outcome is uncertain, the CLI does not retry or claim success. Verify the account with the read-only status command:

```powershell
npm run db:provision-admin -- --status --email administrator@example.com
```

The local provisioning-test role is `eagles_provisioning_test`. The initializer creates a separate `eagles_progress_report_provisioning_test` database and stores its generated password and identity marker outside the repository. After migrations 001 and 002 are applied in that dedicated database, a trusted migration-owned `SECURITY DEFINER` function creates the first active administrator. The provisioning role receives only database `CONNECT`, schema `USAGE`, column-level `SELECT` on the account and migration-ledger fields, and `EXECUTE` on that one fixed function; it receives no direct `INSERT`, `UPDATE`, or `DELETE` privilege on `users`. The function uses a fixed `search_path`, fully qualified objects, the shared advisory lock `74291863`, and enforces the single-active-administrator operation. PostgreSQL's normal permission on `pg_advisory_xact_lock` is used; no application-table DDL privilege is granted. The role must not own the schema, have `CREATE`, `ALTER`, `UPDATE`, `DELETE`, migration-ledger write, `CREATEROLE`, `CREATEDB`, or `SUPERUSER` privileges.

## Administrator authentication

The administrator auth API provides password login, server-side sessions, logout, and `GET /api/auth/me`. The protected `GET /api/admin/dashboard/stats` endpoint returns database-backed overview totals, total mark rows, and completed/incomplete report counts. `GET /api/admin/reports` serves the all-student report cards with term, class, subject, and student search filters. Examination outcomes are calculated from submitted results: English must be at least 50 and at least five non-English subjects must each be at least 50; incomplete reports have no final outcome. `POST /api/admin/reports/download` accepts selected student/class pairs and returns an individual PDF or a ZIP of complete reports. Downloads are generated from backend-loaded report data and require the administrator CSRF token. The academic calendar API provides `GET` and `POST /api/admin/academic-years`, `GET` and `POST /api/admin/terms`, and `PATCH /api/admin/academic-years/:id/active` and `/api/admin/terms/:id/active`.

The Admin Subjects view lists active and inactive subjects. `GET /api/admin/subjects/:id/deletion-impact` reports subject-specific dependent-record counts; `DELETE /api/admin/subjects/:id` permanently removes that subject's saved marks, legacy results, teacher assignments, curriculum offerings, and affected aggregate report-summary caches in one administrator-authenticated, CSRF-protected transaction. The transaction records the actor, subject identity, deletion time, and counts in `audit_logs`. Permanent subject cleanup requires migration `013_subject_deletion.sql`; it has not been applied to any database.

The backend uses PDFKit to generate A4 PDFs and yazl to stream bulk PDF archives. These report-download features do not require a database migration or production configuration change.

The Admin Teachers view uses `GET /api/admin/teachers`, `GET /api/admin/subjects`, `GET /api/admin/classes`, `POST /api/admin/teachers`, and `POST /api/admin/teachers/:id/resend-invite`. Creating or editing a teacher can assign one active class as their form-teacher class for the active year and term. The assignment is saved with the teacher's subject assignments and enables that teacher to view the class reports and save class-teacher remarks. Creating a teacher requires an active academic year and open term; the request creates a teacher profile and subject assignments in one transaction, then asks Supabase Auth to send an invitation using the `/set-password.html` redirect. The setup page accepts either Supabase's returned access token or an invite `token_hash` (which the backend exchanges with Supabase Auth). Verification diagnostics log URL parameter names and success/status metadata only; token values are never logged. Configure SMTP and the invitation template in Supabase Auth, and allow the exact localhost and deployed callback URLs listed above under URL Configuration > Redirect URLs. Email delivery failures are logged with the provider's error and do not roll back the teacher record. Requests that create or change records require the administrator session's CSRF token.

The admin Students view uses `GET /api/admin/students`, `GET /api/admin/classes`, `POST /api/admin/students`, and `PUT /api/admin/students/:id`. Student class placement uses `student_class_assignments` and permits one active class per student in the active academic year; omit the class to leave the student unassigned. Apply migration 009 before using the student endpoints.

Teacher login uses `POST /api/auth/teacher/send-otp` and `POST /api/auth/teacher/verify-otp`. Configure the Supabase email template to display its OTP token (`{{ .Token }}`), not only a confirmation link. Supabase Auth verifies the OTP; the API stores only a hashed opaque session token and hashed CSRF token associated with the teacher profile. Assigned form teachers can use `GET /api/teacher/reports?classId=…&termId=…` to view all progress reports for their assigned class and save class-teacher remarks; the API rejects requests for classes not assigned to the authenticated teacher. Teacher mark entry remains in **My Results**: `GET /api/teacher/result-entry` returns the teacher's assigned classes, subjects, and full class roster; `PUT /api/teacher/results` validates the complete roster and upserts marks. The API recalculates subject ranks and student-term summaries on every save. Principal remarks are saved through the administrator-only Reports/Remarks view. The former per-student report endpoints are retired so teachers cannot view or edit another teacher's subject results. Teacher state is not stored in `localStorage`.

The session cookie is named `eagles_session`, contains an opaque random token, and stores only
SHA-256 token hashes in `auth_sessions`. Sessions have a 30-minute idle timeout and an 8-hour
absolute lifetime. Teacher sessions use a separate `eagles_teacher_session` cookie with the same timeout and security policy.

Cookie policy:

- Production uses `HttpOnly`, `Secure`, `SameSite=None`, and no explicit `Domain`.
- Development uses `HttpOnly`, `Secure=false`, and `SameSite=Lax`.
- `__Host-` is not used because the approved frontend is documented as a separately deployed
  origin and the cookie must be readable from the API deployment.
- Production frontend deployments must set the `eagles-api-base` meta tag in
  `login.html`, `admin-dashboard.html`, `teacher-dashboard.html`, `analysis.html`, and
  `set-password.html` to the backend HTTP/HTTPS origin, for example
  `<meta name="eagles-api-base" content="https://api.example">`. The frontend reports a clear
  configuration error if this is missing or invalid rather than assuming the frontend origin.
  Localhost development defaults to port `3000` on the same loopback hostname as the frontend,
  keeping the session cookie same-site. Set the meta tag explicitly when using a different local
  API address. Cross-origin production deployments also require HTTPS,
  exact `FRONTEND_ORIGINS`, and credentialed CORS.
- `SameSite=None` requires HTTPS in production. If the frontend and API share a registrable site,
  `SameSite=Lax` may be revisited, but it must not be changed solely to mask an origin mismatch.

State-changing cookie-authenticated requests require both an exact allowed `Origin` and the
per-session `X-CSRF-Token` returned at login. Admin and teacher CSRF tokens are stored separately
in the tab's `sessionStorage`; only their SHA-256 hashes are stored in the corresponding session tables.

The application must never accept or use a user, role, or teacher ID supplied in request data.
Authentication and result-write authorization are enforced by the API. The reporting RLS policies
also depend on transaction-local identity settings set by trusted backend code. The runtime
`DATABASE_URL` role must not be a PostgreSQL superuser or have `BYPASSRLS`; those roles bypass even
forced row-level security. Verify this role configuration before relying on RLS in deployment.
Database actor attribution and least-privilege production role design remain separate operational
requirements.

Provisioning creates the first administrator at the 001/002 migration checkpoint, but login
requires migration `003_auth_security.sql`, and session creation also requires
`005_auth_session_activity.sql`. The dashboard name and reporting-period statistics also require
`004_academic_period_uniqueness.sql`, `006_admin_display_name.sql`, and
`007_academic_calendar_records.sql`, and `011_reporting_workflow.sql` for teacher reports. The
application does not apply migrations automatically.
Apply these migrations only through the separately reviewed migration procedure for the
intended database.

## Health and tests

- `GET /api/health` checks application health without contacting PostgreSQL.
- `GET /api/health?check=database` runs `SELECT 1`; database failures return a generic `503`.
- `npm test` and `npm run test:unit` run only database-independent tests: application/configuration tests, migration-runner tests with mocks and temporary files, local target-policy tests, and static migration checks. They do not start Docker, connect to a database, execute migrations, or contact Supabase. The Stage 1 placeholder in `test/stage1-postgres.integration.mjs` remains unconditionally disabled, always skips when discovered, and has no connection path.
- `npm run test:integration:stage2` explicitly selects `test/stage2-postgres.integration.test.js`. That test is skipped unless both `NODE_ENV=test` and `STAGE2_POSTGRES_INTEGRATION=1` are set, and then still verifies the local endpoint, Docker port binding, role, server version, database, and identity marker before test mutations. Provisioning and integration execution are separate actions and each requires separate explicit authorization; do not set these values or run this command without that authorization.
- `npm run test:integration:provision-admin` explicitly selects `test/provision-admin-postgres.integration.test.js`. It is skipped unless both `NODE_ENV=test` and `STAGE2_POSTGRES_PROVISIONING_INTEGRATION=1` are set. It requires the separate `eagles_progress_report_provisioning_test` database, its dedicated identity marker, PostgreSQL 17, the approved loopback port, and the exact 001–002 checkpoint; it must never be pointed at Supabase, production, the shared Stage 2 database, or a database that has already applied migration 003 or later.
- Stage 2 is restricted to PostgreSQL 17 at `127.0.0.1:54329`, database `eagles_progress_report_test`, and schema `eagles_stage2`. The harness rejects other hosts, ports, databases, roles, query parameters, and arbitrary external database URLs, including Supabase URLs. It also checks the actual Docker port binding, server version, server port, connected database and role, and the exact unique database identity marker.
- The identity marker is generated during local provisioning and stored in `%LOCALAPPDATA%\EaglesProgressReport\stage2\database-identity`, separate from PostgreSQL. Bootstrap stores the marker in `eagles_stage2.stage2_database_identity`; every migration or application connection in the integration test verifies the connected database, role, server version and port, and exact marker before migration or test-data mutation. Credentials, the marker, and bootstrap SQL remain outside the synchronized workspace; the credential directory is ACL-restricted to the current Windows user, Local System, and local Administrators.
- The roles have distinct responsibilities: `stage2_bootstrap` is the container's initial PostgreSQL superuser, used only by the image's first-start initialization to apply the local bootstrap SQL; `eagles_migration_test` owns the two local test schemas and runs migrations; `eagles_app_test` has only the table privileges needed by the Stage 2 fixtures; and `eagles_provisioning_test` has only the narrowly scoped function-execution and read privileges described above. Public database `CONNECT`, temporary-table, and database `CREATE` privileges are revoked on the dedicated provisioning database. The application and provisioning roles have no schema `CREATE`, table `INSERT`/`UPDATE`/`DELETE`, database creation, role-management, or ownership privileges. No separate production administrator role is created by this local harness.
- The Stage 2 roles use `eagles_stage2, pg_catalog`; the provisioning roles use `eagles_provisioning, pg_catalog`. The migration runner also sets this path transaction-locally during each migration run; neither setting adds `public` to the integration path.
- Provisioning assets are `compose.stage2.yml` and `scripts/initialize-stage2-local.ps1`. The initializer requires `-ConfirmProvisioning`, refuses an existing credential directory, container, or named Docker volume, and only writes local provisioning files; it does not start containers. PostgreSQL's public port mapping is explicitly loopback-only (`127.0.0.1:54329:5432`). Local integration disables TLS only in the tightly scoped test pool policy; development and production pools continue to require verified TLS.
- Migration-created schema objects and the `schema_migrations` ledger are persistent setup and must remain in place. The integration suite never drops or truncates schema objects and never removes Docker resources. Failed-migration coverage checks that transactional DDL and the attempted ledger row are rolled back without deleting database resources. Test fixtures use transactions and are rolled back; the migration ledger and schema are asserted to persist.
- Integration coverage includes ordered migration application, idempotent ledger behavior, isolated-schema placement, transactional failure rollback, advisory-lock concurrency using `SELECT pg_advisory_xact_lock($1)` with lock ID `74291863` after `BEGIN`, database constraints, and application-role privilege limits. No credentials are printed, passed in command-line arguments, or committed.

Local provisioning and integration testing are separate steps. Each requires explicit approval before its corresponding command is run. After separately authorizing local provisioning, from this folder:

```powershell
.\scripts\initialize-stage2-local.ps1 -ConfirmProvisioning
$env:STAGE2_LOCAL_DIR = Join-Path $env:LOCALAPPDATA 'EaglesProgressReport\stage2'
docker compose -f .\compose.stage2.yml up -d
```

Only after separate authorization to execute the PostgreSQL integration tests:

```powershell
$env:NODE_ENV = 'test'
$env:STAGE2_POSTGRES_INTEGRATION = '1'
node --test .\test\stage2-postgres.integration.test.js
```

Do not run either command as part of database-independent validation. Do not remove the named Docker volume or automatically clean up either database.

If initialization stops part way through, stop and inspect the protected credential directory, Docker container, named volume, and the two database identity markers before retrying. The initializer never overwrites an existing credential directory, container, or volume. A missing provisioning role or function is a setup failure: repair it with a separately reviewed local bootstrap/setup action, then rerun the gated checks; do not grant the role direct table INSERT and do not reuse the Stage 2 database. An existing Stage 2 environment remains untouched. For a fresh provisioning environment, use a new explicitly marked local database and credentials, verify the database name, schema, marker, role, PostgreSQL 17 and loopback port, and only then apply migrations 001 and 002. Never point `STAGE2_LOCAL_DIR`, either integration flag, or a provisioning URL at the repository, Supabase, or production.

## Migration safety

Migrations in `src/db/migrations/` are applied in filename order by `src/db/migration-runner.js`, which accepts an injected pool and migration directory. The CLI wrapper remains `scripts/migrate.js`. The runner validates and quotes the schema, sets a transaction-local search path, acquires the advisory lock after beginning a transaction, and records applied filenames in `schema_migrations`. Migration `001_initial_schema.sql` is immutable; `002_integrity_and_auth_foundation.sql` is additive and refuses incompatible legacy teacher profiles before changing the schema.

Migration `004_academic_period_uniqueness.sql` checks for multiple active academic years and multiple open terms within a year before creating its unique indexes. It does not choose or update records to resolve conflicts; review conflicting rows explicitly before retrying. This migration has not been run against Supabase.

Migration `007_academic_calendar_records.sql` adds timestamps and normalized unique indexes for academic-year labels and term names. It also refuses conflicting existing names without changing records; review duplicates explicitly before retrying. It has not been run against Supabase.

Migration `008_teacher_workflows.sql` is prepared but has not been applied. It backfills teacher names, email, and active status from existing teacher/user rows and fails closed if a profile has a blank name. It preserves existing class-based assignment and mark records while allowing new period-only assignments. Review the migration and confirm the intended database and backup before applying it; teacher APIs require migration 008.

Migration `011_reporting_workflow.sql` is prepared but has not been applied. It changes the canonical mark key to include class, backfills compatible legacy results, adds generated grades/positions and report-summary storage, and enables forced RLS policies. Review legacy duplicates and confirm the intended database, non-superuser runtime role, and backup before applying it; the new My Results and Admin Reports views require migration 011.

Migration `013_subject_deletion.sql` adds the narrowly scoped forced-RLS policy required to delete marks for one explicitly selected subject. Apply it through the reviewed migration procedure before enabling permanent subject cleanup; it does not add cascading foreign keys or change existing records.

Migration `014_student_report_remarks.sql` creates append-only class-teacher assignment and report-remark history. Apply it before enabling form-teacher assignments, teacher report viewing, or saved principal/class-teacher remarks.

Unit tests do not connect to a database, execute migrations, or contact Supabase; Supabase Auth requests are stubbed in tests. Do not execute migrations against production or a persistent development database without a separately reviewed, explicitly authorized migration procedure and verified backup. No subject-to-form offerings or user-role backfills are guessed by migration 002.

Do not use Docker volume removal, broad cleanup commands, or cleanup scripts for this environment. A mismatched or existing local volume is a stop condition and must not be deleted or reset by the harness. No PostgreSQL integration test was run as part of this implementation.

## Teacher result-write authorization

Teacher class-result saves run in one transaction. They validate the authenticated teacher, active subject assignment, open term, exact class roster, and 0–100 marks before upserting into `student_subject_marks`. Grades are generated in PostgreSQL; subject positions use `rank()` per class/subject/term, and report summaries are refreshed across all expected class subjects. The backend checks assignment ownership and the RLS policies apply the same teacher scope to mark reads and writes. Frontend validation remains a usability layer, not an authorization boundary.
