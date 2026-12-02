export async function withRequestContext(pool, context, operation) {
    const client = await pool.connect();
    let active = false;
    let releaseError;
    try {
        await client.query("BEGIN");
        active = true;
        await client.query(`
            SELECT set_config('app.user_role', $1, true),
                   set_config('app.teacher_profile_id', $2, true)
        `, [context.role, context.teacherProfileId || ""]);
        const result = await operation(client);
        await client.query("COMMIT");
        active = false;
        return result;
    } catch (error) {
        if (active) {
            try {
                await client.query("ROLLBACK");
            } catch (rollbackError) {
                releaseError = rollbackError;
                throw new AggregateError(
                    [error, rollbackError],
                    "Database request failed and could not be rolled back."
                );
            }
        }
        throw error;
    } finally {
        client.release(releaseError);
    }
}
