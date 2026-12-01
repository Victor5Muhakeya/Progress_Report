import {
    buildProvisioningFunctionPrivilegeSql,
    buildProvisioningFunctionSql
} from "../../src/db/provisioning-function.js";

const administratorFunctionSql =
    buildProvisioningFunctionSql("eagles_provisioning") +
    buildProvisioningFunctionPrivilegeSql(
        "eagles_provisioning",
        "eagles_migration_test",
        "eagles_provisioning_test"
    );

export async function installProvisioningFunction(client) {
    await client.query(administratorFunctionSql);
}

export { administratorFunctionSql };
