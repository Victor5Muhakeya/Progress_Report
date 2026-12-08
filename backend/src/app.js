import express from "express";
import cors from "cors";
import helmet from "helmet";
import { config } from "./config/env.js";
import { getPool } from "./config/database.js";
import { errorHandler, notFoundHandler } from "./middleware/error-handler.js";
import { createHealthRouter } from "./routes/health.js";
import { createAuthRouter } from "./routes/auth.js";
import { createAdminRouter } from "./routes/admin.js";
import { createTeacherRouter } from "./routes/teacher.js";

export function createApp({
    appConfig = config,
    poolProvider = getPool
} = {}) {
    const application = express();

    application.disable("x-powered-by");
    application.use(helmet());
    application.use((request, response, next) => {
        const origin = request.get("Origin");
        if (origin && !appConfig.frontendOrigins.includes(origin)) {
            return response.status(403).json({ error: "Origin not allowed" });
        }
        if (["POST", "PUT", "PATCH", "DELETE"].includes(request.method) &&
            request.path !== "/api/health" &&
            !origin) {
            return response.status(403).json({ error: "Origin header required." });
        }
        return next();
    });
    application.use(cors({
        origin(origin, callback) {
            if (!origin) return callback(null, true);
            callback(null, appConfig.frontendOrigins.includes(origin));
        },
        methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        allowedHeaders: ["Authorization", "Cache-Control", "Content-Type", "X-CSRF-Token"],
        credentials: true
    }));
    application.use("/api", (request, response, next) => {
        response.set("Cache-Control", "no-store");
        next();
    });
    application.use("/api/teacher/results", express.json({ limit: "2mb" }));
    application.use("/api/admin/reports/download", express.json({ limit: "128kb" }));
    application.use(express.json({ limit: "16kb" }));
    application.use("/api/health", createHealthRouter(poolProvider));
    application.use("/api/auth", createAuthRouter({ poolProvider, appConfig }));
    application.use("/api/admin", createAdminRouter({ poolProvider, appConfig }));
    application.use("/api/teacher", createTeacherRouter({ poolProvider, appConfig }));
    application.use(notFoundHandler);
    application.use(errorHandler);

    return application;
}

const app = createApp();
export default app;