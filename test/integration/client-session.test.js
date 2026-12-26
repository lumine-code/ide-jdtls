const { describe, after, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Point } = require("lumine");
const path = require("node:path");
const { createProject, removeProject, position } = require("../../spec/helpers/project");
const sessionTrace = require("../../spec/helpers/session-trace");
const serverDirectory = process.env.JDTLS_HOME;
const javaPath =
  process.env.JAVA_LSP_PATH ||
  (process.env.JAVA_HOME &&
    path.join(process.env.JAVA_HOME, "bin", process.platform === "win32" ? "java.exe" : "java"));
const liveSuite = serverDirectory && javaPath ? describe : describe.skip;
const until = async (check, label) => {
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`${label} timed out`);
};

liveSuite("ide-jdtls actual editor routing", () => {
  let fixture, editor, paths, service, published, subscription, reloadTrace;

  after(
    () => {
      reloadTrace = null;
    },
    { timeout: 180000 },
  );
  beforeEach(
    async () => {
      reloadTrace = null;
      fixture = createProject();
      paths = lumine.project.getPaths();
      published = [];
      lumine.config.set("ide-jdtls.serverDirectory", serverDirectory);
      lumine.config.set("ide-jdtls.javaPath", javaPath);
      lumine.config.set("ide-jdtls.parameterHints", "all");
      for (const name of ["language-java", "ide", "ide-jdtls"])
        await lumine.packages.activatePackage(name);
      service = lumine.packages.getActivePackage("ide").mainModule.provideIde();
      subscription = service.onDidPublishDiagnostics((value) => published.push(value));
      lumine.project.setPaths([fixture.rootPath]);
      editor = await lumine.workspace.open(fixture.filePath);
      editor.setGrammar(lumine.grammars.grammarForScopeName("source.java"));
    },
    { timeout: 180000 },
  );
  afterEach(
    async () => {
      subscription.dispose();
      editor?.destroy();
      for (const name of ["ide-jdtls", "ide", "language-java"])
        await lumine.packages.deactivatePackage(name);
      for (const key of [
        "serverDirectory",
        "javaPath",
        "parameterHints",
        "features.format",
        "features.hover",
        "features.diagnostics",
      ])
        lumine.config.unset(`ide-jdtls.${key}`);
      lumine.project.setPaths(paths);
      await lumine.fileWatchClient.settlePendingTeardown();
      removeProject(fixture.rootPath);
    },
    { timeout: 180000 },
  );
  const sessionFor = () =>
    until(
      async () =>
        (await service.activeSessionsForEditor(editor)).find(
          ({ adapter }) => adapter.id === "ide-jdtls",
        ),
      "Java session",
    );
  const point = (fragment, inside = 1) => {
    const p = position(fixture.text, fragment, inside);
    return new Point(p.line, p.character);
  };
  it(
    "routes real services, applies a quick fix and honours feature gates",
    { timeout: 180000 },
    async () => {
      const session = await sessionFor();
      await until(
        () =>
          published.some(
            ({ uri, diagnostics }) =>
              uri === fixture.uri &&
              diagnostics.some(({ message }) => message.includes("missingName")),
          ),
        "Java diagnostics in the editor",
      );
      const main = lumine.packages.getActivePackage("ide").mainModule;
      const suggestions = await main.provideAutocomplete().getSuggestions({
        editor,
        bufferPosition: point("doubleValue(3)", 3),
        prefix: "dou",
        activatedManually: true,
      });
      assert.equal(
        suggestions.some((item) =>
          (item.displayText || item.text || item.snippet || "").includes("doubleValue"),
        ),
        true,
      );
      assert.ok(
        JSON.stringify(
          await main.provideContextHelp().getHelp(editor, point("doubleValue(3)")),
        ).includes("doubleValue"),
      );
      assert.ok(
        (
          await main.provideHoverSignature().getSignature(editor, point("doubleValue(3)", 12))
        ).signatures[0].label.includes("value"),
      );
      const references = (
        await main.provideFindReferences().findReferences(editor, point("doubleValue(3)"))
      ).references;
      // The call resolves to Calculator's concrete override; the separate
      // protocol test queries the interface and includes its implementers.
      assert.equal(
        references.some(
          ({ path, range }) => path === fixture.filePath && range[0][0] === 5 && range[0][1] === 12,
        ),
        true,
      );
      assert.equal(
        references.some(
          ({ path, range }) =>
            path === fixture.filePath &&
            range[0][0] === 6 &&
            range[0][1] === position(fixture.text, "doubleValue(3)", 0).character,
        ),
        true,
      );
      const renamed = await main
        .provideRefactor()
        .rename(editor, point("doubleValue(3)"), "twice", { dryRun: true });
      assert.equal(renamed.outcome, "edits");
      assert.equal(
        renamed.edits.get(fixture.filePath).some(({ newText }) => newText.includes("twice")),
        true,
      );
      assert.equal(
        (await main.provideInlayHints().inlayHints(editor, [0, 7])).some(({ label }) =>
          label.includes("value"),
        ),
        true,
      );
      assert.ok((await main.provideSemanticTokens().semanticTokens(editor)).length > 0);
      const formatter = main.provideCodeFormatFile();
      assert.ok((await formatter.formatEntireFile(editor)).length > 0);
      lumine.config.set("ide-jdtls.features.format", false);
      assert.equal(await service.activeSessionForFeature(editor, "textDocument/formatting"), null);
      assert.equal(await formatter.formatEntireFile(editor), null);
      lumine.config.set("ide-jdtls.features.hover", false);
      assert.equal(await main.provideContextHelp().getHelp(editor, point("doubleValue(3)")), null);
      assert.equal(service.featureEnabled(session.adapter, "codeLens", editor), false);
      const actions = await main
        .provideIntentionsList()
        .getIntentions({ textEditor: editor, bufferPosition: point("missingName") });
      const fix = actions.find(({ title }) => title.includes("Create local variable"));
      assert.ok(fix);
      await fix.selected();
      assert.ok(editor.getText().includes("int missingName;"));
    },
  );
  it(
    "stops the discarded generation and serves the editor through a new module after unload",
    { timeout: 180000 },
    async (t) => {
      reloadTrace = sessionTrace(
        lumine.packages.getActivePackage("ide").mainModule.manager,
        editor,
        fixture.uri,
      );
      try {
        const previous = await sessionFor(),
          oldPackage = lumine.packages.getActivePackage("ide-jdtls"),
          oldMain = oldPackage.mainModule,
          packagePath = oldPackage.path;
        await lumine.packages.deactivatePackage("ide-jdtls");
        await until(() => previous.state === "stopped", "Java teardown");
        assert.deepEqual(service.adaptersForEditor(editor), []);
        await lumine.packages.unloadPackage("ide-jdtls");
        await lumine.packages.loadPackage(packagePath);
        const current = (await lumine.packages.activatePackage("ide-jdtls")).mainModule;
        assert.notEqual(current, oldMain);
        const renewed = await sessionFor();
        assert.notEqual(renewed, previous);
        // A live editor may change while JDT LS is answering during reactivation.
        // Keep the real request and force that boundary so stale replies cannot be
        // mistaken for a failed restart or accepted with outdated coordinates.
        const manager = lumine.packages.getActivePackage("ide").mainModule.manager,
          observedConnections = new Set();
        let hoverRequests = 0,
          injectedEdits = 0,
          injectedDuringAttempt = false,
          recoveryRequested = false,
          forcedError,
          firstHoverSession,
          finalSession;
        const result = await until(async () => {
          injectedDuringAttempt = false;
          // File-watch recovery may replace a healthy physical process while
          // its adapter remains registered. Resolve the current route once per
          // attempt under this polling deadline instead of retaining that process.
          const candidate = (await service.activeSessionsForEditor(editor)).find(
            ({ adapter }) => adapter.id === "ide-jdtls",
          );
          if (!candidate) return null;
          if (!observedConnections.has(candidate.connection)) {
            observedConnections.add(candidate.connection);
            const request = candidate.connection.request.bind(candidate.connection);
            t.mock.method(candidate.connection, "request", (method, ...args) => {
              const response = request(method, ...args);
              if (method === "textDocument/hover" && ++hoverRequests === 1) {
                firstHoverSession = candidate;
                injectedEdits++;
                injectedDuringAttempt = true;
                editor.setText(editor.getText() + "\n");
              }
              return response;
            });
          }
          reloadTrace.record("hover.begin", { session: reloadTrace.sessionState(candidate) });
          try {
            const response = await candidate.request("textDocument/hover", {
              textDocument: { uri: fixture.uri },
              position: position(fixture.text, "doubleValue(3)", 1),
            });
            reloadTrace.record("hover.result", { session: reloadTrace.sessionState(candidate) });
            finalSession = candidate;
            return response;
          } catch (error) {
            reloadTrace.record("hover.error", {
              error: error.message,
              code: error.code,
              session: reloadTrace.sessionState(candidate),
            });
            if (injectedDuringAttempt) forcedError = error;
            // Readiness can cross a document synchronization boundary. Retire
            // only that obsolete read; transport and lifecycle failures remain
            // test failures, and a replacement request must return real content.
            if (error?.code === "PROJECTION_STALE") {
              if (injectedDuringAttempt) {
                recoveryRequested = true;
                // This is the same real restart path used after a lost project
                // watcher. Await it to require a fresh process for the next read.
                await manager.restart(firstHoverSession);
              }
              return null;
            }
            throw error;
          }
        }, "Java hover after reload");
        assert.equal(injectedEdits, 1);
        assert.equal(forcedError?.code, "PROJECTION_STALE");
        assert.ok(hoverRequests > 1);
        assert.equal(recoveryRequested, true);
        assert.equal(firstHoverSession.state, "stopped");
        assert.notEqual(finalSession, firstHoverSession);
        assert.equal(renewed.state, "stopped");
        assert.notEqual(finalSession, renewed);
        assert.equal(finalSession.adapter, renewed.adapter);
        assert.equal(manager.adapters.get("ide-jdtls"), renewed.adapter);
        assert.equal(lumine.packages.getActivePackage("ide-jdtls").mainModule, current);
        assert.equal(finalSession.state, "running");
        assert.ok((await service.activeSessionsForEditor(editor)).includes(finalSession));
        assert.ok(JSON.stringify(result).includes("doubleValue"));
      } catch (error) {
        reloadTrace.report(error);
        throw error;
      } finally {
        reloadTrace.dispose();
      }
    },
  );
});
