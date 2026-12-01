import type { Article, DraftFormat } from "./types";
import { OLLAMA_DEFAULT_PORT } from "./types";
import type {
  AIErrorKind,
  ConnectionTestResult,
  GeneratePostResult,
  TokenUsage,
} from "./editorial";
import {
  AIProviderError,
  POST_JSON_SCHEMA,
  buildEditorialSystemPrompt,
  buildEditorialUserPrompt,
  checkSourceSufficiency,
  parseJsonObjectText,
  validatePostPayload,
} from "./editorial";

/**
 * Адаптер локального провайдера Ollama (нативный API, не OpenAI-совместимый endpoint).
 *
 *   GET  /api/tags  — список реально установленных моделей;
 *   POST /api/chat  — генерация (stream: false) со Structured Outputs: JSON Schema передаётся в `format`.
 *
 * Редакторские правила, схема ответа и локальная валидация — общие с Gemini и Groq
 * (buildEditorialSystemPrompt / POST_JSON_SCHEMA / validatePostPayload).
 * Запросы отправляются только на loopback-адреса, которые разрешены в host_permissions манифеста:
 * http://127.0.0.1/* и http://localhost/* (любой порт). Список ниже обязан совпадать с манифестом.
 */

/** Стартовые параметры генерации. num_predict (длина ответа) и num_ctx (окно контекста) — разные параметры. */
export const OLLAMA_GENERATION_OPTIONS = {
  temperature: 0.2,
  num_ctx: 8_192,
  num_predict: 2_048,
} as const;

/**
 * При num_ctx = 8192 в окно должны поместиться системные правила, статья и ответ (до 2048 токенов).
 * Если статья не помещается, Ollama молча отбрасывает начало запроса — то есть редакторские правила.
 * Поэтому объём текста статьи ограничен заранее, а пользователь предупреждается ДО генерации
 * (см. getOllamaInputInfo) и повторно — в предупреждениях готового черновика.
 */
export const OLLAMA_MAX_BODY_CHARS = 8_000;

/** Объём исходного материала относительно поддерживаемого локальной моделью. */
export function getOllamaInputInfo(article: Pick<Article, "contentText" | "excerpt">): {
  chars: number;
  limit: number;
  exceeds: boolean;
} {
  const chars = Array.from((article.contentText || article.excerpt || "").trim()).length;
  return { chars, limit: OLLAMA_MAX_BODY_CHARS, exceeds: chars > OLLAMA_MAX_BODY_CHARS };
}

const TAGS_TIMEOUT_MS = 8_000;
const CHAT_TIMEOUT_MS = 300_000;
const TEST_TIMEOUT_MS = 180_000;

/**
 * Единственные адреса, доступные расширению по host_permissions манифеста
 * («http://127.0.0.1/*», «http://localhost/*»). Не расширять без изменения манифеста.
 * 0.0.0.0, [::1], https и любые внешние хосты намеренно не допускаются.
 */
const ALLOWED_OLLAMA_HOSTS = new Set(["127.0.0.1", "localhost"]);

/** Модели, для которых сервер ответил, что параметр think не поддерживается. */
const THINK_UNSUPPORTED_MODELS = new Set<string>();

export interface OllamaModelInfo {
  name: string;
  sizeBytes?: number;
  parameterSize?: string;
  quantization?: string;
}

type OllamaChatResponse = {
  model?: string;
  done?: boolean;
  done_reason?: string;
  error?: string;
  message?: {
    role?: string;
    content?: string | null;
    thinking?: string | null;
  };
  prompt_eval_count?: number;
  eval_count?: number;
};

type OllamaChatMessage = { role: "system" | "user"; content: string };

function ollamaError(
  kind: AIErrorKind,
  message: string,
  options: ConstructorParameters<typeof AIProviderError>[3] = {}
): AIProviderError {
  return new AIProviderError("ollama", kind, message, options);
}

/* ------------------------------------------------------------------ */
/* Адрес сервера                                                       */
/* ------------------------------------------------------------------ */

/**
 * Проверяет адрес сервера Ollama. Допускаются только http://127.0.0.1 и http://localhost (любой порт),
 * без логина, пути и параметров: ровно то, что разрешено host_permissions манифеста.
 * Возвращает нормализованный адрес вида http://127.0.0.1:11434 или null, если адрес недопустим —
 * так редакционные материалы не уходят на произвольные серверы.
 */
export function normalizeOllamaBaseUrl(raw: string): string | null {
  const trimmed = (raw || "").trim();
  if (!trimmed || trimmed.length > 200) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return null;
  }
  if (url.protocol !== "http:") return null;
  if (url.username || url.password) return null;
  const host = url.hostname.toLowerCase();
  if (!ALLOWED_OLLAMA_HOSTS.has(host)) return null;
  if ((url.pathname && url.pathname !== "/") || url.search || url.hash) return null;
  return `http://${host}:${url.port || OLLAMA_DEFAULT_PORT}`;
}

function requireBaseUrl(raw: string): string {
  const normalized = normalizeOllamaBaseUrl(raw);
  if (!normalized) {
    throw ollamaError(
      "invalid_address",
      "Недопустимый адрес Ollama. Разрешены только локальные адреса http://127.0.0.1 и http://localhost с любым портом (например, http://127.0.0.1:11434). Текст статьи на другие серверы не отправляется."
    );
  }
  return normalized;
}

/** Origin расширения для OLLAMA_ORIGINS (доступен только внутри Chrome-расширения). */
export function getExtensionOrigin(): string | null {
  const id = (globalThis as unknown as { chrome?: { runtime?: { id?: string } } }).chrome?.runtime
    ?.id;
  return id ? `chrome-extension://${id}` : null;
}

/* ------------------------------------------------------------------ */
/* Модели                                                              */
/* ------------------------------------------------------------------ */

export function isOllamaModelInstalled(installed: string[], selected: string): boolean {
  const wanted = selected.trim();
  if (!wanted) return false;
  return installed.some(
    (name) => name === wanted || (!wanted.includes(":") && name === `${wanted}:latest`)
  );
}

/**
 * Выбор модели по умолчанию, когда пользователь ещё ничего не выбирал:
 * предпочтение qwen3.5:4b, затем любая qwen3.5, иначе первая установленная.
 * Это лишь предпочтение — любая совместимая модель Ollama работает одинаково.
 */
export function pickPreferredOllamaModel(installed: string[]): string {
  if (installed.length === 0) return "";
  return (
    installed.find((name) => name === "qwen3.5:4b") ||
    installed.find((name) => name.toLowerCase().startsWith("qwen3.5")) ||
    installed[0]
  );
}

export function ollamaErrorBadgeLabel(kind: AIErrorKind): string {
  switch (kind) {
    case "unreachable":
      return "Ollama не запущена";
    case "invalid_address":
      return "Неверный адрес";
    case "forbidden":
      return "Ошибка доступа";
    case "model_unavailable":
      return "Модель не найдена";
    case "invalid_response":
      return "Ошибка структурированного ответа";
    case "max_tokens":
      return "Лимит генерации";
    case "timeout":
      return "Таймаут";
    default:
      return "Ошибка генерации";
  }
}

/* ------------------------------------------------------------------ */
/* Низкоуровневые запросы                                              */
/* ------------------------------------------------------------------ */

function truncate(value: string, max = 200): string {
  const compact = value.replace(/\s+/g, " ").trim();
  return compact.length <= max ? compact : `${compact.slice(0, max - 1)}…`;
}

function abortedError(): AIProviderError {
  return ollamaError("unknown", "Генерация отменена.", {
    errorCode: "aborted",
    technical: "Запрос отменён пользователем",
    retryable: false,
  });
}

export function isOllamaAbort(error: unknown): boolean {
  return error instanceof AIProviderError && error.errorCode === "aborted";
}

async function ollamaFetch(
  baseUrl: string,
  path: string,
  init: {
    method: "GET" | "POST";
    body?: unknown;
    timeoutMs: number;
    signal?: AbortSignal;
    timeoutMessage: string;
  }
): Promise<Response> {
  if (init.signal?.aborted) throw abortedError();

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, init.timeoutMs);
  const onExternalAbort = () => controller.abort();
  init.signal?.addEventListener("abort", onExternalAbort, { once: true });

  try {
    return await fetch(`${baseUrl}${path}`, {
      method: init.method,
      headers: init.body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: controller.signal,
      // Запросы не должны перенаправляться на другой хост и не несут cookie.
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
    });
  } catch {
    if (init.signal?.aborted) throw abortedError();
    if (timedOut) {
      throw ollamaError("timeout", init.timeoutMessage, {
        technical: `Таймаут ${Math.round(init.timeoutMs / 1000)} с`,
        retryable: true,
      });
    }
    throw ollamaError(
      "unreachable",
      `Не удалось подключиться к Ollama (${baseUrl}). Убедитесь, что Ollama запущена и адрес указан верно. Если Ollama работает, проверьте переменную среды OLLAMA_ORIGINS — инструкция есть в «Настройки» → Ollama (Local).`,
      { technical: "Сетевая ошибка при обращении к локальному серверу", retryable: true }
    );
  } finally {
    clearTimeout(timer);
    init.signal?.removeEventListener("abort", onExternalAbort);
  }
}

async function readErrorMessage(response: Response): Promise<string> {
  try {
    const text = await response.text();
    try {
      const parsed = JSON.parse(text) as { error?: unknown };
      return typeof parsed?.error === "string" ? parsed.error : "";
    } catch {
      return "";
    }
  } catch {
    return "";
  }
}

function errorFromStatus(
  response: Response,
  apiMessage: string,
  context: { path: "/api/tags" | "/api/chat"; model?: string }
): AIProviderError {
  const status = response.status;
  const technical = truncate(`HTTP ${status}${apiMessage ? ` · ${apiMessage}` : ""}`);

  if (status === 403) {
    return ollamaError(
      "forbidden",
      "Ollama отклонила запрос от расширения (HTTP 403): адрес расширения не разрешён. Добавьте chrome-extension://ID_РАСШИРЕНИЯ в переменную среды OLLAMA_ORIGINS и полностью перезапустите Ollama (инструкция — в «Настройки» → Ollama (Local)).",
      { technical, httpStatus: status, retryable: false }
    );
  }

  if (status === 404) {
    if (context.path === "/api/chat") {
      return ollamaError(
        "model_unavailable",
        `Модель «${context.model || "—"}» не найдена в Ollama — возможно, она была удалена. Нажмите «Обновить список моделей» в настройках и выберите установленную модель. Автоматическое переключение на другую модель или провайдера не выполняется.`,
        { technical, httpStatus: status, retryable: false }
      );
    }
    return ollamaError(
      "unreachable",
      "По указанному адресу отвечает не Ollama (HTTP 404). Проверьте адрес и порт сервера.",
      { technical, httpStatus: status, retryable: false }
    );
  }

  if (status === 503) {
    return ollamaError(
      "generation",
      "Ollama сейчас занята другими запросами или загружает модель (HTTP 503). Подождите немного и повторите попытку.",
      { technical, httpStatus: status, retryable: true }
    );
  }

  const detail = apiMessage ? ` Сообщение Ollama: ${truncate(apiMessage, 160)}` : "";
  if (status >= 500) {
    return ollamaError(
      "generation",
      `Ollama не смогла выполнить генерацию (HTTP ${status}). Возможно, модели не хватило памяти или не удалось её загрузить.${detail}`,
      { technical, httpStatus: status, retryable: true }
    );
  }

  return ollamaError(
    "generation",
    `Ollama отклонила запрос (HTTP ${status}).${detail}`,
    { technical, httpStatus: status, retryable: false }
  );
}

/* ------------------------------------------------------------------ */
/* GET /api/tags                                                       */
/* ------------------------------------------------------------------ */

/** Получает реально установленные локальные модели. Список моделей в коде не зашивается. */
export async function listOllamaModels(
  rawBaseUrl: string,
  signal?: AbortSignal
): Promise<OllamaModelInfo[]> {
  const baseUrl = requireBaseUrl(rawBaseUrl);
  const response = await ollamaFetch(baseUrl, "/api/tags", {
    method: "GET",
    timeoutMs: TAGS_TIMEOUT_MS,
    signal,
    timeoutMessage: "Ollama не ответила на запрос списка моделей. Проверьте, что сервер запущен.",
  });

  if (!response.ok) {
    throw errorFromStatus(response, await readErrorMessage(response), { path: "/api/tags" });
  }

  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw ollamaError(
      "invalid_response",
      "По указанному адресу ответил не Ollama: список моделей не удалось прочитать. Проверьте адрес и порт.",
      { retryable: true }
    );
  }

  const rawModels = (data as { models?: unknown })?.models;
  if (!Array.isArray(rawModels)) {
    throw ollamaError(
      "invalid_response",
      "Ответ сервера не похож на ответ Ollama (нет списка моделей). Проверьте адрес и порт.",
      { retryable: true }
    );
  }

  const models: OllamaModelInfo[] = [];
  const seen = new Set<string>();
  for (const entry of rawModels) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as {
      name?: unknown;
      model?: unknown;
      size?: unknown;
      details?: { parameter_size?: unknown; quantization_level?: unknown };
    };
    const name =
      typeof item.name === "string" && item.name.trim()
        ? item.name.trim()
        : typeof item.model === "string"
          ? item.model.trim()
          : "";
    if (!name || seen.has(name)) continue;
    seen.add(name);
    models.push({
      name,
      sizeBytes: typeof item.size === "number" ? item.size : undefined,
      parameterSize:
        typeof item.details?.parameter_size === "string" ? item.details.parameter_size : undefined,
      quantization:
        typeof item.details?.quantization_level === "string"
          ? item.details.quantization_level
          : undefined,
    });
  }
  models.sort((a, b) => a.name.localeCompare(b.name));
  return models;
}

/* ------------------------------------------------------------------ */
/* POST /api/chat                                                      */
/* ------------------------------------------------------------------ */

async function postChat(options: {
  baseUrl: string;
  model: string;
  messages: OllamaChatMessage[];
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<OllamaChatResponse> {
  const send = (withThink: boolean) => {
    const body: Record<string, unknown> = {
      model: options.model,
      messages: options.messages,
      stream: false,
      // Нативные Structured Outputs: общая JSON Schema Dispatch.
      format: POST_JSON_SCHEMA,
      options: { ...OLLAMA_GENERATION_OPTIONS },
    };
    // Thinking для редакционной генерации не нужен.
    if (withThink) body.think = false;
    return ollamaFetch(options.baseUrl, "/api/chat", {
      method: "POST",
      body,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      timeoutMessage: `Ollama не ответила за ${Math.round(options.timeoutMs / 60_000)} мин. Если модель запускается впервые, она может долго загружаться в память — повторите попытку или выберите модель поменьше.`,
    });
  };

  let useThink = !THINK_UNSUPPORTED_MODELS.has(options.model);
  let response = await send(useThink);

  if (!response.ok) {
    let apiMessage = await readErrorMessage(response);
    // Модель или версия Ollama не поддерживает параметр think — повторяем без него один раз.
    if (response.status === 400 && useThink && /think/i.test(apiMessage)) {
      THINK_UNSUPPORTED_MODELS.add(options.model);
      useThink = false;
      response = await send(false);
      if (response.ok) apiMessage = "";
      else apiMessage = await readErrorMessage(response);
    }
    if (!response.ok) {
      throw errorFromStatus(response, apiMessage, { path: "/api/chat", model: options.model });
    }
  }

  let data: OllamaChatResponse;
  try {
    data = (await response.json()) as OllamaChatResponse;
  } catch {
    throw ollamaError(
      "invalid_response",
      "Ollama вернула некорректный JSON-ответ. Черновик не сохранён.",
      { retryable: true }
    );
  }
  if (!data || typeof data !== "object") {
    throw ollamaError("invalid_response", "Ollama вернула ответ в неожиданном формате. Черновик не сохранён.", {
      retryable: true,
    });
  }
  if (typeof data.error === "string" && data.error.trim()) {
    throw ollamaError(
      "generation",
      `Ollama сообщила об ошибке генерации: ${truncate(data.error, 160)}`,
      { technical: truncate(data.error), retryable: true }
    );
  }
  return data;
}

/**
 * Берёт текст только из message.content. Внутренний блок thinking никогда не используется
 * и не показывается пользователю. Обрезанный по лимиту ответ не принимается и не чинится.
 */
function extractChatContent(data: OllamaChatResponse): {
  text: string;
  usage: TokenUsage;
  resolvedModel?: string;
} {
  const doneReason = typeof data.done_reason === "string" ? data.done_reason : undefined;
  const evalCount = typeof data.eval_count === "number" ? data.eval_count : undefined;

  const hitLimit =
    doneReason === "length" ||
    (doneReason !== "stop" &&
      evalCount !== undefined &&
      evalCount >= OLLAMA_GENERATION_OPTIONS.num_predict);
  if (hitLimit) {
    throw ollamaError(
      "max_tokens",
      `Достигнут лимит генерации (${OLLAMA_GENERATION_OPTIONS.num_predict} токенов): ответ модели оборвался, JSON получился неполным. Черновик не сохранён, текст не обрезался автоматически. Попробуйте повторить запрос или выбрать другую модель.`,
      { finishReason: doneReason || "length", technical: `done_reason=${doneReason || "length"}`, retryable: true }
    );
  }

  const rawContent = typeof data.message?.content === "string" ? data.message.content : "";
  // Старые версии Ollama могли оставлять <think>…</think> прямо в content — такой блок отбрасывается.
  const text = rawContent.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  if (!text) {
    const spentOnThinking = Boolean(data.message?.thinking && data.message.thinking.trim());
    throw ollamaError(
      "invalid_response",
      spentOnThinking
        ? "Модель потратила ответ на внутренние рассуждения и не вернула текст. Черновик не сохранён. Попробуйте другую модель."
        : "Модель Ollama вернула пустой ответ. Черновик не сохранён.",
      { finishReason: doneReason, retryable: true }
    );
  }

  return {
    text,
    usage: {
      inputTokens: data.prompt_eval_count,
      outputTokens: data.eval_count,
      totalTokens:
        typeof data.prompt_eval_count === "number" || typeof data.eval_count === "number"
          ? (data.prompt_eval_count || 0) + (data.eval_count || 0)
          : undefined,
    },
    resolvedModel: typeof data.model === "string" && data.model.trim() ? data.model.trim() : undefined,
  };
}

function structuredMessageForUnreadable(error: unknown): never {
  if (error instanceof AIProviderError && error.kind === "invalid_response") {
    throw ollamaError(
      "invalid_response",
      `${error.message.replace(/\s*Черновик не сохранён\.?$/, "").trim()} Структурированный ответ Ollama не получен.`,
      { technical: error.technical, retryable: true }
    );
  }
  throw error;
}

/* ------------------------------------------------------------------ */
/* Проверка подключения                                                */
/* ------------------------------------------------------------------ */

function buildOllamaTestMessage(): string {
  return `Это короткая техническая проверка структурированного JSON-ответа для Dispatch.
Верни строго один валидный JSON-объект со всеми шестью обязательными полями:
- "status": "ok"
- "post": "Тестовое сообщение: проверка структурированного ответа Ollama прошла успешно."
- "char_count": 76
- "key_facts": ["Проверка структурированного ответа выполнена"]
- "warnings": []
- "source_sufficiency": "sufficient"`;
}

/**
 * Полная проверка локального провайдера по реальному пути генерации:
 * 1) доступность API и список моделей (/api/tags);
 * 2) выбранная модель действительно установлена;
 * 3) тестовый /api/chat с JSON Schema (format) и теми же options;
 * 4) разбор и локальная валидация ответа.
 * Успешного /api/tags недостаточно, чтобы считать Structured Outputs рабочими.
 * Вызывается только по явному нажатию кнопки «Проверить подключение».
 */
export async function testOllamaConnection(
  rawBaseUrl: string,
  model: string,
  signal?: AbortSignal
): Promise<ConnectionTestResult> {
  const baseUrl = requireBaseUrl(rawBaseUrl);
  const started = performance.now();

  const installed = (await listOllamaModels(baseUrl, signal)).map((item) => item.name);
  if (installed.length === 0) {
    throw ollamaError(
      "model_unavailable",
      "Ollama запущена, но ни одной модели не установлено. Скачайте модель самостоятельно, например командой «ollama pull qwen3.5:4b», и нажмите «Обновить список моделей».",
      { technical: "/api/tags: пустой список" }
    );
  }
  if (!model.trim()) {
    throw ollamaError(
      "model_unavailable",
      "Модель Ollama не выбрана. Выберите установленную модель в списке.",
      { technical: "модель не выбрана" }
    );
  }
  if (!isOllamaModelInstalled(installed, model)) {
    throw ollamaError(
      "model_unavailable",
      `Модель «${model}» не установлена в Ollama (возможно, она была удалена). Нажмите «Обновить список моделей» и выберите одну из установленных. Dispatch не скачивает модели автоматически.`,
      { technical: `не найдена среди ${installed.length} уст. моделей` }
    );
  }

  const data = await postChat({
    baseUrl,
    model,
    messages: [{ role: "user", content: buildOllamaTestMessage() }],
    timeoutMs: TEST_TIMEOUT_MS,
    signal,
  });
  const extracted = extractChatContent(data);
  try {
    validatePostPayload(parseJsonObjectText(extracted.text, "ollama"), "short", "ollama");
  } catch (error) {
    structuredMessageForUnreadable(error);
  }

  return {
    provider: "ollama",
    model: extracted.resolvedModel || model,
    latencyMs: Math.round(performance.now() - started),
    usage: extracted.usage,
    structuredMode: "json_schema",
    installedModels: installed,
  };
}

/* ------------------------------------------------------------------ */
/* Генерация поста                                                     */
/* ------------------------------------------------------------------ */

export async function generateOllamaPost(
  format: DraftFormat,
  options: { baseUrl: string; model: string; article: Article; signal?: AbortSignal }
): Promise<GeneratePostResult> {
  const { article, signal } = options;
  const model = (options.model || "").trim();

  if (!model) {
    throw ollamaError(
      "model_unavailable",
      "Модель Ollama не выбрана. Откройте «Настройки» → Ollama (Local), обновите список моделей и выберите установленную модель."
    );
  }
  const baseUrl = requireBaseUrl(options.baseUrl);

  const insufficient = checkSourceSufficiency(article, format, "ollama", model);
  if (insufficient) return insufficient;

  const bodyLength = Array.from((article.contentText || article.excerpt || "").trim()).length;
  const bodyTruncated = bodyLength > OLLAMA_MAX_BODY_CHARS;

  const started = performance.now();
  let lastError: AIProviderError | null = null;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const data = await postChat({
        baseUrl,
        model,
        messages: [
          { role: "system", content: buildEditorialSystemPrompt(format) },
          {
            role: "user",
            content: buildEditorialUserPrompt(article, format, attempt > 0, OLLAMA_MAX_BODY_CHARS),
          },
        ],
        timeoutMs: CHAT_TIMEOUT_MS,
        signal,
      });
      const extracted = extractChatContent(data);
      const validated = validatePostPayload(
        parseJsonObjectText(extracted.text, "ollama"),
        format,
        "ollama"
      );

      const extraWarnings: string[] = [];
      if (bodyTruncated) {
        extraWarnings.push(
          `Статья длинная (${bodyLength} симв.): в локальную модель передано только первые ${OLLAMA_MAX_BODY_CHARS} симв. (окно контекста ${OLLAMA_GENERATION_OPTIONS.num_ctx} токенов). Часть исходного материала могла быть недоступна модели, проверьте, что в тексте не пропущены важные факты из конца статьи.`
        );
      }
      // Если запрос занял почти всё окно контекста, Ollama могла отбросить начало запроса (редакционные правила).
      if (
        typeof extracted.usage.inputTokens === "number" &&
        extracted.usage.inputTokens >= OLLAMA_GENERATION_OPTIONS.num_ctx - 64
      ) {
        extraWarnings.push(
          "Запрос почти полностью заполнил окно контекста модели: часть инструкций или статьи могла быть отброшена. Внимательно проверьте текст на соответствие редакционным правилам и фактам."
        );
      }
      const warnings = [...extraWarnings, ...validated.warnings].slice(0, 8);

      return {
        ...validated,
        // Часть статьи не была передана модели — публикацию нужно проверить перед использованием.
        status: bodyTruncated && validated.status === "ok" ? "needs_review" : validated.status,
        warnings,
        provider: "ollama",
        format,
        model: extracted.resolvedModel || model,
        latencyMs: Math.round(performance.now() - started),
        usage: extracted.usage,
        structuredMode: "json_schema",
      };
    } catch (error) {
      if (!(error instanceof AIProviderError)) throw error;
      lastError = error;
      // Один контролируемый повтор — только если ответ не прошёл разбор/валидацию.
      // Лимит генерации, сетевые ошибки и отмена не повторяются.
      if (error.kind !== "invalid_response" || attempt > 0 || signal?.aborted) throw error;
    }
  }

  throw (
    lastError ||
    ollamaError("unknown", "Не удалось выполнить генерацию через Ollama. Попробуйте позже.", {
      retryable: true,
    })
  );
}
