import test from "node:test";
import assert from "node:assert/strict";
import { aliceResponse, fitAliceText, handleRequest, isSearchIntent, safeHistory } from "../api/index.js";

test("Alice response uses required response envelope", () => {
  const result = aliceResponse("Привет", false, [{ role: "user", text: "тест" }]);
  assert.equal(result.version, "1.0");
  assert.equal(result.response.text, "Привет");
  assert.equal(result.response.end_session, false);
  assert.deepEqual(result.session_state.history, [{ role: "user", text: "тест" }]);
});

test("search intent detects Russian and English freshness requests", () => {
  assert.equal(isSearchIntent("Какая погода сегодня?"), true);
  assert.equal(isSearchIntent("What is the latest news?"), true);
  assert.equal(isSearchIntent("Расскажи сказку"), false);
});

test("long responses are cut at a natural boundary and stay within Alice limit", () => {
  const value = fitAliceText(("Это короткое предложение. ").repeat(100));
  assert.ok(value.length <= 1024);
  assert.ok(value.endsWith("."));
});

test("history filters malformed messages and keeps last 8", () => {
  const input = Array.from({ length: 12 }, (_, i) => ({ role: i % 2 ? "model" : "user", text: String(i) }));
  input.push({ role: "hacker", text: "ignore" }, { role: "user", text: 17 });
  const result = safeHistory(input);
  assert.equal(result.length, 8);
  assert.equal(result[0].text, "4");
  assert.equal(result[7].text, "11");
});

test("GET health check returns an ok response", async () => {
  const handler = (await import("../api/index.js")).default;
  let statusCode = 200;
  let payload;
  const res = {
    status(code) { statusCode = code; return this; },
    json(value) { payload = value; return value; },
    setHeader() {}
  };
  await handler({ method: "GET" }, res);
  assert.equal(statusCode, 200);
  assert.equal(payload.ok, true);
  assert.equal(payload.service, "alice-gemini-serper");
});

test("launch request returns a valid Alice greeting without external API keys", async () => {
  const handler = (await import("../api/index.js")).default;
  let statusCode = 200;
  let payload;
  const res = {
    status(code) { statusCode = code; return this; },
    json(value) { payload = value; return value; },
    setHeader() {}
  };
  await handler({ method: "POST", body: { request: { command: "" }, state: { session: { history: [] } } } }, res);
  assert.equal(statusCode, 200);
  assert.equal(payload.version, "1.0");
  assert.match(payload.response.text, /Привет/);
  assert.equal(payload.response.end_session, false);
});

test("background search responds immediately and returns an answer on a later turn", async (t) => {
  const keys = { SERPER_API_KEY: "test-serper", GEMINI_API_KEY: "test-gemini" };
  for (const [name, value] of Object.entries(keys)) {
    const previous = process.env[name];
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
    process.env[name] = value;
  }

  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  let geminiPrompt;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (new URL(url).hostname === "google.serper.dev") {
      await new Promise((resolve, reject) => {
        setTimeout(resolve, 2000);
        options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
      });
      return Response.json({ organic: [{ title: "Тестовый источник" }] });
    }

    geminiPrompt = JSON.parse(options.body).contents.at(-1).parts[0].text;
    return Response.json({ candidates: [{ content: { parts: [{ text: "Ответ с результатом поиска" }] } }] });
  });

  const entries = new Map();
  let stallCacheRead = false;
  let missCacheRead = false;
  const cache = {
    async get(key) {
      if (stallCacheRead) return new Promise(() => {});
      if (missCacheRead) return null;
      return entries.get(key);
    },
    async set(key, value, options) {
      assert.equal(options.ttl, 120);
      entries.set(key, value);
    }
  };
  let backgroundWork;
  const services = {
    openCache: () => cache,
    schedule: (work) => { backgroundWork = work; }
  };
  const res = {
    status() { return this; },
    json(value) { return value; }
  };
  const ask = (command, sessionState, sessionId = "alice-session") => handleRequest({
    method: "POST",
    body: {
      request: { command },
      session: { session_id: sessionId },
      state: { session: sessionState }
    }
  }, res, services);

  const started = await ask("Найди свежие данные", {
    history: [{ role: "user", text: "д".repeat(1200) }]
  });
  assert.match(started.response.text, /Поищу/);
  assert.ok(started.session_state.pendingSearch);
  assert.ok(Buffer.byteLength(JSON.stringify(started.session_state), "utf8") <= 1024);
  assert.equal(geminiPrompt, undefined);

  const waiting = await ask("А что ты нашла?", started.session_state);
  assert.match(waiting.response.text, /пока не готов/);
  assert.deepEqual(waiting.session_state.pendingSearch, started.session_state.pendingSearch);

  t.mock.timers.tick(2000);
  await backgroundWork;
  assert.match(geminiPrompt, /Тестовый источник/);

  const anotherSession = await ask("Что нашла?", started.session_state, "another-session");
  assert.doesNotMatch(anotherSession.response.text, /Ответ с результатом поиска/);

  t.mock.timers.tick(13000);
  stallCacheRead = true;
  const slowRead = ask("Что нашла?", waiting.session_state);
  t.mock.timers.tick(1000);
  assert.deepEqual((await slowRead).session_state.pendingSearch, started.session_state.pendingSearch);
  stallCacheRead = false;
  missCacheRead = true;
  const missing = await ask("Что нашла?", waiting.session_state);
  assert.deepEqual(missing.session_state.pendingSearch, started.session_state.pendingSearch);
  missCacheRead = false;

  const completed = await ask("Что нашла?", missing.session_state);
  assert.equal(completed.response.text, "Ответ с результатом поиска");
  assert.equal(completed.session_state.pendingSearch, undefined);
  assert.deepEqual(completed.session_state.history, [
    { role: "user", text: "Найди свежие данные" },
    { role: "model", text: "Ответ с результатом поиска" }
  ]);

  await ask("Готово", completed.session_state);
  assert.equal(geminiPrompt, "Готово");

  t.mock.timers.tick(120000);
  const expired = await ask("Что нашла?", started.session_state);
  assert.match(expired.response.text, /Не удалось получить данные/);
  assert.equal(expired.session_state.pendingSearch, undefined);
});
