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

test("searchConfigured is false without keys and follows Serper then Keenable", async () => {
  const previous = {
    SERPER_API_KEY: process.env.SERPER_API_KEY,
    KEENABLE_API_KEY: process.env.KEENABLE_API_KEY,
    KEENABLE_KEYLESS: process.env.KEENABLE_KEYLESS,
    SEARCH_PROVIDER: process.env.SEARCH_PROVIDER
  };
  const { searchConfigured, searchProvider } = await import("../api/index.js");
  try {
    delete process.env.SERPER_API_KEY;
    delete process.env.KEENABLE_API_KEY;
    delete process.env.KEENABLE_KEYLESS;
    delete process.env.SEARCH_PROVIDER;
    assert.equal(searchConfigured(), false);
    assert.equal(searchProvider(), "");

    process.env.SERPER_API_KEY = "serper-key";
    process.env.KEENABLE_API_KEY = "keenable-key";
    assert.equal(searchProvider(), "serper");
    assert.equal(searchConfigured(), true);

    process.env.SEARCH_PROVIDER = "keenable";
    assert.equal(searchProvider(), "keenable");

    delete process.env.SEARCH_PROVIDER;
    delete process.env.SERPER_API_KEY;
    assert.equal(searchProvider(), "keenable");
    assert.equal(searchConfigured(), true);

    delete process.env.KEENABLE_API_KEY;
    process.env.KEENABLE_KEYLESS = "1";
    assert.equal(searchProvider(), "keenable");
    assert.equal(searchConfigured(), true);
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("searchWeb uses Keenable when only KEENABLE_API_KEY is set", async () => {
  const previous = {
    SERPER_API_KEY: process.env.SERPER_API_KEY,
    KEENABLE_API_KEY: process.env.KEENABLE_API_KEY,
    SEARCH_PROVIDER: process.env.SEARCH_PROVIDER
  };
  const { searchWeb } = await import("../api/index.js");
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    return {
      ok: true,
      json: async () => ({ results: [{ title: "Example", snippet: "A page", url: "https://example.com" }] })
    };
  };
  try {
    delete process.env.SERPER_API_KEY;
    delete process.env.SEARCH_PROVIDER;
    process.env.KEENABLE_API_KEY = "test-keenable";
    const text = await searchWeb("latest news", 600);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://api.keenable.ai/v1/search");
    assert.equal(calls[0].options.headers["X-API-Key"], "test-keenable");
    assert.match(text, /Example/);
    assert.match(text, /https:\/\/example.com/);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("searchWeb keeps using Serper when both keys are set", async () => {
  const previous = {
    SERPER_API_KEY: process.env.SERPER_API_KEY,
    KEENABLE_API_KEY: process.env.KEENABLE_API_KEY,
    SEARCH_PROVIDER: process.env.SEARCH_PROVIDER
  };
  const { searchWeb } = await import("../api/index.js");
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    return {
      ok: true,
      json: async () => ({ organic: [{ title: "Serper Hit", snippet: "From Google", link: "https://serper.example" }] })
    };
  };
  try {
    delete process.env.SEARCH_PROVIDER;
    process.env.SERPER_API_KEY = "serper-key";
    process.env.KEENABLE_API_KEY = "keenable-key";
    const text = await searchWeb("latest news", 600);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://google.serper.dev/search");
    assert.match(text, /Serper Hit/);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
