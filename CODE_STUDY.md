# Eagles Progress Report - Whole Code Study

## 1. Purpose and Executive Summary

This repository contains the Eagles Rising High School progress-reporting application, with a vanilla HTML/JavaScript frontend and a PostgreSQL-backed API.

Administrative records, teacher assignments, student placements, academic periods, dashboard statistics, and performance results are read from authenticated APIs. The analysis page filters saved database results; it does not seed or persist sample records in browser storage.

Sections 8–17 preserve historical infrastructure-review findings and roadmap notes from before these API-backed workflows were added. When those sections conflict with current behavior, the source files and sections 1–7 are authoritative.

## 2. Repository Map

### Frontend pages

| Surface | File | Responsibility |
|---|---|---|
| Administrator dashboard | `admin-dashboard.html`, `css/admin-dashboard.css`, `js/admin-dashboard.js` | Database-backed administration, including confirmed permanent subject cleanup |
| Teacher dashboard | `teacher-dashboard.html`, `css/teacher-dashboard.css`, `js/teacher-dashboard.js` | Authenticated teacher profile, assignments, classes, subjects, and submission progress |
| Report editor | `reports.html`, `css/report.css`, `js/report.js` | Report fields, live preview, print layout, and API-backed subject results |
| Class analysis | `analysis.html`, `css/analysis.css`, `js/analysis.js`, `js/performance-client.js` | API-backed class analysis and class-level printing; learner results remain screen-only |

There is no `index.html` in the current worktree. Entry pages must be opened or linked directly.

### Backend

| Surface | File | Responsibility |
|---|---|---|
| Express assembly | `backend/src/app.js` | Security headers, origin checks, credentialed CORS, JSON parsing, and API routes |
| Process startup | `backend/src/server.js` | Port listening and graceful database-pool shutdown |
| Environment | `backend/src/config/env.js` | Development defaults and strict environment validation |
| PostgreSQL pool | `backend/src/config/database.js` | Verified-TLS pool and bounded connection/query settings |
| Health route | `backend/src/routes/health.js` | Application health and optional `SELECT 1` database check |
| Administrator auth route | `backend/src/routes/auth.js` | Login, logout, and authenticated `/api/auth/me` identity |
| Administrator data route | `backend/src/routes/admin.js` | Authenticated administration, including transactional subject deletion and audit logging |
| Validation middleware | `backend/src/middleware/request-validation.js` | Zod-safe parsing and 400 responses |
| Error middleware | `backend/src/middleware/error-handler.js` | 404 and generic/error JSON responses |
| Migration runner | `backend/scripts/migrate.js` | Transactional advisory-lock migration, ordered SQL files, and migration ledger |
| SQL schema | `backend/src/db/migrations/001_initial_schema.sql` | Core users, school, academic, enrollment, mark, OTP, and audit model |
| SQL hardening | `backend/src/db/migrations/002_integrity_and_auth_foundation.sql` | Teacher identity constraints, staff/subject codes, subject offerings, and session foundation |
| Authentication foundation | `backend/src/db/migrations/003_auth_security.sql` | CSRF session hashes, login rate-limit buckets, and administrator password constraint |
| Subject deletion policy | `backend/src/db/migrations/013_subject_deletion.sql` | Restricts administrator mark deletion to the selected subject within its transaction |

The backend package requires Node.js 20+, uses Express 5, CORS, Helmet, PostgreSQL `pg`, Zod, and dotenv.

## 3. End-to-End Information Architecture

```text
Browser page
  -> DOM event / form input
  -> authenticated API client
  -> Express app
  -> origin and CORS middleware
  -> Helmet and JSON parsing
  -> route/query validation
  -> PostgreSQL pool
  -> SQL tables
  -> JSON response
  -> page rendering and filter calculations
```

The frontend keeps view state in memory. Authentication-related CSRF tokens remain managed by the existing auth client.

## 4. Administrator Dashboard

### Entry and rendering

`admin-dashboard.js` validates the administrator session using the existing auth client and renders the active view into `#content`. Class, student, subject, teacher, academic-period, statistics, and performance data are fetched from authenticated APIs.

### Information flow

```text
Click add/edit/archive or submit a form
  -> dashboard event handler
  -> validate form and selected records
  -> authenticated API request
  -> PostgreSQL transaction or query
  -> rerender current view with API response
```

### Management areas

The administrator script contains views for:

- dashboard overview;
- teachers;
- students;
- classes;
- subjects;
- academic years and terms;
- teacher assignments;
- marks and results;
- performance;
- report/completion tracking;
- audit logs;
- system settings.

### Current dashboard data status

- **Live from backend:** administrator identity, dashboard statistics, class records, student records and placements, subject catalogue, teacher profiles and subject assignments, academic years/terms, and saved performance results.
- **Reports pending:** explicitly shown as “Coming soon” with a zero placeholder until teacher report submission is complete; it is not derived from teacher counts.
- **Unavailable APIs:** unsupported assignment-management, audit, and settings operations show an unavailable/empty state rather than mutating demo data.

### What works well

- API-backed records are fetched through authenticated client methods.
- Class archiving preserves linked student and teacher history.
- Escape functions are used in much of the generated HTML.
- Class and subject filters drive saved-result charts and tables.
- Errors and post-save refresh failures are surfaced to the administrator.

### Current limitations

- Audit and system settings are not exposed through live administrator APIs.
- Reports-pending calculations are intentionally deferred until teacher submissions are implemented.
- Performance results depend on persisted report records and active student-class assignments in the database.

## 5. Teacher Dashboard

The teacher dashboard obtains the signed-in teacher, active period, assignments, classes, subjects, and submission progress through authenticated API requests. It renders empty and error states when API data is unavailable.

### Information flow

```text
Verify teacher session
  -> fetch teacher profile and active-period assignments
  -> fetch submission progress
  -> render API-backed views
```

The report editor independently verifies the same teacher session and loads current students and their assigned subjects.

### Current behavior

- Teacher subject assignments are relational database records.
- Access checks and result writes are enforced by backend routes.
- Reports pending remains intentionally deferred in the administrator dashboard.

## 6. Report Editor

`report.js` keeps the selected learner and editor fields in page memory. It loads the authenticated teacher, active period, students, and the selected learner's database-backed subject results through `EaglesAuth`.

```text
Teacher selects a learner
  -> load assigned subjects and saved results
  -> edit permitted marks and remarks
  -> validate the result values
  -> PUT results through the authenticated teacher API
  -> reload saved results and render the preview
```

Grade calculations use the report scale:

- A: 85-100
- B: 75-84
- C: 65-74
- D: 50-64
- F: 0-49

### Print behavior

`window.print()` uses the print stylesheet and preview. Results are saved to the backend before the UI reports success.

## 7. Class Analysis

`analysis.html` loads the authenticated performance client and populates year, term, class, and subject filters from the database-backed analysis endpoint. Filter changes request matching persisted results; the browser calculates the displayed averages and grade distribution from those results only.

When no saved result matches the filters, the page displays the requested empty state and clears its charts and table. It does not read local or session storage and does not use sample students, marks, or chart values.

## 8. Backend Startup and Request Flow

### Environment

`parseEnv` supplies:

- `development` mode;
- port `3000`;
- local frontend origins `http://localhost:5501` and `http://127.0.0.1:5501`.

Production requires:

- `NODE_ENV=production`;
- `DATABASE_URL`;
- `FRONTEND_ORIGINS`.

Database URLs must use `postgres:` or `postgresql:` and must not include SSL parameters. SSL is always configured with `rejectUnauthorized: true`. Frontend origins must be exact HTTP/HTTPS origins without paths, credentials, queries, or fragments.

### Express flow

`createApp` performs:

1. `x-powered-by` removal;
2. Helmet headers;
3. manual exact-Origin rejection with HTTP 403;
4. CORS configuration for exact origins, common methods, and `Content-Type`;
5. JSON parsing with a 16 KB limit;
6. `/api/health`;
7. 404 handling;
8. centralized error handling.

Originless requests are allowed. This is useful for health probes and non-browser clients but is not itself authentication or authorization.

CORS credentials are disabled.

### Database pool

The pool:

- is created once;
- has a maximum of 10 connections;
- has a 5-second connection timeout;
- has a 30-second idle timeout;
- applies 10-second query and statement timeouts;
- requires verified TLS.

Pool capacity is per application process. This is important for Render plus Supabase connection limits.

### Health endpoint

`GET /api/health` returns application status without a pool call.

`GET /api/health?check=database` executes `SELECT 1`. Database failures become a generic HTTP 503 response and do not disclose database errors.

Unknown `check` values are rejected by Zod validation.

### Error behavior

- Unknown routes return 404 JSON.
- Production 500 responses hide internal messages.
- Development 500 responses can include the original error message.
- Database health deliberately provides no internal error detail.

### Graceful shutdown

The process listens with `app.listen`, logs SIGINT/SIGTERM, closes the HTTP server, closes the PostgreSQL pool, and sets a failure exit code if shutdown fails.

## 9. Migration and Database Model

### Migration runner

The runner:

1. obtains a pool client;
2. begins a transaction;
3. acquires advisory lock `74291863` with `SELECT pg_advisory_xact_lock($1)`;
4. ensures `schema_migrations`;
5. reads applied versions;
6. reads migration files;
7. applies unexecuted files in filename order;
8. inserts migration filenames into the ledger;
9. commits;
10. rolls back on failure.

Migrations are not run automatically during server startup. They are run explicitly with `npm run db:migrate`.

The lock, ledger, and transaction are strong patterns. SQL migrations can add constraints and roll back in the same transaction.

### Core schema

Migration 001 establishes:

- users and roles;
- teacher profiles;
- students;
- classes and subjects;
- academic years and terms;
- teacher subject assignments;
- student class assignments;
- student subject marks;
- OTP authentication records;
- audit logs.

### Integrity and relationship rules

The schema has several strong constraints:

- email uniqueness is case-insensitive;
- teacher profile identity is one-to-one with a user;
- student admission numbers are unique;
- class form numbers are restricted to 1-4;
- subject and academic-year names are unique;
- only one active class assignment is allowed per student per year;
- student enrollment and mark foreign keys bind student, class, and year;
- mark teacher assignments bind teacher assignment, class, subject, and year;
- mark terms bind to academic year;
- mark values must be 0-100;
- unique marks are enforced for student, subject, term, and academic year.

Migration 002 adds:

- a composite user ID/role uniqueness constraint;
- password hash storage;
- at-most-one-administrator indexing;
- closed-by-default terms;
- teacher role and staff/phone constraints;
- case-insensitive staff and subject codes;
- subject-to-form offerings;
- hashed authentication sessions.

Migration 003 adds:

- CSRF hashes for auth sessions;
- hashed login-rate-limit buckets;
- password requirements for existing and future administrators.

No migrations are run in the tested environment, and no migration integration database is available in the repository.

## 10. Frontend-to-Backend Mapping and Gaps

### Concept comparison

| Concept | Frontend demo | Backend schema |
|---|---|---|
| Identity | Sample names and browser strings | `users`, `teacher_profiles` |
| Student | `id`, admission number, name, class, year | `students`, `student_class_assignments` |
| Teacher | Profile and subject IDs | `users`, `teacher_profiles` |
| Class | ID, name, form, stream, year | `classes`, `student_class_assignments` |
| Subject | ID, name, code, forms | `subjects`, `subject_form_offerings` |
| Academic year | ID, label, active | `academic_years` |
| Term | ID, name, dates, open | `terms`, `is_open` |
| Assignment | Teacher/class/subject/year, plus demo term | `teacher_subject_assignments` |
| Mark | Assignment/student/term/mark | `student_subject_marks` with many composite constraints |
| Audit | Browser object with arbitrary actor | `audit_logs` with `actor_user_id`, entity fields, and JSONB details |
| Authentication | None | OTP, password hash, sessions, CSRF, and rate limits modeled |

### Contract mismatch

The strongest mismatch is in marks and assignments:

- The teacher and administrator demos include term IDs in assignments.
- The core backend `teacher_subject_assignments` table is academic-year-based and does not contain a term ID.
- The report/editor and analysis records are period strings and no database IDs.
- The backend mark table is based on a specific student class assignment and teacher subject assignment.

The correct integration should use backend IDs and server-authenticated identities rather than translating demo strings at the frontend.

### Separate data islands

The frontend currently maintains four independent information sources:

1. Administrator local demo object.
2. Teacher embedded demo object.
3. Report editor local report.
4. Analysis class-result list.

The backend can become the integration boundary, but not until route and service contracts are implemented.

## 11. Security Findings

### Present strengths

- Database credentials remain server-side.
- Production database URL validation rejects malformed URLs.
- SSL parameters are rejected in favor of verified-TLS configuration.
- CORS origins are exact in production.
- Helmet and disabled `x-powered-by` reduce response leakage.
- Health database errors are generic.
- Migration 002 refuses incompatible teacher roles.
- Migration 003 refuses administrators without password hashes.
- Password and OTP values are represented through hashes rather than plain-text columns.
- CSRF and login rate-limit foundations are present.

### Current risks

1. **No authentication or authorization API.** Anyone with the page can perform demo actions.
2. **Browser localStorage is fully editable.** It is unsuitable for grades, roles, or audit records.
3. **No server-side marks workflow.** Frontend range checks can be bypassed.
4. **No tenant or role boundary.** Database tables exist, but no Express route enforces roles.
5. **Origin checks are not authentication.** Exact-Origin CORS checks should not be treated as login.
6. **Admin audit is local only.** It is not authoritative or tamper-resistant.
7. **Long-lived sessions are modeled but behavior is not implemented.** CSRF and revoked-session handling are not yet in application code.
8. **External fonts and resources are loaded.** Browser privacy and availability depend on Google Fonts if used.
9. **Content security policy is not configured explicitly.** Helmet defaults are useful but do not enforce an application-specific CSP.
10. **No rate limiting middleware exists.** The database foundation exists, but HTTP enforcement is absent.

## 12. Reliability and Correctness Findings

### Strong areas

- Database-independent tests pass.
- Environment parsing is strict and tested.
- Pool settings are bounded.
- Health route behavior is tested with fake pools.
- Migration file hashes and structures are tested.
- Migration 001 is explicitly immutable in tests.
- Migration runner uses an ordered, transaction-scoped lock and ledger.
- Local report data is recovered with safe fallbacks.
- Analysis rejects malformed marks.

### Gaps

- PostgreSQL integration tests are unconditionally skipped.
- Migrations have not been executed against verified disposable PostgreSQL.
- No end-to-end browser tests exist.
- No unit tests exist for the large administrator and teacher JavaScript modules.
- No API contract tests exist because no business API exists.
- No persisted database seeding or fixture cleanup is implemented.
- No conflict or optimistic concurrency handling exists.
- No transaction behavior is implemented for mark writes.
- Browser storage failures can leave data partially unsaved.
- The report editor's 250 ms save is debounced but not exposed as a storage commit status when the tab closes immediately.
- Cross-tab conflict handling is absent.

## 13. Accessibility and UX Findings

### Strong areas

- Most controls have labels or accessible names.
- Status areas use `role="status"` and `aria-live` where relevant.
- Dialog and navigation structures are present.
- Mobile sidebars and scrims are implemented.
- SVG charts expose accessible labels.
- The report and analysis have semantic headings and tables.
- Print-specific CSS is separated.

### Gaps

- The report subject table uses generated inputs and remove buttons; keyboard behavior may need a complete end-to-end pass.
- Mobile breakpoints and print layout should be visually validated in browser screenshots.
- Dialog focus restoration and focus trap behavior may be inconsistent across browsers.
- Toast messages may be too brief for important data-loss errors.
- Several user-generated table values rely on escaping but should also be rechecked after rendering changes.
- No skip link or multi-page layout navigation is used.
- Color alone appears in status/grade concepts; text and labels often accompany it.

## 14. Test Status

Running `node --test` in `backend/` produced:

- 19 passing tests;
- 1 deliberately skipped integration placeholder;
- 0 failures.

Covered:

- environment defaults and validation;
- production database requirements;
- database URL and SSL constraints;
- pool limits and timeout settings;
- exact CORS origins;
- originless requests;
- application and database health behavior;
- generic database error responses;
- migration hashes and migration structures;
- migration 003 constraints;
- migration ordering and runner lock contract;
- disabled integration harness safety.

Not covered:

- PostgreSQL connectivity;
- migrations against PostgreSQL;
- migration ledger behavior;
- transaction rollback;
- advisory-lock concurrency;
- all relational constraints;
- authentication;
- mark writes;
- administrator workflows;
- teacher workflows;
- report persistence;
- browser analysis;
- print layout.

## 15. Recommended Target Architecture

```text
Browser
  -> HTTPS frontend
  -> authentication cookie or bearer-session API
  -> Express API
      -> auth middleware
      -> role middleware
      -> Zod request schemas
      -> service/transaction layer
      -> PostgreSQL

Browser page state
  is a presentation cache only

PostgreSQL
  is the system of record

Teacher/admin actions
  are reconciled with server data

Audit
  is written by the server transaction
```

### Recommended API domains

1. Authentication and sessions.
2. Current teacher/admin identity.
3. Academic years and terms.
4. Classes and subjects.
5. Student enrollment.
6. Teacher assignments.
7. Mark reads and transactional mark writes.
8. Report generation.
9. Class/performance aggregation.
10. Audit history.
11. System settings.

### Recommended request examples

These names are conceptual and do not yet exist in the code:

- `GET /api/me`
- `GET /api/teacher/period-context`
- `GET /api/teacher/classes`
- `GET /api/teacher/subjects`
- `GET /api/teacher/assignments`
- `GET /api/marks`
- `PUT /api/marks/:id`
- `POST /api/reports/:studentId/submit`
- `GET /api/analysis/classes/:classId`
- `GET /api/admin/...`

The frontend should use stable database IDs, not display names or browser-generated keys.

## 16. Prioritized Roadmap

### Priority 1 - Authentication and authorization

- Implement login, password/OTP as appropriate, sessions, logout, CSRF, and rate limiting.
- Add authenticated user middleware.
- Enforce admin and teacher role boundaries server-side.
- Prevent unauthenticated or cross-role access.
- Replace teacher and administrator demo identities with `/api/me`.

### Priority 2 - Normalize frontend state

- Choose an API client and response conventions.
- Create shared frontend types/contracts or a schema package.
- Add loading, error, retry, unauthorized, and stale-data states.
- Remove browser storage as the system of record.
- Preserve it only as an optional draft cache.

### Priority 3 - Implement transactional mark writes

Future mark writes must:

1. authenticate and authorize the actor;
2. verify teacher ownership and assignment status;
3. verify the exact student enrollment;
4. enforce enrollment status/date rules;
6. lock and verify that the term is open;
7. write marks;
8. return conflicts explicitly;
9. rely on database constraints as final safeguards;
10. write server audit records in the same transaction.

### Priority 4 - Keep analysis database-backed

- Keep class and subject filter options sourced from database records.
- Keep performance charts and tables driven by the authenticated analysis endpoint.
- Preserve the empty state when no report results are available.

### Priority 5 - Add safe integration testing

- Provision a separately verified disposable local PostgreSQL instance.
- Use a restricted test role and isolated schema.
- Test migration ordering, ledger behavior, rollback, advisory locks, and constraints.
- Test mark-write transactions and authorization.
- Test CORS and API authentication.
- Add browser tests for navigation, report validation, print, and local-storage migration.

### Priority 6 - Hardening and operations

- Configure an explicit CSP appropriate for hosted assets.
- Add structured logging and a request ID.
- Add HTTP rate limits.
- Add secure cookies if cookie-based sessions are used.
- Add health readiness details separately from public liveness if needed.
- Document Render/Supabase deployment, migrations, backup, and rollback.
- Add pagination and query limits to future list endpoints.

## 17. Overall Assessment

### Well implemented

- The frontend has a polished, complete demonstration experience.
- Live report preview and print layout are useful and internally consistent.
- Browser storage flows are understandable and mostly resilient.
- The backend configuration is cautious and tested.
- CORS, TLS, and database pool boundaries are defensible.
- SQL migrations are strong, constrained, ordered, and transactional.
- Database-independent tests have meaningful coverage of configuration and migration structure.
- The repository clearly documents the Stage 1 boundaries and unimplemented features.

### Not yet acceptable as production software

- No authentication or authorization is implemented.
- No frontend mutation reaches the backend.
- Browser storage is not an authoritative school-record database.
- Administrator and teacher demo datasets do not share state.
- Mark write operations do not exist.
- Audit logs are browser-local or schema-only.
- PostgreSQL integration behavior is untested.
- No end-to-end or browser test suite exists.
- The report and analysis features cannot currently represent real classes or students reliably.

The repository is therefore in a good Stage 1/Stage 2 foundation position, but it is not yet an integrated school records application.
