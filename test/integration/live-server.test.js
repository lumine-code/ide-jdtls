const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const { LiveLspClient } = require("../../spec/helpers/live-lsp-client");
const { createProject, removeProject } = require("../../spec/helpers/project");
const { exerciseServer } = require("../../spec/helpers/exercise-server");

const serverDirectory = process.env.JDTLS_HOME;
const javaPath =
  process.env.JAVA_LSP_PATH ||
  (process.env.JAVA_HOME &&
    path.join(process.env.JAVA_HOME, "bin", process.platform === "win32" ? "java.exe" : "java"));
if (process.env.REQUIRE_JDTLS && (!serverDirectory || !javaPath))
  throw new Error("CI requires a real JDT LS distribution and Java runtime.");
const liveSuite = serverDirectory && javaPath ? describe : describe.skip;
liveSuite("ide-jdtls real JDT LS protocol", () => {
  let fixture, client, adapter, edge;

  beforeEach(
    async () => {
      fixture = createProject();
      const main = (await lumine.packages.activatePackage("ide-jdtls")).mainModule;
      lumine.config.set("ide-jdtls.serverDirectory", serverDirectory);
      lumine.config.set("ide-jdtls.javaPath", javaPath);
      lumine.config.set("ide-jdtls.parameterHints", "all");
      edge = main.consumeIde({
        registerAdapter(value) {
          adapter = value;
          client = new LiveLspClient(value, fixture.rootPath);
          return { dispose() {} };
        },
      });
    },
    { timeout: 180000 },
  );
  afterEach(
    async () => {
      await client.stop();
      edge.dispose();
      for (const key of ["serverDirectory", "javaPath", "parameterHints"])
        lumine.config.unset(`ide-jdtls.${key}`);
      await lumine.packages.deactivatePackage("ide-jdtls");
      removeProject(fixture.rootPath);
    },
    { timeout: 180000 },
  );
  it(
    "returns usable intelligence, edits, hints, tokens and dynamic hierarchies",
    { timeout: 180000 },
    async () => {
      const { serverInfo } = await client.start();
      assert.ok(serverInfo.name.includes("JDT Language Server"));
      if (process.env.JDTLS_VERSION)
        assert.ok(serverInfo.version.includes(process.env.JDTLS_VERSION));
      const covered = await exerciseServer(client, fixture);
      assert.ok(covered.includes("Unicode completion positions"));
      assert.ok(covered.includes("inlay hints"));
      assert.ok(covered.includes("incoming calls"));
      assert.ok(covered.includes("type subtypes"));
      assert.equal(
        client.registrations.some(({ method }) => method === "textDocument/prepareTypeHierarchy"),
        true,
      );
    },
  );
  it(
    "installs the checksum-verified milestone through the real managed pipeline and launches its complete tree",
    {
      timeout: 180000,
      skip:
        !process.env.CI &&
        !process.env.REQUIRE_JDTLS &&
        process.env.LUMINE_TEST_MANAGED_INSTALL !== "1" &&
        "Set LUMINE_TEST_MANAGED_INSTALL=1 to download and install the JDT LS distribution.",
    },
    async () => {
      const packagePath = (await lumine.packages.loadPackage("ide")).path;
      const ManagedServers = require(path.join(packagePath, "lib", "managed-servers"));
      const LanguageServerManager = require(
        path.join(packagePath, "lib", "language-server-manager"),
      );
      const manager = new LanguageServerManager();
      manager.registerAdapter(adapter);
      const managed = new ManagedServers(manager, {
        storageRoot: path.join(fixture.configDirPath, "managed"),
      });
      try {
        const record = await managed.install("ide-jdtls", {
          version: process.env.JDTLS_VERSION || "1.63.0",
        });
        assert.match(record.checksum, /^sha256:[0-9a-f]{64}$/);
        const installed = managed.installFor(adapter);
        assert.equal(
          fs.existsSync(path.join(installed.directory, "config_linux_arm", "config.ini")),
          true,
        );
        assert.equal(
          fs
            .readdirSync(path.join(installed.directory, "plugins"))
            .some((name) => /^org\.eclipse\.osgi_.*\.jar$/.test(name)),
          true,
        );
        lumine.config.set("ide-jdtls.serverDirectory", "");
        const { serverInfo } = await client.start(installed);
        assert.ok(serverInfo.version.includes(record.version));
        const covered = await exerciseServer(client, fixture);
        assert.ok(covered.includes("code actions"));
      } finally {
        managed.dispose();
        await manager.deactivate();
      }
    },
  );
});
