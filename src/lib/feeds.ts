import type { Article, ParsedFeed, ParsedFeedItem, Source } from "./types";
import { FEED_FETCH_MAX_ITEMS, FEED_OLDER_PAGES_LIMIT } from "./types";
import { charCount, normalizeText, normalizeUrl, sanitizeHtml, stripHtml } from "./utils";

/** Общий лимит времени на одну попытку: ответ сервера + чтение тела + разбор XML. */
const FEED_TIMEOUT_MS = 18_000;
/** Защита от аномально больших лент: тело читается потоком и обрывается при превышении. */
const FEED_MAX_BYTES = 12 * 1024 * 1024;
/** Одна автоматическая повторная попытка при кратковременном сбое. */
const FEED_MAX_ATTEMPTS = 2;
/** Дольше этого срока Retry-After автоматически не ждём — сохраняем паузу в источнике. */
const FEED_RETRY_WAIT_CAP_MS = 4_000;
/** Верхняя граница Retry-After, которую мы вообще готовы запомнить. */
const FEED_RETRY_AFTER_MAX_MS = 24 * 3_600_000;

export type FeedErrorCode =
  | "invalid_url"
  | "unsupported_format"
  | "network"
  | "http"
  | "empty"
  | "permission"
  | "timeout"
  | "cancelled"
  | "too_large";

interface FeedErrorExtra {
  status?: number;
  /** Временный сбой: источник может восстановиться сам, имеет смысл повторить позже. */
  transient?: boolean;
  /** Сколько сервер просил подождать (Retry-After), мс. */
  retryAfterMs?: number;
  /** Диагностика для вкладки «Источники». */
  details?: string;
}

export class FeedError extends Error {
  code: FeedErrorCode;
  status?: number;
  transient: boolean;
  retryAfterMs?: number;
  details?: string;
  constructor(code: FeedErrorCode, message: string, extra: FeedErrorExtra = {}) {
    super(message);
    this.name = "FeedError";
    this.code = code;
    this.status = extra.status;
    this.transient = extra.transient ?? false;
    this.retryAfterMs = extra.retryAfterMs;
    this.details = extra.details;
  }
}

interface FetchFeedOptions {
  etag?: string;
  lastModified?: string;
  /** Внешняя отмена: прерывает и запрос, и чтение тела, и разбор. */
  signal?: AbortSignal;
}

interface FetchXmlResult {
  xml: string;
  finalUrl: string;
  etag?: string;
  lastModified?: string;
  notModified?: boolean;
  details?: string;
}

/**
 * Единый дедлайн для всей загрузки ленты. Один AbortController связывает fetch, чтение тела
 * и проверки во время разбора XML, поэтому медленный или зависший ответ не заблокирует синхронизацию.
 */
export interface Deadline {
  signal: AbortSignal;
  stage: string;
  abortError(): FeedError;
  check(): void;
  dispose(): void;
}

function createDeadline(timeoutMs: number, external?: AbortSignal): Deadline {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onExternalAbort = () => controller.abort();
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener("abort", onExternalAbort, { once: true });
  }
  const deadline: Deadline = {
    signal: controller.signal,
    stage: "ожидание ответа сервера",
    abortError() {
      if (timedOut) {
        return new FeedError(
          "timeout",
          `Истекло время ожидания (${Math.round(timeoutMs / 1000)} с): сервер ленты отвечает слишком медленно. Попробуйте обновить позже.`,
          { transient: true, details: `Тайм-аут на этапе: ${deadline.stage}` }
        );
      }
      return new FeedError("cancelled", "Загрузка ленты отменена.", {
        details: `Отмена на этапе: ${deadline.stage}`,
      });
    },
    check() {
      if (controller.signal.aborted) throw deadline.abortError();
    },
    dispose() {
      clearTimeout(timer);
      external?.removeEventListener("abort", onExternalAbort);
    },
  };
  return deadline;
}

/** Ожидает промис, но немедленно отклоняется при срабатывании дедлайна. */
function raceDeadline<T>(promise: Promise<T>, deadline: Deadline): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(deadline.abortError());
    if (deadline.signal.aborted) {
      onAbort();
      return;
    }
    deadline.signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        deadline.signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        deadline.signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value.trim());
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, FEED_RETRY_AFTER_MAX_MS);
  }
  const date = Date.parse(value);
  if (Number.isFinite(date)) {
    return Math.min(Math.max(0, date - Date.now()), FEED_RETRY_AFTER_MAX_MS);
  }
  return undefined;
}

function describeRetryAfter(ms: number | undefined) {
  if (ms === undefined) return "";
  if (ms < 90_000) return ` Сервер просит повторить через ${Math.max(1, Math.round(ms / 1000))} с.`;
  if (ms < 5_400_000) return ` Сервер просит повторить через ${Math.round(ms / 60_000)} мин.`;
  return ` Сервер просит повторить через ${Math.round(ms / 3_600_000)} ч.`;
}

function httpError(response: Response, url: string): FeedError {
  const status = response.status;
  const details = [
    `HTTP ${status}${response.statusText ? ` ${response.statusText}` : ""}`,
    response.headers.get("content-type") || "тип содержимого не указан",
    response.url || url,
  ].join(" · ");
  const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
  if (status === 404 || status === 410) {
    return new FeedError(
      "http",
      status === 404
        ? "Лента не найдена (HTTP 404). Проверьте правильность адреса."
        : "Лента удалена издателем (HTTP 410). Проверьте адрес или удалите источник.",
      { status, details }
    );
  }
  if (status === 401 || status === 403) {
    return new FeedError(
      "http",
      `Сервер отклонил запрос (HTTP ${status}). Возможно, доступ к ленте ограничен, нужна авторизация или сайт блокирует автоматические запросы.`,
      { status, details }
    );
  }
  if (status === 429) {
    return new FeedError(
      "http",
      `Сервер временно ограничил частоту запросов (HTTP 429).${describeRetryAfter(retryAfterMs)} Лента будет обновлена позже автоматически.`,
      { status, transient: true, retryAfterMs, details }
    );
  }
  if (status === 500 || status === 502 || status === 503 || status === 504) {
    return new FeedError(
      "http",
      `Сервер ленты временно недоступен (HTTP ${status}).${describeRetryAfter(retryAfterMs)} Ранее загруженные публикации сохранены.`,
      { status, transient: true, retryAfterMs, details }
    );
  }
  return new FeedError("http", `Сервер вернул ошибку HTTP ${status}.`, { status, details });
}

function pickCharset(response: Response, head: Uint8Array): string {
  const fromHeader = /charset\s*=\s*["']?([\w-]+)/i.exec(response.headers.get("content-type") || "")?.[1];
  if (fromHeader) return fromHeader;
  let ascii = "";
  const len = Math.min(head.length, 256);
  for (let i = 0; i < len; i += 1) ascii += String.fromCharCode(head[i]);
  return /<\?xml[^>]*encoding\s*=\s*["']([\w-]+)["']/i.exec(ascii)?.[1] || "utf-8";
}

function decodeBody(bytes: Uint8Array, response: Response): string {
  const charset = pickCharset(response, bytes);
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

function tooLargeError(): FeedError {
  return new FeedError(
    "too_large",
    `Лента слишком большая (больше ${Math.round(FEED_MAX_BYTES / 1_048_576)} МБ). Используйте облегчённый вариант RSS-ленты.`
  );
}

/** Читает тело ответа потоком под общим дедлайном и с ограничением размера. */
async function readBodyText(response: Response, deadline: Deadline): Promise<string> {
  deadline.stage = "чтение данных ленты";
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > FEED_MAX_BYTES) throw tooLargeError();

  if (!response.body) {
    const text = await raceDeadline(response.text(), deadline);
    if (text.length > FEED_MAX_BYTES) throw tooLargeError();
    return text;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const cancelReader = () => {
    void reader.cancel().catch(() => undefined);
  };
  deadline.signal.addEventListener("abort", cancelReader, { once: true });
  try {
    for (;;) {
      const { done, value } = await raceDeadline(reader.read(), deadline);
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > FEED_MAX_BYTES) {
        cancelReader();
        throw tooLargeError();
      }
      chunks.push(value);
    }
  } finally {
    deadline.signal.removeEventListener("abort", cancelReader);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return decodeBody(bytes, response);
}

function discardBody(response: Response) {
  try {
    void response.body?.cancel().catch(() => undefined);
  } catch {
    // Тело уже недоступно — ничего освобождать не нужно.
  }
}

/** Одна попытка: запрос → чтение тела. Разбор XML выполняется вызывающим кодом под тем же дедлайном. */
async function fetchFeedAttempt(url: string, options: FetchFeedOptions, deadline: Deadline): Promise<FetchXmlResult> {
  const headers: Record<string, string> = {
    Accept: "application/rss+xml, application/atom+xml, application/xml, text/xml, */*",
  };
  if (options.etag) headers["If-None-Match"] = options.etag;
  if (options.lastModified) headers["If-Modified-Since"] = options.lastModified;

  deadline.stage = "ожидание ответа сервера";
  let response: Response;
  try {
    response = await fetch(url, {
      headers,
      credentials: "omit",
      redirect: "follow",
      signal: deadline.signal,
    });
  } catch (error) {
    if (deadline.signal.aborted) throw deadline.abortError();
    throw new FeedError(
      "network",
      "Не удалось подключиться к серверу ленты. Проверьте интернет-соединение, адрес ленты и выданное разрешение на доступ к этому сайту.",
      { transient: true, details: `Сетевая ошибка: ${error instanceof Error ? error.message : String(error)}` }
    );
  }

  const finalUrl = response.url || url;
  if (response.status === 304) {
    discardBody(response);
    return { xml: "", finalUrl, notModified: true };
  }
  if (!response.ok) {
    const error = httpError(response, url);
    discardBody(response);
    throw error;
  }

  const xml = await readBodyText(response, deadline);
  const details = [`HTTP ${response.status}`, response.headers.get("content-type") || "тип не указан", finalUrl].join(" · ");
  if (!xml.trim()) {
    throw new FeedError("empty", "Сервер вернул пустой ответ вместо XML-ленты.", { transient: true, details });
  }
  return {
    xml,
    finalUrl,
    etag: response.headers.get("etag") || undefined,
    lastModified: response.headers.get("last-modified") || undefined,
    details,
  };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new FeedError("cancelled", "Загрузка ленты отменена."));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new FeedError("cancelled", "Загрузка ленты отменена."));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

interface LoadedFeed {
  notModified: boolean;
  feed?: ParsedFeed;
  finalUrl: string;
  etag?: string;
  lastModified?: string;
}

/**
 * Загружает и разбирает RSS/Atom-ленту напрямую, без сторонних CORS-прокси.
 * Доступ к домену в расширении выдаётся через optional_host_permissions.
 * Тайм-аут и отмена действуют на всю попытку целиком. Кратковременные сбои (сеть, 502/503/504, 429
 * с короткой паузой) повторяются автоматически один раз.
 */
async function loadFeed(rawUrl: string, options: FetchFeedOptions = {}): Promise<LoadedFeed> {
  const url = normalizeUrl(rawUrl);
  if (!url) {
    throw new FeedError("invalid_url", "Укажите корректный адрес ленты (http:// или https://).");
  }

  for (let attempt = 1; ; attempt += 1) {
    const deadline = createDeadline(FEED_TIMEOUT_MS, options.signal);
    try {
      const result = await fetchFeedAttempt(url, options, deadline);
      if (result.notModified) {
        return { notModified: true, finalUrl: result.finalUrl };
      }
      deadline.stage = "обработка XML";
      deadline.check();
      const feed = parseFeedXml(result.xml, url, deadline);
      deadline.check();
      return {
        notModified: false,
        feed,
        finalUrl: result.finalUrl,
        etag: result.etag,
        lastModified: result.lastModified,
      };
    } catch (error) {
      let feedError: FeedError;
      if (error instanceof FeedError) {
        feedError = error;
      } else if (deadline.signal.aborted) {
        feedError = deadline.abortError();
      } else {
        feedError = new FeedError("unsupported_format", "Не удалось обработать ответ сервера как RSS или Atom.", {
          details: error instanceof Error ? error.message : String(error),
        });
      }

      const waitMs = feedError.retryAfterMs ?? 1_500;
      const canRetryNow =
        feedError.transient &&
        feedError.code !== "timeout" &&
        attempt < FEED_MAX_ATTEMPTS &&
        waitMs <= FEED_RETRY_WAIT_CAP_MS &&
        !options.signal?.aborted;
      if (!canRetryNow) throw feedError;
      deadline.dispose();
      await sleep(waitMs, options.signal);
    } finally {
      deadline.dispose();
    }
  }
}

function childText(parent: Element, names: string[]): string {
  for (const name of names) {
    const target = name.toLowerCase();
    const direct = Array.from(parent.children).find((child) => child.tagName.toLowerCase() === target);
    const descendant = Array.from(parent.getElementsByTagName("*")).find(
      (child) => child.tagName.toLowerCase() === target
    );
    const el = direct || descendant;
    if (el) {
      const text = normalizeText(el.textContent || "");
      if (text) return text;
    }
  }
  return "";
}

function atomLink(entry: Element, baseUrl: string): string {
  const links = Array.from(entry.querySelectorAll("link"));
  const alternate =
    links.find((link) => (link.getAttribute("rel") || "alternate") === "alternate") || links[0];
  const href = alternate?.getAttribute("href")?.trim() || childText(entry, ["id"]);
  if (!href) return "";
  try {
    return new URL(href, baseUrl).toString();
  } catch {
    return href;
  }
}

/** Возвращает null, если даты нет или она не распознана: искусственную дату мы не подставляем. */
function parseItemDate(value: string): number | null {
  if (!value) return null;
  const parsed = Date.parse(value.trim());
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function resolveUrl(value: string, baseUrl: string): string {
  if (!value) return "";
  try {
    return new URL(value, baseUrl).toString();
  } catch {
    return value;
  }
}

/**
 * Находит ссылку на следующую более старую страницу ленты (RFC 5005).
 * Для RSS 2.0 ищет atom:link rel="next" или rel="prev-archive".
 * Для Atom ищет <link rel="next"> или rel="prev-archive".
 */
function findOlderPageLink(doc: Document, baseUrl: string): string | null {
  const links = Array.from(doc.querySelectorAll("link"));
  for (const link of links) {
    const rel = (link.getAttribute("rel") || "").trim().toLowerCase();
    if (rel === "next" || rel === "prev-archive") {
      const href = link.getAttribute("href")?.trim();
      if (href) {
        const resolved = resolveUrl(href, baseUrl);
        if (resolved && normalizeUrl(resolved)) return resolved;
      }
    }
  }
  return null;
}

function cleanTitle(value: string, fallback: string) {
  return normalizeText(value) || fallback;
}

function contentFromItem(item: Element, isAtom: boolean) {
  const raw = isAtom
    ? childText(item, ["content", "summary"])
    : childText(item, ["content:encoded", "encoded", "description", "summary"]);
  const html = sanitizeHtml(raw);
  const text = stripHtml(html);
  return { html, text };
}

function normalizeItem(item: ParsedFeedItem): ParsedFeedItem {
  const text = stripHtml(item.contentHtml);
  return {
    ...item,
    title: normalizeText(item.title).slice(0, 260) || "Без заголовка",
    excerpt: normalizeText(item.excerpt || text).slice(0, 400),
    contentHtml: item.contentHtml,
    contentText: text,
  };
}

export function parseFeedXml(xml: string, fallbackUrl: string, deadline?: Deadline): ParsedFeed {
  deadline?.check();
  if (/^\s*(?:<!doctype\s+html|<html[\s>])/i.test(xml.slice(0, 400))) {
    throw new FeedError(
      "unsupported_format",
      "Сервер вернул HTML-страницу вместо ленты. Проверьте, что адрес ведёт прямо на RSS или Atom, и что сайт не требует подтверждения «я не робот».",
      { details: "Ответ начинается с HTML-разметки" }
    );
  }
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  deadline?.check();
  if (doc.querySelector("parsererror")) {
    throw new FeedError("unsupported_format", "По этому адресу получен некорректный XML. Нужна прямая ссылка на RSS или Atom-ленту.");
  }
  const root = doc.documentElement;
  const rootName = root?.tagName?.toLowerCase() ?? "";
  const isAtom = rootName === "feed";
  const isRss = rootName === "rss" || rootName === "rdf:rdf";
  if (!isAtom && !isRss) {
    throw new FeedError(
      "unsupported_format",
      "Формат не поддерживается: ожидается RSS 2.0 или Atom. Укажите прямую ссылку на XML-ленту, а не на главную страницу сайта."
    );
  }

  const channel = isAtom ? root : doc.querySelector("channel") || root;
  const title = cleanTitle(childText(channel, ["title"]), "Без названия");
  const description = childText(channel, ["description", "subtitle"]);
  let siteUrl = isAtom
    ? Array.from(root.querySelectorAll("link"))
        .find((link) => (link.getAttribute("rel") || "alternate") === "alternate")
        ?.getAttribute("href") || fallbackUrl
    : childText(channel, ["link"]) || fallbackUrl;

  const rawItems = isAtom
    ? Array.from(root.querySelectorAll("entry"))
    : Array.from(doc.querySelectorAll("item")).length
      ? Array.from(doc.querySelectorAll("item"))
      : Array.from(doc.querySelectorAll("item, entry"));

  const items: ParsedFeedItem[] = [];
  for (let index = 0; index < rawItems.length; index += 1) {
    if (index % 25 === 0) deadline?.check();
    const item = rawItems[index];
    const itemTitle = childText(item, ["title"]);
    const link = isAtom
      ? atomLink(item, fallbackUrl)
      : childText(item, ["link", "guid"]) || item.getAttribute("about") || "";
    const guid = isAtom
      ? childText(item, ["id"]) || link
      : childText(item, ["guid", "id"]) || link;
    const dateValue = childText(item, ["pubdate", "published", "updated", "dc:date", "date"]);
    const author =
      childText(item, ["dc:creator", "creator"]) ||
      (item.querySelector("author name")?.textContent || "").trim() ||
      childText(item, ["author"]) ||
      "";
    const content = contentFromItem(item, isAtom);
    const rawDesc = stripHtml(childText(item, ["summary", "description"]));
    if (!itemTitle && !link) continue;
    const canonicalLink = normalizeUrl(resolveUrl(link, fallbackUrl)) || normalizeUrl(fallbackUrl);
    if (!canonicalLink) continue;
    // Дату не выдумываем: если её нет или она не распознана, это фиксируется явным признаком.
    const parsedDate = parseItemDate(dateValue);
    items.push(
      normalizeItem({
        title: cleanTitle(itemTitle, "Без заголовка"),
        link: canonicalLink,
        guid: guid || canonicalLink,
        publishedAt: parsedDate ?? 0,
        ...(parsedDate === null ? { publishedAtUnknown: true } : {}),
        author,
        excerpt: normalizeText(rawDesc || content.text).slice(0, 400),
        contentHtml: content.html,
        contentText: content.text,
      })
    );
  }

  if (items.length === 0) {
    throw new FeedError("empty", "Лента распознана, но не содержит ни одной публикации.");
  }

  try {
    siteUrl = new URL(siteUrl).toString();
  } catch {
    siteUrl = fallbackUrl;
  }

  const nextOlderPage = findOlderPageLink(doc, fallbackUrl);

  return {
    title,
    siteUrl,
    description,
    items,
    format: isAtom ? "atom" : "rss",
    totalItems: items.length,
    nextOlderPage,
  };
}

export async function loadFeedPreview(url: string, signal?: AbortSignal) {
  const loaded = await loadFeed(url, { signal });
  if (!loaded.feed) {
    throw new FeedError("empty", "Сервер не вернул содержимое ленты.");
  }
  return { ...loaded.feed, etag: loaded.etag, lastModified: loaded.lastModified };
}

export function canonicalizeUrl(raw: string) {
  const normalized = normalizeUrl(raw);
  if (!normalized) return raw;
  try {
    const url = new URL(normalized);
    url.hash = "";
    const tracking = [
      "utm_source",
      "utm_medium",
      "utm_campaign",
      "utm_term",
      "utm_content",
      "fbclid",
      "gclid",
      "yclid",
      "from",
    ];
    tracking.forEach((key) => url.searchParams.delete(key));
    return url.toString().replace(/\/$/, "");
  } catch {
    return normalized;
  }
}

export function fingerprint(title: string, content: string) {
  const basis = normalizeText(`${title} ${content}`)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .slice(0, 1_500);
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < basis.length; i += 1) {
    const char = basis.charCodeAt(i);
    h1 = Math.imul(h1 ^ char, 2654435761);
    h2 = Math.imul(h2 ^ char, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h2 = Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  return `${(h1 >>> 0).toString(36)}${(h2 >>> 0).toString(36)}`;
}

export function articleDedupeKeys(article: Pick<Article, "guid" | "url" | "title" | "contentText">) {
  const keys = [`url:${canonicalizeUrl(article.url)}`];
  if (article.guid) keys.push(`guid:${article.guid}`);
  keys.push(`hash:${fingerprint(article.title, article.contentText.slice(0, 800))}`);
  return keys;
}

export function feedItemToArticle(
  item: ParsedFeedItem,
  source: Source,
  feedOrder = 0,
  fetchedAt = Date.now()
): Article {
  const canonical = canonicalizeUrl(item.link);
  const contentText = item.contentText || stripHtml(item.contentHtml);
  const count = charCount(contentText);
  const extraction = count >= 550 ? "full" : count >= 180 ? "partial" : "insufficient";
  const dateUnknown = item.publishedAtUnknown === true || !(item.publishedAt > 0);
  return {
    id: `art_${fingerprint(source.id, item.guid || canonical).slice(0, 12)}`,
    sourceId: source.id,
    sourceName: source.name,
    title: item.title,
    url: canonical,
    guid: item.guid || canonical,
    author: item.author || "",
    publishedAt: dateUnknown ? 0 : item.publishedAt,
    fetchedAt,
    excerpt: item.excerpt || contentText.slice(0, 320),
    contentHtml: item.contentHtml,
    contentText,
    extraction,
    extractionNote:
      extraction === "full"
        ? undefined
        : "В RSS передан только краткий фрагмент. Нажмите «Извлечь полный текст», чтобы загрузить статью с сайта.",
    charCount: count,
    readAt: null,
    savedAt: null,
    feedOrder,
    ...(dateUnknown ? { publishedAtUnknown: true } : {}),
  };
}

/** Карта «ключ дубликата → источник уже сохранённой публикации». */
function buildKeyOwners(existingArticles: Article[]) {
  const owners = new Map<string, string>();
  for (const article of existingArticles) {
    for (const key of articleDedupeKeys(article)) {
      if (!owners.has(key)) owners.set(key, article.sourceId);
    }
  }
  return owners;
}

export interface SyncFeedResult {
  articles: Article[];
  feedTitle?: string;
  notModified: boolean;
  total: number;
  etag?: string;
  lastModified?: string;
  /**
   * string — на первой странице есть ссылка на старые публикации; null — ссылки нет (старое значение нужно очистить);
   * undefined — ответ 304 Not Modified, ранее сохранённое значение трогать нельзя.
   */
  nextOlderPage?: string | null;
  /** Сколько публикаций пропущено как дубли записей из других источников (исходные публикации остаются у первого источника). */
  crossDuplicates: number;
  diagnostics?: string;
}

export async function syncSourceFeed(
  source: Source,
  existingArticles: Article[],
  signal?: AbortSignal
): Promise<SyncFeedResult> {
  // Условные заголовки только если у источника есть загруженные статьи: иначе 304 оставил бы его пустым.
  const hasOwnArticles = existingArticles.some((article) => article.sourceId === source.id);
  const loaded = await loadFeed(source.url, {
    etag: hasOwnArticles ? source.etag : undefined,
    lastModified: hasOwnArticles ? source.lastModified : undefined,
    signal,
  });
  if (loaded.notModified || !loaded.feed) {
    return {
      articles: [],
      notModified: true,
      total: 0,
      nextOlderPage: undefined,
      crossDuplicates: 0,
    };
  }
  const feed = loaded.feed;
  const owners = buildKeyOwners(existingArticles);
  const fetchedAt = Date.now();
  const added: Article[] = [];
  let crossDuplicates = 0;
  for (let i = 0; i < feed.items.length; i += 1) {
    if (i >= FEED_FETCH_MAX_ITEMS) break;
    const item = feed.items[i];
    const article = feedItemToArticle(item, source, i, fetchedAt);
    const keys = articleDedupeKeys(article);
    const ownerKey = keys.find((key) => owners.has(key));
    if (ownerKey) {
      if (owners.get(ownerKey) !== source.id) crossDuplicates += 1;
      continue;
    }
    keys.forEach((key) => owners.set(key, source.id));
    added.push(article);
  }
  return {
    articles: added,
    feedTitle: feed.title,
    notModified: false,
    total: feed.totalItems,
    etag: loaded.etag,
    lastModified: loaded.lastModified,
    nextOlderPage: feed.nextOlderPage,
    crossDuplicates,
  };
}

export interface OlderPagesResult {
  articles: Article[];
  pagesFetched: number;
  /** Курсор для следующего запроса. null — старых страниц больше нет. */
  nextOlderPage: string | null;
  finished: boolean;
  /** Ошибка, прервавшая загрузку после того, как часть страниц уже получена (курсор указывает на проблемную страницу). */
  partialError?: FeedError;
}

/**
 * Загружает более старые страницы ленты, если издатель сообщает о пагинации (RFC 5005).
 * Защищается от повторов и циклических ссылок. Курсор сдвигается только после успешной загрузки страницы,
 * поэтому сбой не теряет ссылку на архив.
 */
export async function syncOlderPages(
  source: Source,
  existingArticles: Article[],
  visitedUrls: Set<string>,
  signal?: AbortSignal
): Promise<OlderPagesResult> {
  const added: Article[] = [];
  let cursor: string | null = source.nextOlderPage || null;
  let pagesFetched = 0;
  let partialError: FeedError | undefined;
  const owners = buildKeyOwners(existingArticles);
  const fetchedAt = Date.now();

  while (cursor && pagesFetched < FEED_OLDER_PAGES_LIMIT) {
    if (visitedUrls.has(cursor)) {
      cursor = null; // Циклическая ссылка: дальше идти некуда.
      break;
    }

    let feed: ParsedFeed | undefined;
    try {
      const loaded = await loadFeed(cursor, { signal });
      feed = loaded.feed;
      if (!feed) throw new FeedError("empty", "Страница архива не содержит публикаций.");
    } catch (error) {
      const feedError =
        error instanceof FeedError
          ? error
          : new FeedError("unsupported_format", "Не удалось обработать страницу архива.");
      if (pagesFetched === 0) throw feedError;
      partialError = feedError;
      break;
    }

    visitedUrls.add(cursor);
    for (let i = 0; i < feed.items.length; i += 1) {
      if (i >= FEED_FETCH_MAX_ITEMS) break;
      const item = feed.items[i];
      // Порядок внутри старых страниц продолжает нумерацию: старые публикации идут после уже загруженных.
      const article = feedItemToArticle(
        item,
        source,
        existingArticles.length + added.length + i,
        fetchedAt
      );
      const keys = articleDedupeKeys(article);
      if (keys.some((key) => owners.has(key))) continue;
      keys.forEach((key) => owners.set(key, source.id));
      added.push(article);
    }

    pagesFetched += 1;
    const next: string | null = feed.nextOlderPage;
    cursor = next && !visitedUrls.has(next) ? next : null;
  }

  return {
    articles: added,
    pagesFetched,
    nextOlderPage: cursor,
    finished: !cursor && !partialError,
    partialError,
  };
}

/**
 * Загружает исходную веб-страницу статьи напрямую без сторонних прокси.
 * Тайм-аут действует и на получение ответа, и на чтение тела.
 */
export async function fetchArticlePage(url: string, signal?: AbortSignal): Promise<string> {
  const normalized = normalizeUrl(url);
  if (!normalized) {
    throw new Error("Некорректный адрес статьи.");
  }
  const deadline = createDeadline(FEED_TIMEOUT_MS, signal);
  try {
    let response: Response;
    try {
      response = await fetch(normalized, {
        credentials: "omit",
        redirect: "follow",
        headers: { Accept: "text/html, application/xhtml+xml;q=0.9, */*;q=0.8" },
        signal: deadline.signal,
      });
    } catch {
      if (deadline.signal.aborted) throw new Error("Истекло время ожидания ответа от сайта статьи.");
      throw new Error(
        "Не удалось загрузить страницу статьи. Проверьте разрешение доступа к домену или откройте оригинал в браузере."
      );
    }
    if (!response.ok) {
      discardBody(response);
      if (response.status === 401 || response.status === 403) {
        throw new Error(`Сайт ограничил доступ к странице (HTTP ${response.status}). Сохранён доступный текст из RSS.`);
      }
      if (response.status === 404) {
        throw new Error("Страница статьи не найдена (HTTP 404). Сохранён текст из RSS.");
      }
      throw new Error(`Не удалось загрузить страницу (HTTP ${response.status}). Сохранён текст из RSS.`);
    }
    try {
      return await readBodyText(response, deadline);
    } catch (error) {
      if (deadline.signal.aborted) throw new Error("Истекло время ожидания при чтении страницы статьи.");
      if (error instanceof FeedError) throw new Error(error.message);
      throw error;
    }
  } finally {
    deadline.dispose();
  }
}

export async function runWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>
): Promise<Array<{ ok: true; value: R } | { ok: false; error: unknown }>> {
  const results: Array<{ ok: true; value: R } | { ok: false; error: unknown }> = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      try {
        results[index] = { ok: true, value: await worker(items[index]) };
      } catch (error) {
        results[index] = { ok: false, error };
      }
    }
  });
  await Promise.all(runners);
  return results;
}
