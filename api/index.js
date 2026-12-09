import { createHash, randomUUID } from "node:crypto";
import { getCache, waitUntil } from "@vercel/functions";

const DEFAULT_MODEL = "gemini-3.5-flash-lite";
const MAX_HISTORY_MESSAGES = 8;
const MAX_HISTORY_MESSAGE_CHARS = 1200;
const MAX_ALICE_TEXT = 1024;
const MAX_SESSION_STATE_BYTES = 1000;
const TOTAL_RESPONSE_BUDGET_MS = 3600;
const RESPONSE_MARGIN_MS = 300;
const GEMINI_TIMEOUT_MS = 2500;
const BACKGROUND_SEARCH_TIMEOUT_MS = 4000;
const BACKGROUND_GEMINI_TIMEOUT_MS = 4000;
const SEARCH_CACHE_READ_TIMEOUT_MS = 1000;
const SEARCH_TTL_SECONDS = 120;
const SEARCH_UNAVAILABLE = "Не удалось получить данные из интернета. Попробуй начать поиск ещё раз.";

const SYSTEM_PROMPT = [
  "Ты — полезный голосовой помощник в навыке Яндекс Алисы.",
  "Отвечай естественно, по-русски, кратко и так, чтобы ответ было удобно слушать.",
  "Обычно используй 1–3 коротких предложения. Не используй Markdown, таблицы, списки с символами или длинные вступления.",
  "Если вопрос требует актуальных данных и переданы результаты поиска, опирайся на них; не выдумывай отсутствующие факты.",
  "Если не знаешь ответа, честно скажи об этом."
].join(" ");

function aliceResponse(text, endSession = false, history = [], pendingSearch) {
  const sessionState = { history: safeHistory(history) };
  if (pendingSearch) sessionState.pendingSearch = pendingSearch;
  while (sessionState.history.length && Buffer.byteLength(JSON.stringify(sessionState), "utf8") > MAX_SESSION_STATE_BYTES) {
    sessionState.history.shift();
  }

  return {
    version: "1.0",
    response: {
      text: fitAliceText(text),
      end_session: endSession
    },
    session_state: sessionState
  };
}

function fitAliceText(value) {
  const text = String(value ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();

  if (text.length <= MAX_ALICE_TEXT) return text || "Не удалось подготовить ответ.";

  const candidate = text.slice(0, MAX_ALICE_TEXT - 1);
  const sentenceEnd = Math.max(
    candidate.lastIndexOf(". "),
    candidate.lastIndexOf("! "),
    candidate.lastIndexOf("? ")
  );
  if (sentenceEnd >= 300) return candidate.slice(0, sentenceEnd + 1).trim();

  const lastSpace = candidate.lastIndexOf(" ");
  return (lastSpace > 200 ? candidate.slice(0, lastSpace) : candidate).trim() + "…";
}

function isSearchIntent(text) {
  return /\b(latest|today|current|news|weather|price|exchange rate|recent|search|look up)\b|сегодня|сейчас|последн|новост|погод|курс валют|найди|поищи|актуальн|сколько стоит|свежие данные/i.test(text);
}

function isSearchFollowUp(text, pendingSearch) {
  const command = text.toLowerCase().replace(/ё/g, "е").replace(/[^а-я\s]/g, " ").replace(/\s+/g, " ").trim();
  if (/^(?:а |ну )?(?:что (?:ты )?нашла|результат поиска)$/.test(command)) return true;
  return Boolean(pendingSearch) &&
    /^(?:а |ну )?(?:что получилось|есть результат|уже готово|готово|покажи результат)$/.test(command);
}

function searchCacheKey(sessionId, searchId) {
  const digest = createHash("sha256").update(JSON.stringify([sessionId, searchId])).digest("hex");
  return `alice-search-v1:${digest}`;
}

function getPendingSearch(value) {
  if (typeof value?.id !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value.id)) return;
  if (!Number.isSafeInteger(value.startedAt) || value.startedAt < 0 || value.startedAt > Date.now()) return;
  return { id: value.id, startedAt: value.startedAt };
}

function safeHistory(history) {
  if (!Array.isArray(history)) return [];
  return history
    .filter(item => item && (item.role === "user" || item.role === "model") && typeof item.text === "string")
    .slice(-MAX_HISTORY_MESSAGES)
    .map(item => ({ role: item.role, text: item.text.slice(0, MAX_HISTORY_MESSAGE_CHARS) }));
}

async function fetchJson(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(100, timeoutMs));
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const data = await response.json().catch(() => ({}));
    return { response, data };
  } finally {
    clearTimeout(timer);
  }
}

async function searchWeb(query, timeoutMs) {
  const key = process.env.SERPER_API_KEY;
  if (!key || timeoutMs < 150) return "";

  try {
    const { response, data } = await fetchJson(
      "https://google.serper.dev/search",
      {
        method: "POST",
        headers: {
          "X-API-KEY": key,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ q: query, gl: "ru", hl: "ru", num: 3 })
      },
      timeoutMs
    );

    if (!response.ok) {
      console.warn("Serper request failed with HTTP", response.status);
      return "";
    }

    const items = (Array.isArray(data.organic) ? data.organic : [])
      .slice(0, 3)
      .map((item, i) => {
        const title = String(item.title || "").slice(0, 180);
        const snippet = String(item.snippet || "").slice(0, 350);
        const link = String(item.link || "").slice(0, 240);
        return `${i + 1}. ${title}: ${snippet} ${link}`.trim();
      });

    const answerBox = data.answerBox?.answer || data.answerBox?.snippet;
    if (answerBox) items.unshift(`Краткий ответ поисковика: ${String(answerBox).slice(0, 350)}`);
    return items.length ? items.join("\n") : "";
  } catch (error) {
    console.warn("Serper search failed:", error?.name || "unknown error");
    return "";
  }
}

async function askGemini(text, history, searchContext, timeoutMs) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error("MISSING_GEMINI_KEY");
  if (timeoutMs < 250) throw new Error("TIME_BUDGET_EXHAUSTED");

  const model = String(process.env.GEMINI_MODEL || DEFAULT_MODEL).trim();
  if (!/^[A-Za-z0-9._-]+$/.test(model)) throw new Error("INVALID_MODEL_NAME");

  const contents = safeHistory(history).map(item => ({
    role: item.role,
    parts: [{ text: item.text }]
  }));

  const prompt = searchContext
    ? `${text}\n\nРезультаты поиска в интернете:\n${searchContext}\nИспользуй их только там, где они относятся к вопросу.`
    : text;
  contents.push({ role: "user", parts: [{ text: prompt }] });

  const { response, data } = await fetchJson(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": key
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents,
        generationConfig: {
          temperature: 0.5,
          maxOutputTokens: 240
        }
      })
    },
    timeoutMs
  );

  if (!response.ok) {
    const status = Number(response.status);
    console.error("Gemini request failed with HTTP", status);
    if (status === 401 || status === 403) throw new Error("GEMINI_KEY_REJECTED");
    if (status === 429) throw new Error("GEMINI_QUOTA");
    throw new Error("GEMINI_REQUEST_FAILED");
  }

  const candidate = data?.candidates?.[0];
  const answer = (candidate?.content?.parts || [])
    .map(part => typeof part.text === "string" ? part.text : "")
    .join("")
    .trim();

  if (!answer) {
    if (data?.promptFeedback?.blockReason) throw new Error("GEMINI_BLOCKED");
    throw new Error("GEMINI_EMPTY_RESPONSE");
  }
  if (candidate?.finishReason === "MAX_TOKENS") {
    console.warn("Gemini reached the output token limit.");
  }
  return answer;
}

async function completeSearch(cache, key, query, history) {
  let result = { status: "unavailable" };
  try {
    const sources = await searchWeb(query, BACKGROUND_SEARCH_TIMEOUT_MS);
    if (sources) {
      const answer = await askGemini(query, history, sources, BACKGROUND_GEMINI_TIMEOUT_MS);
      result = { status: "ready", query, answer };
    }
  } catch (error) {
    console.warn("Background search could not prepare an answer:", error?.name || "unknown error");
  }

  try {
    await cache.set(key, result, { ttl: SEARCH_TTL_SECONDS });
  } catch (error) {
    console.warn("Background search could not save its result:", error?.name || "unknown error");
  }
}

async function readSearch(cache, key) {
  let timer;
  try {
    const deadline = new Promise((resolve) => {
      timer = setTimeout(resolve, SEARCH_CACHE_READ_TIMEOUT_MS);
    });
    return await Promise.race([cache.get(key), deadline]);
  } catch (error) {
    console.warn("Background search result could not be read:", error?.name || "unknown error");
  } finally {
    clearTimeout(timer);
  }
}

function errorForUser(error) {
  switch (error?.message) {
    case "MISSING_GEMINI_KEY":
      return "Сервер пока не настроен. Проверьте переменную GEMINI_API_KEY в настройках Vercel.";
    case "GEMINI_KEY_REJECTED":
      return "Не удалось подключиться к Gemini. Проверьте API-ключ в настройках Vercel.";
    case "GEMINI_QUOTA":
      return "Сейчас превышен лимит запросов к Gemini. Попробуйте немного позже.";
    case "GEMINI_BLOCKED":
      return "Я не смогла обработать этот запрос. Попробуйте спросить иначе.";
    case "TIME_BUDGET_EXHAUSTED":
    case "AbortError":
      return "Не успела подготовить ответ. Попробуйте задать вопрос ещё раз, чуть короче.";
    default:
      return "Не получилось получить ответ от нейросети. Попробуйте ещё раз чуть позже.";
  }
}

async function handleRequest(req, res, { openCache, schedule }) {
  if (req.method === "GET") {
    return res.status(200).json({
      ok: true,
      service: "alice-gemini-serper",
      message: "Webhook is ready. Yandex Dialogs should send POST requests to /api."
    });
  }

  if (req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: "Method not allowed" });
  }

  const startedAt = Date.now();
  const remainingMs = () => TOTAL_RESPONSE_BUDGET_MS - (Date.now() - startedAt);
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const text = String(body?.request?.command || body?.request?.original_utterance || "").trim();
  const oldHistory = safeHistory(body?.state?.session?.history);
  const sessionId = typeof body.session?.session_id === "string" ? body.session.session_id : "";
  const pendingSearch = getPendingSearch(body?.state?.session?.pendingSearch);

  if (!text) {
    return res.status(200).json(aliceResponse(
      "Привет! Я могу ответить на вопрос или найти актуальную информацию. Что хочешь узнать?",
      false,
      oldHistory,
      pendingSearch
    ));
  }

  try {
    if (isSearchFollowUp(text, pendingSearch)) {
      if (!sessionId || !pendingSearch) {
        return res.status(200).json(aliceResponse("Нет активного поиска. Скажи, что найти.", false, oldHistory));
      }

      const age = Date.now() - pendingSearch.startedAt;
      if (age >= SEARCH_TTL_SECONDS * 1000) {
        return res.status(200).json(aliceResponse(SEARCH_UNAVAILABLE, false, oldHistory));
      }

      const result = await readSearch(openCache(), searchCacheKey(sessionId, pendingSearch.id));
      if (result?.status === "ready") {
        const history = [
          ...oldHistory,
          { role: "user", text: result.query },
          { role: "model", text: fitAliceText(result.answer) }
        ];
        return res.status(200).json(aliceResponse(result.answer, false, history));
      }
      if (result?.status === "unavailable") {
        return res.status(200).json(aliceResponse(SEARCH_UNAVAILABLE, false, oldHistory));
      }
      return res.status(200).json(aliceResponse(
        "Результат пока не готов. Спроси «Что нашла?» через пару секунд.", false, oldHistory, pendingSearch
      ));
    }

    if (sessionId && isSearchIntent(text) && process.env.SERPER_API_KEY) {
      if (!process.env.GEMINI_API_KEY) throw new Error("MISSING_GEMINI_KEY");
      const search = { id: randomUUID(), startedAt: Date.now() };
      const query = text.slice(0, MAX_HISTORY_MESSAGE_CHARS);
      schedule(completeSearch(openCache(), searchCacheKey(sessionId, search.id), query, oldHistory));
      return res.status(200).json(aliceResponse(
        "Поищу в интернете. Через несколько секунд спроси «Что нашла?».", false, oldHistory, search
      ));
    }

    const answer = await askGemini(
      text,
      oldHistory,
      "",
      Math.min(GEMINI_TIMEOUT_MS, remainingMs() - RESPONSE_MARGIN_MS)
    );

    const history = [
      ...oldHistory,
      { role: "user", text: text.slice(0, MAX_HISTORY_MESSAGE_CHARS) },
      { role: "model", text: answer.slice(0, MAX_HISTORY_MESSAGE_CHARS) }
    ].slice(-MAX_HISTORY_MESSAGES);

    return res.status(200).json(aliceResponse(answer, false, history, pendingSearch));
  } catch (error) {
    const safeError = error?.name === "AbortError" ? { message: "TIME_BUDGET_EXHAUSTED" } : error;
    console.warn("Alice webhook returned a fallback response:", safeError?.message || "unknown error");
    return res.status(200).json(aliceResponse(errorForUser(safeError), false, oldHistory, pendingSearch));
  }
}

export default function handler(req, res) {
  return handleRequest(req, res, {
    openCache: () => getCache({ keyHashFunction: (key) => key }),
    schedule: waitUntil
  });
}

export { aliceResponse, fitAliceText, handleRequest, isSearchIntent, safeHistory };
