import {
    IDLE_TIMEOUT_MS,
    constantTimeHexEqual,
    getCookieOptions,
    hashOpaqueToken,
    parseCookies
} from "../auth/session.js";

export const TEACHER_SESSION_COOKIE = "eagles_teacher_session";

export function createTeacherAuthenticationMiddleware({ poolProvider, nodeEnv = "development" }) {
    return async function authenticateTeacher(request, response, next) {
        try {
            const cookies = parseCookies(request.headers.cookie);
            const rawToken = cookies[TEACHER_SESSION_COOKIE];
            if (!rawToken) return response.status(401).json({ error: "Teacher authentication required." });

            const pool = poolProvider();
            const { rows } = await pool.query(`
                SELECT sessions.id, sessions.teacher_profile_id,
                       sessions.expires_at, sessions.last_used_at,
                       sessions.revoked_at, sessions.csrf_token_hash,
                       profiles.email, profiles.first_name, profiles.last_name,
                       profiles.phone, profiles.staff_id, profiles.status
                FROM teacher_auth_sessions AS sessions
                JOIN teacher_profiles AS profiles
                    ON profiles.id = sessions.teacher_profile_id
                WHERE sessions.token_hash = $1
                LIMIT 1
            `, [hashOpaqueToken(rawToken)]);
            const session = rows[0];
            const now = new Date();
            if (!session ||
                session.revoked_at ||
                session.status !== "active" ||
                new Date(session.expires_at).getTime() <= now.getTime()) {
                if (session?.id) {
                    await pool.query(
                        "UPDATE teacher_auth_sessions SET revoked_at = $2 WHERE id = $1 AND revoked_at IS NULL",
                        [session.id, now]
                    );
                }
                return response.status(401).json({ error: "Teacher session is unavailable or expired." });
            }

            const activity = await pool.query(`
                UPDATE teacher_auth_sessions
                SET last_used_at = GREATEST(last_used_at, $2)
                WHERE id = $1
                  AND revoked_at IS NULL
                  AND expires_at > $2
                  AND last_used_at > $2 - ($3 * INTERVAL '1 millisecond')
                RETURNING id
            `, [session.id, now, IDLE_TIMEOUT_MS]);
            if (activity.rows.length !== 1) {
                return response.status(401).json({ error: "Teacher session is unavailable or expired." });
            }

            request.teacherAuth = {
                sessionId: session.id,
                teacherProfileId: session.teacher_profile_id,
                email: session.email,
                firstName: session.first_name,
                lastName: session.last_name,
                phone: session.phone,
                staffId: session.staff_id,
                csrfTokenHash: session.csrf_token_hash
            };
            return next();
        } catch {
            if (request.method === "POST" && request.path === "/teacher/logout") {
                response.clearCookie(TEACHER_SESSION_COOKIE, getCookieOptions({ nodeEnv }));
            }
            return response.status(500).json({ error: "Teacher authentication could not be verified." });
        }
    };
}

export function createTeacherCsrfMiddleware() {
    return function requireTeacherCsrf(request, response, next) {
        if (!["POST", "PUT", "PATCH", "DELETE"].includes(request.method)) return next();
        const supplied = request.get("X-CSRF-Token");
        if (!supplied || !request.teacherAuth?.csrfTokenHash ||
            !constantTimeHexEqual(hashOpaqueToken(supplied), request.teacherAuth.csrfTokenHash)) {
            return response.status(403).json({ error: "CSRF validation failed." });
        }
        return next();
    };
}
