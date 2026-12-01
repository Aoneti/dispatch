import type { AIProvider, Article, DraftFormat } from "./types";
import { GEMINI_MODEL } from "./types";
import type { ConnectionTestResult, GeneratePostResult } from "./editorial";
import { AIProviderError, errorKindBadgeLabel } from "./editorial";
import { generateGeminiPost, isGeminiConfigured, testGeminiConnection } from "./gemini";
import { generateGroqPost, isGroqConfigured, testGroqConnection } from "./groq";
import { generateOllamaPost, isOllamaAbort, testOllamaConnection } from "./ollama";

export { AIProviderError, errorKindBadgeLabel, isOllamaAbort };
export type {
  AIErrorKind,
  ConnectionTestResult,
  GeneratePostResult,
  StructuredOutputMode,
  TokenUsage,
} from "./editorial";

export interface DispatchedGenerateOptions {
  provider: AIProvider;
  apiKey: string;
  model: string;
  article: Article;
  /** Адрес локального сервера (используется только провайдером Ollama). */
  baseUrl?: string;
  /** Сигнал отмены (поддерживается локальным провайдером Ollama). */
  signal?: AbortSignal;
}

export function isProviderKeyConfigured(provider: AIProvider, key: string): boolean {
  // Ollama работает локально и не использует API-ключ.
  if (provider === "ollama") return true;
  return provider === "groq" ? isGroqConfigured(key) : isGeminiConfigured(key);
}

/**
 * Проверка подключения к выбранному провайдеру.
 * Выполняется только по явному нажатию пользователем кнопки «Проверить подключение».
 */
export function testProviderConnection(options: {
  provider: AIProvider;
  apiKey: string;
  model: string;
  baseUrl?: string;
  signal?: AbortSignal;
}): Promise<ConnectionTestResult> {
  if (options.provider === "ollama") {
    return testOllamaConnection(options.baseUrl || "", options.model, options.signal);
  }
  if (options.provider === "groq") {
    return testGroqConnection(options.apiKey, options.model);
  }
  return testGeminiConnection(options.apiKey);
}

function dispatchSinglePost(
  format: DraftFormat,
  options: DispatchedGenerateOptions
): Promise<GeneratePostResult> {
  if (options.provider === "ollama") {
    return generateOllamaPost(format, {
      baseUrl: options.baseUrl || "",
      model: options.model,
      article: options.article,
      signal: options.signal,
    });
  }
  if (options.provider === "groq") {
    return generateGroqPost(format, {
      apiKey: options.apiKey,
      model: options.model,
      article: options.article,
    });
  }
  return generateGeminiPost(format, {
    apiKey: options.apiKey,
    article: options.article,
  });
}

/**
 * Генерирует исключительно короткий пост для X (1–2 предложения, ~200–280 символов)
 * через выбранного пользователем провайдера (Google Gemini, Groq или локальную Ollama).
 * Никакого автоматического переключения между провайдерами нет.
 */
export function generateShortPost(
  options: DispatchedGenerateOptions
): Promise<GeneratePostResult> {
  return dispatchSinglePost("short", {
    ...options,
    model: options.provider === "gemini" ? GEMINI_MODEL : options.model,
  });
}

/**
 * Генерирует исключительно расширенный пост для X (3–5 предложений, ~450–550 символов)
 * через выбранного пользователем провайдера (Google Gemini, Groq или локальную Ollama).
 * Никакого автоматического переключения между провайдерами нет.
 */
export function generateLongPost(
  options: DispatchedGenerateOptions
): Promise<GeneratePostResult> {
  return dispatchSinglePost("long", {
    ...options,
    model: options.provider === "gemini" ? GEMINI_MODEL : options.model,
  });
}
