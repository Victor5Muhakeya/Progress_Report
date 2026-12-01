import { Router } from "express";
import { z } from "zod";
import argon2 from "argon2";
import { validateRequest } from "../middleware/request-validation.js";
import { createAuthenticationMiddleware, createCsrfMiddleware } from "../middleware/authentication.js";
import {
    createTeacherAuthenticationMiddleware,
    createTeacherCsrfMiddleware,
    TEACHER_SESSION_COOKIE
} from "../middleware/teacher-authentication.js";
import { createSupabaseAuthClient } from "../auth/supabase-auth.js";
import {
    ABSOLUTE_TIMEOUT_MS,
    LOGIN_RATE_LIMIT_ATTEMPTS,
    LOGIN_RATE_LIMIT_WINDOW_MS,
    createOpaqueToken,
    getCookieOptions,
    hashOpaqueToken,
    normalizeEmail,
    sessionCookieName
} from "../auth/session.js";

const loginSchema = z.object({
    email: z.string().trim().min(1).max(320),
    password: z.string().min(1).max(1024)
}).strict();
const teacherOtpRequestSchema = z.object({
    email: z.string().trim().email().max(320)
}).strict();
const teacherOtpVerifySchema = z.object({
    email: z.string().trim().email().max(320),
    token: z.string().trim().regex(/^\d{6}$/)
}).strict();

const teacherOtpMessage = "If this email belongs to an active teacher, a one-time password has been sent.";

function providerErrorStatus(error, isVerification = false) {
    if (error?.status === 503) return 503;
    if (error?.status === 429) return 429;
    return isVerification && [400, 401, 422].includes(error?.status) ? 401 : 502;
}

function bucketHash(email, request) {
    const address = request.ip || "unknown";
    return hashOpaqueToken(`login:${email}:${address}`);
}

async function checkLoginRateLimit(pool, bucket, now) {
    const { rows } = await pool.query(`
        INSERT INTO auth_login_rate_limits
            (bucket_hash, window_started_at, attempt_count, expires_at)
        VALUES ($1, $2, 1, $3)
        ON CONFLICT (bucket_hash) DO UPDATE
        SET window_started_at = CASE
                WHEN auth_login_rate_limits.expires_at <= EXCLUDED.window_started_at
                    THEN EXCLUDED.window_started_at
                ELSE auth_login_rate_limits.window_started_at
            END,
            attempt_count = CASE
                WHEN auth_login_rate_limits.expires_at <= EXCLUDED.window_started_at
                    THEN 1
                ELSE auth_login_rate_limits.attempt_count + 1
            END,
            expires_at = CASE
                WHEN auth_login_rate_limits.expires_at <= EXCLUDED.window_started_at
                    THEN EXCLUDED.expires_at
                ELSE auth_login_rate_limits.expires_at
            END
        RETURNING attempt_count
    `, [bucket, now, new Date(now.getTime() + LOGIN_RATE_LIMIT_WINDOW_MS)]);
    return (rows[0]?.attempt_count ?? 0) <= LOGIN_RATE_LIMIT_ATTEMPTS;
}

async function resetLoginRateLimit(pool, bucket) {
    await pool.query("DELETE FROM auth_login_rate_limits WHERE bucket_hash = $1", [bucket]);
}

function logLoginFailure(stage, error) {
    const databaseCode = typeof error?.code === "string" && /^[0-9A-Z]{5}$/.test(error.code)
        ? ` (database error ${error.code})`
        : "";
    console.error(`Administrator login failed during ${stage}${databaseCode}.`);
}

export function createAuthRouter({ poolProvider, appConfig }) {
    const router = Router();
    const authenticate = createAuthenticationMiddleware({
        poolProvider,
        nodeEnv: appConfig.nodeEnv
    });
    const requireCsrf = createCsrfMiddleware();
    const authenticateTeacher = createTeacherAuthenticationMiddleware({
        poolProvider,
        nodeEnv: appConfig.nodeEnv
    });
    const requireTeacherCsrf = createTeacherCsrfMiddleware();
    const supabaseAuth = createSupabaseAuthClient({
        supabaseUrl: appConfig.supabaseUrl,
        supabaseAnonKey: appConfig.supabaseAnonKey
    });

    router.post("/login",
        validateRequest({ body: loginSchema }),
        async (request, response) => {
            let failureStage = "request processing";
            try {
                const now = new Date();
                let email;
                try {
                    email = normalizeEmail(request.validated.body.email);
                } catch {
                    return response.status(401).json({ error: "Invalid email or password." });
                }
                const bucket = bucketHash(email, request);
                failureStage = "database pool acquisition";
                const pool = poolProvider();
                failureStage = "login rate limiting";
                if (!await checkLoginRateLimit(pool, bucket, now)) {
                    return response.status(429).json({ error: "Too many login attempts." });
                }

                failureStage = "administrator lookup";
                const result = await pool.query(`
                    SELECT id, email, display_name, role, is_active, password_hash
                    FROM users
                    WHERE lower(email) = $1
                    LIMIT 1
                `, [email]);
                const user = result.rows[0];
                let valid = false;
                if (user?.role === "admin" &&
                    user.is_active === true &&
                    typeof user.password_hash === "string") {
                    try {
                        valid = await argon2.verify(user.password_hash, request.validated.body.password);
                    } catch {
                        valid = false;
                    }
                }
                if (!valid) {
                    return response.status(401).json({ error: "Invalid email or password." });
                }

                failureStage = "login rate-limit reset";
                await resetLoginRateLimit(pool, bucket);
                const rawSessionToken = createOpaqueToken();
                const rawCsrfToken = createOpaqueToken();
                const expiresAt = new Date(now.getTime() + ABSOLUTE_TIMEOUT_MS);
                failureStage = "session creation";
                const inserted = await pool.query(`
                    INSERT INTO auth_sessions
                        (user_id, token_hash, created_at, expires_at, last_used_at, csrf_token_hash)
                    VALUES ($1, $2, $3, $4, $3, $5)
                    RETURNING id
                `, [
                    user.id,
                    hashOpaqueToken(rawSessionToken),
                    now,
                    expiresAt,
                    hashOpaqueToken(rawCsrfToken)
                ]);

                failureStage = "authentication cookie setup";
                response.cookie(sessionCookieName(), rawSessionToken, getCookieOptions({
                    nodeEnv: appConfig.nodeEnv
                }));
                return response.status(200).json({
                    user: {
                        id: user.id,
                        email: user.email,
                        name: user.display_name,
                        role: user.role
                    },
                    csrfToken: rawCsrfToken
                });
            } catch (error) {
                logLoginFailure(failureStage, error);
                return response.status(500).json({ error: "Login could not be completed." });
            }
        }
    );

    router.post("/logout", authenticate, requireCsrf, async (request, response) => {
        response.clearCookie(sessionCookieName(), getCookieOptions({
            nodeEnv: appConfig.nodeEnv
        }));
        try {
            const cookies = request.cookies || {};
            const rawToken = cookies[sessionCookieName()];
            if (rawToken) {
                const revoked = await poolProvider().query(
                    `UPDATE auth_sessions
                    SET revoked_at = $2
                    WHERE token_hash = $1 AND revoked_at IS NULL
                    RETURNING id`,
                    [hashOpaqueToken(rawToken), new Date()]
                );
                if (revoked.rows.length !== 1) {
                    return response.status(500).json({ error: "Logout could not be completed." });
                }
            }
        } catch {
            return response.status(500).json({ error: "Logout could not be completed." });
        }

        return response.status(200).json({ success: true });
    });

    router.get("/me", authenticate, async (request, response) => {
        response.json({
            user: {
                id: request.auth.userId,
                email: request.auth.email,
                name: request.auth.displayName,
                role: request.auth.role
            },
            csrfToken: undefined
        });
    });

    router.post("/teacher/send-otp",
        validateRequest({ body: teacherOtpRequestSchema }),
        async (request, response) => {
            const email = request.validated.body.email.toLowerCase();
            const { rows } = await poolProvider().query(`
                SELECT id
                FROM teacher_profiles
                WHERE lower(btrim(email)) = $1 AND status = 'active'
                LIMIT 1
            `, [email]);
            if (rows.length === 0) return response.json({ message: teacherOtpMessage });
            try {
                await supabaseAuth.sendOtp(email, { shouldCreateUser: false });
            } catch (error) {
                const status = providerErrorStatus(error);
                return response.status(status).json({
                    error: status === 503
                        ? "Teacher OTP authentication is not configured."
                        : status === 429
                            ? "Too many OTP requests. Try again later."
                            : "The one-time password could not be sent."
                });
            }
            return response.json({ message: teacherOtpMessage });
        }
    );

    router.post("/teacher/verify-otp",
        validateRequest({ body: teacherOtpVerifySchema }),
        async (request, response) => {
            const email = request.validated.body.email.toLowerCase();
            const { rows } = await poolProvider().query(`
                SELECT id, first_name, last_name, email, staff_id
                FROM teacher_profiles
                WHERE lower(btrim(email)) = $1 AND status = 'active'
                LIMIT 1
            `, [email]);
            const teacher = rows[0];
            if (!teacher) return response.status(401).json({ error: "Invalid email or one-time password." });

            let identity;
            try {
                identity = await supabaseAuth.verifyOtp(email, request.validated.body.token);
            } catch (error) {
                const status = providerErrorStatus(error, true);
                return response.status(status).json({
                    error: status === 503
                        ? "Teacher OTP authentication is not configured."
                        : status === 429
                            ? "Too many verification attempts. Try again later."
                            : status === 401
                                ? "Invalid email or one-time password."
                                : "Teacher identity could not be verified."
                });
            }
            if (typeof identity?.user?.email !== "string" ||
                identity.user.email.toLowerCase() !== email) {
                return response.status(401).json({ error: "Invalid email or one-time password." });
            }

            const now = new Date();
            const rawToken = createOpaqueToken();
            const csrfToken = createOpaqueToken();
            const expiresAt = new Date(now.getTime() + ABSOLUTE_TIMEOUT_MS);
            await poolProvider().query(`
                INSERT INTO teacher_auth_sessions
                    (teacher_profile_id, token_hash, csrf_token_hash, created_at, last_used_at, expires_at)
                VALUES ($1, $2, $3, $4, $4, $5)
            `, [
                teacher.id,
                hashOpaqueToken(rawToken),
                hashOpaqueToken(csrfToken),
                now,
                expiresAt
            ]);
            response.cookie(TEACHER_SESSION_COOKIE, rawToken, getCookieOptions({
                nodeEnv: appConfig.nodeEnv
            }));
            return response.json({
                teacher: {
                    id: teacher.id,
                    firstName: teacher.first_name,
                    lastName: teacher.last_name,
                    name: [teacher.first_name, teacher.last_name].filter(Boolean).join(" "),
                    email: teacher.email,
                    staffId: teacher.staff_id
                },
                csrfToken
            });
        }
    );

    router.post("/teacher/logout", authenticateTeacher, requireTeacherCsrf, async (request, response) => {
        response.clearCookie(TEACHER_SESSION_COOKIE, getCookieOptions({ nodeEnv: appConfig.nodeEnv }));
        const { rows } = await poolProvider().query(`
            UPDATE teacher_auth_sessions
            SET revoked_at = $2
            WHERE id = $1 AND revoked_at IS NULL
            RETURNING id
        `, [request.teacherAuth.sessionId, new Date()]);
        if (rows.length !== 1) {
            return response.status(500).json({ error: "Teacher logout could not be completed." });
        }
        return response.json({ success: true });
    });

    return router;
}
