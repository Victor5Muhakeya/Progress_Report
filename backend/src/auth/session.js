import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const IDLE_TIMEOUT_MS = 30 * 60 * 1000;
export const ABSOLUTE_TIMEOUT_MS = 8 * 60 * 60 * 1000;
export const LOGIN_RATE_LIMIT_ATTEMPTS = 5;
export const LOGIN_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;

export function hashOpaqueToken(token) {
    return createHash("sha256").update(token, "utf8").digest("hex");
}

export function createOpaqueToken(bytes = 32) {
    return randomBytes(bytes).toString("base64url");
}

export function constantTimeHexEqual(left, right) {
    if (typeof left !== "string" || typeof right !== "string") return false;
    const leftBuffer = Buffer.from(left, "utf8");
    const rightBuffer = Buffer.from(right, "utf8");
    return leftBuffer.length === rightBuffer.length &&
        timingSafeEqual(leftBuffer, rightBuffer);
}

export function parseCookies(cookieHeader) {
    if (typeof cookieHeader !== "string" || cookieHeader.length === 0) return {};
    return Object.fromEntries(cookieHeader.split(";").map(part => {
        const separator = part.indexOf("=");
        if (separator < 0) return [part.trim(), ""];
        return [
            part.slice(0, separator).trim(),
            decodeURIComponent(part.slice(separator + 1).trim())
        ];
    }).filter(([name]) => name));
}

export function normalizeEmail(email) {
    if (typeof email !== "string") throw new Error("Invalid email.");
    const normalized = email.trim().toLowerCase();
    if (normalized.length > 320 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(normalized)) {
        throw new Error("Invalid email.");
    }
    return normalized;
}

export function sessionCookieName() {
    return "eagles_session";
}

export function getCookieOptions({ nodeEnv }) {
    const production = nodeEnv === "production";
    return {
        httpOnly: true,
        secure: production,
        sameSite: production ? "none" : "lax",
        path: "/",
        maxAge: ABSOLUTE_TIMEOUT_MS
    };
}
