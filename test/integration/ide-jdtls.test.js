const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { resolutionContext, findOnPath } = require("../../spec/helpers/server-resolution");
const fs = require("node:fs");
const path = require("node:path");
const { createProject, removeProject } = require("../../spec/helpers/project");

const fakeDistribution = (directory) => {
  fs.mkdirSync(path.join(directory, "plugins"), { recursive: true });
  fs.writeFileSync(
    path.join(directory, "plugins", "org.eclipse.equinox.launcher_1.jar"),
    "launcher",
  );
  for (const config of [
    "config_win",
    "config_linux",
    "config_linux_arm",
    "config_mac",
    "config_mac_arm",
  ]) {
    fs.mkdirSync(path.join(directory, config));
    fs.writeFileSync(path.join(directory, config, "config.ini"), "config");
  }
};

describe("ide-jdtls server discovery and installation", () => {
  let fixture, server;
  beforeEach(async () => {
    fixture = createProject();
    await lumine.packages.activatePackage("ide-jdtls");
    server = require("../../lib/server");
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("ide-jdtls");
    removeProject(fixture.rootPath);
  });
  it("requires a supported runtime and validates explicit selections before switching", async (t) => {
    t.mock.method(server, "javaMajorVersion", async () => 25);
    assert.equal(
      (await server.resolveJava(resolutionContext(), process.execPath, { PATH: "" }))?.path ?? null,
      process.execPath,
    );
    await assert.rejects(server.resolveJava(resolutionContext(), fixture.rootPath));
    await assert.rejects(server.resolveJava(resolutionContext(), "relative/java"), {
      message: /absolute/,
    });
    server.javaMajorVersion.mock.mockImplementation(async () => 17);
    await assert.rejects(server.resolveJava(resolutionContext(), process.execPath), {
      message: /Java 25/,
    });
    assert.equal(
      (await server.resolveJava(resolutionContext(), "", { PATH: "" }))?.path ?? null,
      null,
    );
  });
  for (const major of [21, 24])
    it(`rejects Java ${major} before starting JDT LS`, async (t) => {
      t.mock.method(server, "javaMajorVersion", async () => major);
      await assert.rejects(server.validateJava(process.execPath), {
        message: `Eclipse JDT LS requires Java 25 or newer; found Java ${major}.`,
      });
    });
  for (const major of [25, 27])
    it(`accepts Java ${major} for JDT LS`, async (t) => {
      t.mock.method(server, "javaMajorVersion", async () => major);
      assert.deepEqual(await server.validateJava(process.execPath), { major });
    });
  it("finds native PATH files and skips directories", async () => {
    assert.equal(
      await findOnPath(path.basename(process.execPath, path.extname(process.execPath)), {
        PATH: path.dirname(process.execPath),
      }),
      process.execPath,
    );
    fs.mkdirSync(path.join(fixture.rootPath, "java"));
    assert.equal(await findOnPath("java", { PATH: fixture.rootPath }), null);
  });
  it("continues past an older Java on PATH to a supported runtime", async (t) => {
    const oldDirectory = path.join(fixture.rootPath, "old"),
      newDirectory = path.join(fixture.rootPath, "new");
    const name = process.platform === "win32" ? "java.exe" : "java";
    for (const directory of [oldDirectory, newDirectory]) {
      fs.mkdirSync(directory);
      fs.copyFileSync(process.execPath, path.join(directory, name));
    }
    t.mock.method(server, "javaMajorVersion", async (command) =>
      command.startsWith(oldDirectory) ? 24 : 25,
    );
    assert.equal(
      (
        await server.resolveJava(resolutionContext(), "", {
          PATH: `${oldDirectory}${path.delimiter}${newDirectory}`,
        })
      )?.path ?? null,
      path.join(newDirectory, name),
    );
  });
  it("prefers an explicit distribution, then managed, then JDTLS_HOME", async () => {
    const explicit = path.join(fixture.rootPath, "explicit"),
      managed = path.join(fixture.rootPath, "managed"),
      system = path.join(fixture.rootPath, "system");
    for (const directory of [explicit, managed, system]) fakeDistribution(directory);
    const installed = {
      modulePath: path.join(managed, "plugins", "org.eclipse.equinox.launcher_1.jar"),
    };
    assert.equal(
      (
        await server.resolveDirectory(resolutionContext({ managedServer: installed }), explicit, {
          JDTLS_HOME: system,
        })
      )?.path ?? null,
      explicit,
    );
    assert.equal(
      (
        await server.resolveDirectory(resolutionContext({ managedServer: installed }), "", {
          JDTLS_HOME: system,
        })
      )?.path ?? null,
      managed,
    );
    assert.equal(
      (
        await server.resolveDirectory(resolutionContext({ managedServer: null }), "", {
          JDTLS_HOME: system,
          PATH: "",
        })
      )?.path ?? null,
      system,
    );
    await assert.rejects(
      server.resolveDirectory(
        resolutionContext({ managedServer: installed }),
        path.join(fixture.rootPath, "missing"),
      ),
    );
  });
  it("resolves a PATH wrapper to its distribution after JDTLS_HOME", async () => {
    const home = path.join(fixture.rootPath, "home");
    const distribution = path.join(fixture.rootPath, "distribution");
    for (const directory of [home, distribution]) fakeDistribution(directory);
    const bin = path.join(distribution, "bin");
    fs.mkdirSync(bin);
    const name = process.platform === "win32" ? "jdtls.exe" : "jdtls";
    fs.writeFileSync(path.join(bin, name), "PATH wrapper", { mode: 0o755 });
    const linkedBin = path.join(fixture.rootPath, "path-entry");
    fs.symlinkSync(bin, linkedBin, "junction");

    const context = resolutionContext();
    assert.equal(
      (await server.resolveDirectory(context, "", { JDTLS_HOME: home, PATH: linkedBin }))?.path,
      home,
    );
    assert.equal(
      (await server.resolveDirectory(context, "", { PATH: linkedBin }))?.path,
      distribution,
    );
  });
  it("does not resolve a late PATH wrapper after discovery is canceled", async (t) => {
    const controller = new AbortController();
    const reason = new DOMException("Startup canceled", "AbortError");
    const wrapper = path.join(fixture.rootPath, "retired-wrapper");
    const directory = Promise.withResolvers();
    const findExecutables = mock.fn(() => directory.promise);
    const realpath = t.mock.method(fs.promises, "realpath");
    const env = { PATH: fixture.rootPath };
    const pending = server.systemDirectories(
      {
        resolver: { findExecutables },
        signal: controller.signal,
      },
      env,
    );

    controller.abort(reason);
    directory.resolve([wrapper]);
    await assert.rejects(pending, (error) => isDeepStrictEqual(error, reason));
    assert.deepEqual(
      findExecutables.mock.calls.map((call) => call.arguments),
      [
        [
          "jdtls",
          {
            env,
            platform: process.platform,
            signal: controller.signal,
          },
        ],
      ],
    );
    assert.ok(!realpath.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [wrapper])));
  });
  it("selects the published configuration for every supported architecture", async () => {
    fakeDistribution(fixture.configDirPath);
    for (const [platform, arch, expected] of [
      ["win32", "x64", "config_win"],
      ["linux", "x64", "config_linux"],
      ["linux", "arm64", "config_linux_arm"],
      ["darwin", "x64", "config_mac"],
      ["darwin", "arm64", "config_mac_arm"],
    ])
      assert.equal(
        (await server.distribution(fixture.configDirPath, platform, arch)).sharedConfiguration,
        path.join(fixture.configDirPath, expected),
      );
    await assert.rejects(server.distribution(fixture.configDirPath, "win32", "arm64"), {
      message: /no supported configuration/,
    });
  });
  it("uses an explicit distribution without reading a corrupt managed installation", async () => {
    fakeDistribution(fixture.configDirPath);
    const getManagedServer = mock.fn(() => {
      throw new Error("Corrupt managed record");
    });
    const context = resolutionContext({ ...fixture, getManagedServer });
    assert.equal(
      (await server.resolveDirectory(context, fixture.configDirPath)).path,
      fixture.configDirPath,
    );
    assert.equal(getManagedServer.mock.callCount(), 0);
    await assert.rejects(server.resolveDirectory(context), { message: "Corrupt managed record" });
  });
  it("isolates project and window locks while keeping restarts on the same caches", () => {
    const first = server.cachePaths(fixture.configDirPath, fixture.rootPath, "window-a");
    assert.deepEqual(server.cachePaths(fixture.configDirPath, fixture.rootPath, "window-a"), first);
    assert.notEqual(
      server.cachePaths(fixture.configDirPath, fixture.rootPath, "window-b").data,
      first.data,
    );
    assert.notEqual(
      server.cachePaths(fixture.configDirPath, path.join(fixture.rootPath, "other"), "window-a")
        .data,
      first.data,
    );
    assert.equal(first.data.startsWith(fixture.rootPath), false);
  });
  it("launches the JAR with read-only shared configuration and removes inherited socket variables", async (t) => {
    fakeDistribution(fixture.configDirPath);
    t.mock.method(server, "javaMajorVersion", async () => 25);
    const launch = await server.resolveServer(resolutionContext(fixture), {
      serverDirectory: fixture.configDirPath,
      javaPath: process.execPath,
      maxHeap: 512,
    });
    assert.equal(launch.command, process.execPath);
    assert.equal(launch.transport, "stdio");
    assert.ok(launch.args.includes("-Xmx512m"));
    assert.ok(launch.args.includes("-Dosgi.sharedConfiguration.area.readOnly=true"));
    assert.ok(launch.args.includes("-Djdk.xml.totalEntitySizeLimit=0"));
    assert.equal(Object.hasOwn(launch.env, "CLIENT_PORT"), true);
    assert.equal(launch.env.CLIENT_PORT, undefined);
    assert.equal(server.javaMajorVersion.mock.callCount(), 1);
  });
  it("selects the latest stable milestone numerically", async (t) => {
    const fetchTextResult =
      '<a href="/jdtls/milestones/1.9.0">old</a><a href="/jdtls/milestones/1.61.0">new</a><a href="snapshots">preview</a>';
    t.mock.method(server, "fetchText", async () => fetchTextResult);
    assert.equal(await server.latestServerVersion(), "1.61.0");
    assert.throws(() => server.stableVersion("1.62.0-SNAPSHOT"), { message: /stable/ });
  });

  it("does not send an already canceled metadata request", async (t) => {
    const controller = new AbortController();
    const reason = new DOMException("Installation canceled", "AbortError");
    controller.abort(reason);
    const fetchResult = { ok: true, text: async () => "stale" };
    const request = t.mock.method(global, "fetch", async () => fetchResult);
    await assert.rejects(
      server.fetchText("https://fixture/eclipse", { signal: controller.signal }),
      (error) => isDeepStrictEqual(error, reason),
    );
    assert.equal(request.mock.callCount(), 0);
  });

  it("cancels a pending metadata request with the installation signal", async (t) => {
    const controller = new AbortController();
    let received;
    t.mock.method(global, "fetch", (_url, options) => {
      received = options?.signal;
      if (!received) return Promise.resolve({ ok: true, text: async () => "stale" });
      return new Promise((_resolve, reject) => {
        received.addEventListener("abort", () => reject(received.reason), { once: true });
      });
    });
    const pending = server.fetchText("https://fixture/eclipse", { signal: controller.signal });
    const reason = new DOMException("Installation canceled", "AbortError");
    controller.abort(reason);
    await assert.rejects(pending, (error) => isDeepStrictEqual(error, reason));
    assert.equal(received?.aborted, true);
  });

  it("rejects a canceled response body even if the mocked transport ignores cancellation", async (t) => {
    const controller = new AbortController();
    let finishBody, startedBody;
    const reading = new Promise((resolve) => (startedBody = resolve));
    const fetchResult = {
      ok: true,
      text: () => {
        startedBody();
        return new Promise((resolve) => (finishBody = resolve));
      },
    };
    t.mock.method(global, "fetch", async () => fetchResult);
    const pending = server.fetchText("https://fixture/eclipse", { signal: controller.signal });
    await reading;
    const reason = new DOMException("Installation canceled", "AbortError");
    controller.abort(reason);
    finishBody("obsolete body");
    await assert.rejects(pending, (error) => isDeepStrictEqual(error, reason));
  });

  it("bounds pending metadata transfers with a thirty-second timeout", async (t) => {
    const timeout = new AbortController();
    const timer = t.mock.method(AbortSignal, "timeout", () => timeout.signal);
    t.mock.method(global, "fetch", (_url, options) => {
      const signal = options?.signal;
      if (!signal) return Promise.resolve({ ok: true, text: async () => "stale" });
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });
    const pending = server.fetchText("https://fixture/eclipse");
    const reason = new DOMException("Metadata timed out", "TimeoutError");
    timeout.abort(reason);
    await assert.rejects(pending, (error) => isDeepStrictEqual(error, reason));
    assert.ok(timer.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [30000])));
  });

  it("passes the API signal through milestone and archive metadata lookups", async (t) => {
    const controller = new AbortController();
    const fetchTextResult = '<a href="1.61.0/">stable</a>';
    const fetchText = t.mock.method(server, "fetchText", async () => fetchTextResult);
    const api = { signal: controller.signal };
    assert.equal(await server.latestServerVersion(api), "1.61.0");
    assert.equal(fetchText.mock.calls.at(-1).arguments[1]?.signal, controller.signal);
    fetchText.mock.mockImplementation(async (_url, options) => {
      assert.equal(options?.signal?.aborted, false);
      controller.abort(new DOMException("Installation canceled", "AbortError"));
      return "jdt-language-server-1.61.0-202609031315.tar.gz";
    });
    api.downloadFile = mock.fn();
    api.setServerInstallationStatus = mock.fn();
    await assert.rejects(
      server.installServer({ storagePath: fixture.configDirPath, version: "1.61.0", api }),
      (error) => isDeepStrictEqual(error, controller.signal.reason),
    );
    assert.equal(api.downloadFile.mock.callCount(), 0);
    assert.equal(api.setServerInstallationStatus.mock.callCount(), 0);
  });

  it("does not resume an installation from a canceled checksum lookup", async (t) => {
    const controller = new AbortController();
    const reason = new DOMException("Checksum read canceled", "AbortError");
    t.mock.method(server, "fetchText", async (url) => {
      if (url.endsWith("latest.txt")) return "jdt-language-server-1.61.0-202609031315.tar.gz";
      controller.abort(reason);
      return "a".repeat(64);
    });
    const api = {
      signal: controller.signal,
      downloadFile: mock.fn(),
      setServerInstallationStatus: mock.fn(),
    };
    await assert.rejects(
      server.installServer({ storagePath: fixture.configDirPath, version: "1.61.0", api }),
      (error) => isDeepStrictEqual(error, reason),
    );
    assert.equal(api.downloadFile.mock.callCount(), 0);
    assert.equal(api.setServerInstallationStatus.mock.callCount(), 0);
  });
  it("requires the official digest and preserves the complete distribution tree", async (t) => {
    const archive = "jdt-language-server-1.61.0-202609031315.tar.gz",
      checksum = "a".repeat(64);
    t.mock.method(server, "fetchText", async (url) =>
      url.endsWith("latest.txt") ? archive : checksum,
    );
    const downloadFile = mock.fn(async (_url, directory) => fakeDistribution(directory));
    const installed = await server.installServer({
      storagePath: fixture.configDirPath,
      version: "1.61.0",
      api: { downloadFile, setServerInstallationStatus() {} },
    });
    assert.deepEqual(downloadFile.mock.calls.at(-1).arguments[2], {
      type: "gzip-tar",
      digest: `sha256:${checksum}`,
    });
    assert.equal(installed.module, path.join("plugins", "org.eclipse.equinox.launcher_1.jar"));
    assert.equal(
      fs.existsSync(path.join(fixture.configDirPath, "config_linux_arm", "config.ini")),
      true,
    );
  });
  it("refuses unexpected archive names and absent checksums before downloading", async (t) => {
    t.mock.method(server, "fetchText", async () => "../malicious.tar.gz");
    const api = {
      downloadFile: mock.fn(),
      setServerInstallationStatus() {},
    };
    await assert.rejects(
      server.installServer({ storagePath: fixture.configDirPath, version: "1.61.0", api }),
      { message: /archive name/ },
    );
    server.fetchText.mock.mockImplementation(async (url) =>
      url.endsWith("latest.txt") ? "jdt-language-server-1.61.0-202609031315.tar.gz" : "missing",
    );
    await assert.rejects(
      server.installServer({ storagePath: fixture.configDirPath, version: "1.61.0", api }),
      { message: /SHA256/ },
    );
    assert.equal(api.downloadFile.mock.callCount(), 0);
  });
});

describe("ide-jdtls service edges and settings", () => {
  let main, adapter, edge, cleanup;
  beforeEach(async () => {
    main = (await lumine.packages.activatePackage("ide-jdtls")).mainModule;
    cleanup = mock.fn();
    edge = main.consumeIde({
      registerAdapter(value) {
        adapter = value;
        return { dispose: cleanup };
      },
    });
  });
  afterEach(async () => {
    edge.dispose();
    for (const key of [
      "parameterHints",
      "buildConfigurationUpdates",
      "formatterProfileUrl",
      "formatterProfile",
    ])
      lumine.config.unset(`ide-jdtls.${key}`);
    await lumine.packages.deactivatePackage("ide-jdtls");
  });
  it("registers only Java and leaves unsupported client lenses unavailable", () => {
    assert.deepEqual(adapter.grammarScopes, ["source.java"]);
    assert.equal(adapter.isFeatureAvailable("codeLens"), false);
    assert.equal(
      require("../../package.json").configSchema.features.properties.codeLens,
      undefined,
    );
    assert.equal(main.provideBackgroundTips().packageName, "ide-jdtls");
    edge.dispose();
    assert.notEqual(cleanup.mock.callCount(), 0);
  });
  it("preserves build defaults while enabling standard signature help", () => {
    assert.deepEqual(adapter.getSettings(), {
      java: {
        signatureHelp: { enabled: true },
        referencesCodeLens: { enabled: false },
        implementationCodeLens: "none",
        format: { onType: { enabled: true } },
      },
    });
    assert.equal(adapter.getSettings().java.configuration, undefined);
    assert.equal(
      adapter.getInitializationOptions().extendedClientCapabilities.classFileContentsSupport,
      false,
    );
  });
  it("sends supported overrides as Java settings", () => {
    lumine.config.set("ide-jdtls.parameterHints", "all");
    lumine.config.set("ide-jdtls.buildConfigurationUpdates", "automatic");
    lumine.config.set("ide-jdtls.formatterProfileUrl", "https://example.com/formatter.xml");
    lumine.config.set("ide-jdtls.formatterProfile", "Team");
    assert.equal(adapter.getSettings().java.inlayHints.parameterNames.enabled, "all");
    assert.equal(adapter.getSettings().java.configuration.updateBuildConfiguration, "automatic");
    assert.deepEqual(adapter.getSettings().java.format.settings, {
      url: "https://example.com/formatter.xml",
      profile: "Team",
    });
    assert.equal(adapter.getWorkspaceConfiguration, undefined);
  });
  it("cleans up provider edges independently and reacquires the generation after reload", async () => {
    const secondCleanup = mock.fn();
    const second = main.consumeIde({
      registerAdapter() {
        return { dispose: secondCleanup };
      },
    });
    edge.dispose();
    assert.equal(secondCleanup.mock.callCount(), 0);
    second.dispose();
    const packagePath = lumine.packages.getActivePackage("ide-jdtls").path;
    await lumine.packages.deactivatePackage("ide-jdtls");
    await lumine.packages.unloadPackage("ide-jdtls");
    await lumine.packages.loadPackage(packagePath);
    const current = (await lumine.packages.activatePackage("ide-jdtls")).mainModule;
    assert.notEqual(current, main);
    assert.equal(current.provideBackgroundTips().packageName, "ide-jdtls");
  });
  it("reports missing dependencies through the hub", async (t) => {
    t.mock.method(require("../../lib/server"), "resolveServer", async () => null);
    const missing = mock.fn();
    let registered;
    const registration = main.consumeIde({
      registerAdapter(value) {
        registered = value;
        return { dispose() {} };
      },
      reportMissingServer: missing,
    });
    try {
      assert.equal(await registered.resolveServer({ rootPath: "/project" }), null);
      assert.equal(missing.mock.calls.at(-1).arguments[0], "ide-jdtls");
    } finally {
      registration.dispose();
    }
  });
});
