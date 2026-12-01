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

function runProvider(format: DraftFormat, options: DispatchedGenerateOptions): Promise<GeneratePostResult> {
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

async function dispatchSinglePost(
  format: DraftFormat,
  options: DispatchedGenerateOptions
): Promise<GeneratePostResult> {
  try {
    return await runProvider(format, options);
  } catch (error) {
    // Gemini и Ollama сами повторяют запрос при невалидном ответе. Groq возвращает ошибку сразу,
    // поэтому нарушение редакционных правил (например, точка с запятой) получает один повтор здесь.
    // Текст ответа при этом не правится: возвращается только повторная генерация либо понятная ошибка.
    if (
      options.provider === "groq" &&
      error instanceof AIProviderError &&
      error.errorCode === "editorial_rule" &&
      !options.signal?.aborted
    ) {
      return runProvider(format, options);
    }
    throw error;
  }
}

/**
 * Генерирует короткую новостную публикацию в стиле Telegram-канала СМИ (главное событие и самые
 * важные подробности, 1–2 небольших абзаца) через выбранного пользователем провайдера
 * (Google Gemini, Groq или локальную Ollama). Редакционные правила едины для всех провайдеров.
 * Никакого автоматического переключения между провайдерами и никакой автоматической отправки нет.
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
 * Генерирует расширенную новостную публикацию (2–4 абзаца, больше конкретики из статьи)
 * через выбранного пользователем провайдера (Google Gemini, Groq или локальную Ollama).
 * Это самостоятельная публикация, а не растянутая короткая версия.
 */
export function generateLongPost(
  options: DispatchedGenerateOptions
): Promise<GeneratePostResult> {
  return dispatchSinglePost("long", {
    ...options,
    model: options.provider === "gemini" ? GEMINI_MODEL : options.model,
  });
}
