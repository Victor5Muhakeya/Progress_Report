export class SupabaseAuthError extends Error {
    constructor(status, { code, message } = {}) {
        super(message || "Supabase Auth request failed.");
        this.name = "SupabaseAuthError";
        this.status = status;
        this.providerCode = code;
        this.providerMessage = message;
    }
}

export function createSupabaseAuthClient({
    supabaseUrl,
    supabaseAnonKey,
    supabaseServiceRoleKey,
    supabaseAuthRedirectUrl,
    fetchImpl = globalThis.fetch
}) {
    async function request(path, payload, { admin = false, redirectTo } = {}) {
        const apiKey = admin ? supabaseServiceRoleKey : supabaseAnonKey;
        if (!supabaseUrl || !apiKey) {
            const error = new Error("Supabase Auth is not configured.");
            error.status = 503;
            throw error;
        }

        const url = new URL(`/auth/v1/${path}`, supabaseUrl);
        if (redirectTo) url.searchParams.set("redirect_to", redirectTo);
        const headers = {
            apikey: apiKey,
            "Content-Type": "application/json"
        };
        if (admin) headers.Authorization = `Bearer ${apiKey}`;

        const response = await fetchImpl(url, {
            method: "POST",
            headers,
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(10000)
        });
        if (!response.ok) {
            let providerError;
            try {
                providerError = await response.json();
            } catch {
                providerError = null;
            }
            const message = [providerError?.message, providerError?.msg, providerError?.error_description]
                .find(value => typeof value === "string" && value.trim());
            const code = providerError?.code || providerError?.error_code;
            throw new SupabaseAuthError(response.status, {
                code: typeof code === "string" ? code.slice(0, 100) : undefined,
                message: typeof message === "string"
                    ? message.replace(/[\r\n\t]+/g, " ").trim().slice(0, 400)
                    : undefined
            });
        }
        if (response.status === 204) return null;
        return response.json();
    }

    async function getUser(accessToken) {
        if (!supabaseUrl || !supabaseAnonKey) {
            const error = new Error("Supabase Auth is not configured.");
            error.status = 503;
            throw error;
        }

        const response = await fetchImpl(new URL("/auth/v1/user", supabaseUrl), {
            method: "GET",
            headers: {
                apikey: supabaseAnonKey,
                Authorization: `Bearer ${accessToken}`
            },
            signal: AbortSignal.timeout(10000)
        });
        if (!response.ok) {
            let providerError;
            try {
                providerError = await response.json();
            } catch {
                providerError = null;
            }
            const message = [providerError?.message, providerError?.msg, providerError?.error_description]
                .find(value => typeof value === "string" && value.trim());
            const code = providerError?.code || providerError?.error_code;
            throw new SupabaseAuthError(response.status, {
                code: typeof code === "string" ? code.slice(0, 100) : undefined,
                message: typeof message === "string"
                    ? message.replace(/[\r\n\t]+/g, " ").trim().slice(0, 400)
                    : undefined
            });
        }
        return response.json();
    }

    return Object.freeze({
        sendOtp(email, { shouldCreateUser }) {
            return request("otp", { email, create_user: shouldCreateUser });
        },
        inviteUserByEmail(email) {
            if (!supabaseServiceRoleKey) {
                const error = new Error("Supabase Admin invitation is not configured.");
                error.status = 503;
                return Promise.reject(error);
            }
            return request("invite", { email }, {
                admin: true,
                redirectTo: supabaseAuthRedirectUrl
            });
        },
        verifyOtp(email, token) {
            return request("verify", { email, token, type: "email" });
        },
        verifyInviteToken(tokenHash) {
            return request("verify", { token_hash: tokenHash, type: "invite" });
        },
        getUser(accessToken) {
            return getUser(accessToken);
        }
    });
}
