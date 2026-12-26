const { before, describe } = require("node:test");
const path = require("node:path");

const serverDirectory = process.env.JDTLS_HOME;
const javaPath =
  process.env.JAVA_LSP_PATH ||
  (process.env.JAVA_HOME &&
    path.join(process.env.JAVA_HOME, "bin", process.platform === "win32" ? "java.exe" : "java"));

function liveSuite(name, define) {
  if (!serverDirectory || !javaPath) {
    if (process.env.REQUIRE_JDTLS)
      throw new Error("JDT LS tests require a distribution and a Java runtime.");
    return describe.skip(name, define);
  }
  return describe(name, () => {
    // Surface configuration errors before waiting for a session that cannot start.
    before(async () => {
      const server = require("../../lib/server");
      await server.validateJava(javaPath);
      await server.distribution(serverDirectory);
    });
    define();
  });
}

module.exports = { serverDirectory, javaPath, liveSuite };
