import test from "node:test";
import assert from "node:assert/strict";
import { aliceResponse, fitAliceText, isSearchIntent, safeHistory } from "../api/index.js";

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

test("search results that take longer than 600 ms still reach Gemini", async (t) => {
  const handler = (await import("../api/index.js")).default;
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
        setTimeout(resolve, 1100);
        options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
      });
      return Response.json({ organic: [{ title: "Тестовый источник" }] });
    }

    geminiPrompt = JSON.parse(options.body).contents.at(-1).parts[0].text;
    return Response.json({ candidates: [{ content: { parts: [{ text: "Ответ с результатом поиска" }] } }] });
  });

  const res = {
    status() { return this; },
    json(value) { return value; }
  };
  const pending = handler({ method: "POST", body: { request: { command: "Найди свежие данные" } } }, res);
  t.mock.timers.tick(1100);
  const payload = await pending;

  assert.match(geminiPrompt, /Тестовый источник/);
  assert.equal(payload.response.text, "Ответ с результатом поиска");
});
