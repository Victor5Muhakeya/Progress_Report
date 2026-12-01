import {
    getCookieOptions,
    hashOpaqueToken,
    parseCookies,
    sessionCookieName,
    constantTimeHexEqual,
    IDLE_TIMEOUT_MS
} from "../auth/session.js";

export function createAuthenticationMiddleware({ poolProvider, nodeEnv = "development" }) {
    return async function authenticate(request, response, next) {
        try {
            const cookies = parseCookies(request.headers.cookie);
            request.cookies = cookies;
            const rawToken = cookies[sessionCookieName()];
            if (!rawToken) {
                return response.status(401).json({ error: "Authentication required." });
            }

            const tokenHash = hashOpaqueToken(rawToken);
            const pool = poolProvider();
            const result = await pool.query(`
                SELECT s.id, s.created_at, s.expires_at, s.last_used_at,
                       s.revoked_at, s.csrf_token_hash,
                       u.id AS user_id, u.email, u.display_name, u.role, u.is_active
                FROM auth_sessions AS s
                JOIN users AS u ON u.id = s.user_id
                WHERE s.token_hash = $1
                LIMIT 1
            `, [tokenHash]);

            const session = result.rows[0];
            const now = new Date();
            if (!session ||
                session.revoked_at ||
                !session.is_active ||
                session.role !== "admin" ||
                new Date(session.expires_at).getTime() <= now.getTime()) {
                if (session?.id) {
                    await pool.query(
                        "UPDATE auth_sessions SET revoked_at = $2 WHERE id = $1 AND revoked_at IS NULL",
                        [session.id, now]
                    );
                }
                return response.status(401).json({ error: "Session is unavailable or expired." });
            }

            const activity = await pool.query(
                `UPDATE auth_sessions
                SET last_used_at = GREATEST(last_used_at, $2)
                WHERE id = $1
                  AND revoked_at IS NULL
                  AND expires_at > $2
                  AND last_used_at > $2 - ($3 * INTERVAL '1 millisecond')
                RETURNING id`,
                [session.id, now, IDLE_TIMEOUT_MS]
            );
            if (activity.rows.length === 0) {
                return response.status(401).json({ error: "Session is unavailable or expired." });
            }

            request.auth = {
                userId: session.user_id,
                email: session.email,
                displayName: session.display_name,
                role: session.role,
                sessionId: session.id,
                csrfTokenHash: session.csrf_token_hash
            };
            return next();
        } catch {
            if (request.method === "POST" && request.path === "/logout") {
                response.clearCookie(sessionCookieName(), getCookieOptions({ nodeEnv }));
            }
            return response.status(500).json({ error: "Authentication could not be verified." });
        }
    };
}

export function createCsrfMiddleware() {
    return function requireCsrf(request, response, next) {
        if (!["POST", "PUT", "PATCH", "DELETE"].includes(request.method)) return next();
        if (request.path === "/login") return next();

        const supplied = request.get("X-CSRF-Token");
        if (!supplied || !request.auth?.csrfTokenHash) {
            return response.status(403).json({ error: "CSRF validation failed." });
        }
        if (!constantTimeHexEqual(hashOpaqueToken(supplied), request.auth.csrfTokenHash)) {
            return response.status(403).json({ error: "CSRF validation failed." });
        }
        return next();
    };
}
