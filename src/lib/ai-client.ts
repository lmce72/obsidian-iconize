/**
 * 轻量 AI 客户端：通过 Obsidian 的 `requestUrl` 发送单次补全请求。
 * A small AI client that sends a single completion through Obsidian's `requestUrl`.
 *
 * 不引入任何 SDK：插件体积保持不变，且 `requestUrl` 天然绕过 CORS。
 * 同时支持 OpenAI 与 Anthropic 两种线上格式。
 *
 * No SDK is bundled, so the plugin stays small and `requestUrl` sidesteps CORS.
 * Both the OpenAI and Anthropic wire formats are supported.
 */

import { requestUrl } from 'obsidian';
import type { RequestUrlParam, RequestUrlResponse } from 'obsidian';

export type AiProvider = 'openai' | 'anthropic';

export interface AiConfig {
  /**
   * 固定协议；省略时自动探测。 / Fixed protocol; omit to auto-detect.
   *
   * 用户不选择协议：同一地址先按地址线索尝试，失败后换另一种。
   * Users never choose a protocol: the URL hints come first, then the other protocol.
   */
  provider?: AiProvider;
  apiUrl: string;
  apiKey: string;
  model: string;
}

/**
 * 本模块唯一的错误类型，调用方只需判断「AI 调用失败」。
 * The module's single error type, so callers can distinguish AI failures from bugs.
 *
 * 消息中永远不包含 API 密钥。
 * Messages never contain the API key.
 */
export class AiError extends Error {
  /** HTTP 状态；网络或解析失败时为空。 / HTTP status, absent for transport/parse failures. */
  readonly status?: number;
  /** 用户主动停止 / The user stopped the request. */
  readonly aborted: boolean;

  constructor(message: string, status?: number, aborted = false) {
    super(message);
    this.name = 'AiError';
    this.status = status;
    this.aborted = aborted;
  }
}

/** 停止请求产生的错误；界面据此显示“已停止”而不是失败。 / Stop marker for the UI. */
export function aiAbortedError(): AiError {
  return new AiError('已停止 / Stopped', undefined, true);
}

export function isAiAborted(error: unknown): boolean {
  return error instanceof AiError && error.aborted;
}

const DEFAULT_MAX_TOKENS = 1024;
const DEFAULT_TIMEOUT_MS = 60000;
/** 错误体只保留一小段，避免把整页 HTML 错误页塞给用户。 / Keep error bodies short instead of surfacing a full HTML page. */
const MAX_ERROR_BODY_CHARS = 300;
const HTTP_SCHEME_HINT =
  'API 链接必须是 http(s) 地址 / API URL must be http(s)';

/**
 * 把用户填写的地址归一化到具体端点。
 * Normalizes a user-entered base URL to the provider's endpoint.
 *
 * 容忍三种常见写法：裸域名、以 `/v1` 结尾的基地址、以及完整端点。
 * Tolerates three common shapes: a bare domain, a `/v1` base, and the full endpoint.
 */
export function resolveAiEndpoint(
  provider: AiProvider,
  apiUrl: string,
): string {
  const trimmed = apiUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AiError(HTTP_SCHEME_HINT);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AiError(HTTP_SCHEME_HINT);
  }

  // 两个协议的端点只差最后一段，故只有后缀不同。
  // The two providers differ only in the final segment, so only the suffixes vary.
  const endpointSuffix =
    provider === 'openai' ? '/chat/completions' : '/messages';
  const versionedSuffix =
    provider === 'openai' ? '/v1/chat/completions' : '/v1/messages';

  // 只改 pathname，保留查询串与锚点：Azure 等网关把版本参数放在查询串里。
  // Only the pathname changes; query and hash stay. Gateways such as Azure keep the
  // version parameter in the query string.
  const path = parsed.pathname.replace(/\/+$/, '');
  if (endsWithPath(path, endpointSuffix)) parsed.pathname = path;
  else if (endsWithPath(path, '/v1'))
    parsed.pathname = `${path}${endpointSuffix}`;
  else parsed.pathname = `${path}${versionedSuffix}`;
  return parsed.toString();
}

/** 忽略大小写的路径后缀判断 / Case-insensitive path suffix check. */
function endsWithPath(value: string, suffix: string): boolean {
  return value.toLowerCase().endsWith(suffix);
}

/**
 * 本次会话里成功的协议 / Protocol that worked in this session.
 *
 * 键包含地址和模型；只缓存协议名，不含密钥，跨库复用无隐私影响。
 * The key includes URL and model; only the protocol name is cached, never a secret.
 */
const providerCache = new Map<string, AiProvider>();
/** 模型列表成功的协议 / Protocol that worked for a model listing. */
const modelProviderCache = new Map<string, AiProvider>();

/** 仅用于测试与切换地址后清理缓存 / Test hook and reset when the endpoint changes. */
export function clearProviderCache(): void {
  providerCache.clear();
  modelProviderCache.clear();
}

/** 地址线索给出的首选协议 / Preferred protocol from URL hints. */
export function providerHints(apiUrl: string): AiProvider[] {
  const lower = apiUrl.trim().toLowerCase();
  if (lower.includes('/chat/completions')) return ['openai'];
  if (lower.includes('/messages')) return ['anthropic'];
  if (lower.includes('anthropic')) return ['anthropic', 'openai'];
  return ['openai', 'anthropic'];
}

function cacheKey(apiUrl: string, model: string): string {
  return `${apiUrl.trim().replace(/\/+$/, '').toLowerCase()}|${model.trim()}`;
}

/**
 * 从用户填写的地址推导模型列表端点 / Derives model-listing endpoints from a user URL.
 *
 * 基地址可能来自 OpenAI、Anthropic、DeepSeek 等；先试 `/v1/models`，再试 `/models`。
 * 完整对话端点会直接替换最后一段，避免拼出双重路径。
 *
 * A base URL can come from OpenAI, Anthropic, DeepSeek and others; try `/v1/models`
 * first, then `/models`. Full chat endpoints have their last segment replaced so no
 * doubled path is built.
 */
export function modelListUrls(apiUrl: string): string[] {
  const trimmed = apiUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AiError(HTTP_SCHEME_HINT);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AiError(HTTP_SCHEME_HINT);
  }

  const path = parsed.pathname.replace(/\/+$/, '');
  const candidates = new Set<string>();
  const add = (nextPath: string): void => {
    const url = new URL(parsed.toString());
    url.pathname = nextPath;
    candidates.add(url.toString());
  };

  if (endsWithPath(path, '/chat/completions')) {
    add(path.replace(/\/chat\/completions$/i, '/models'));
  } else if (endsWithPath(path, '/messages')) {
    add(path.replace(/\/messages$/i, '/models'));
  } else if (endsWithPath(path, '/models')) {
    add(path);
  } else if (endsWithPath(path, '/v1')) {
    add(`${path}/models`);
  } else {
    add(`${path}/v1/models`);
    add(`${path}/models`);
  }
  return [...candidates];
}

/** 模型元数据 / Model metadata. */
export interface AiModelInfo {
  id: string;
  label?: string;
}

/** 从模型列表响应中提取 id；同时兼容 data/models 数组。 / Extracts ids from data/models arrays. */
function parseModelList(text: string): AiModelInfo[] {
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new AiError('模型列表不是合法 JSON / Model list was not valid JSON');
  }

  let items: unknown[] = [];
  if (Array.isArray(payload)) items = payload;
  else if (isRecord(payload) && Array.isArray(payload.data))
    items = payload.data;
  else if (isRecord(payload) && Array.isArray(payload.models))
    items = payload.models;

  const models: AiModelInfo[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (typeof item === 'string' && item.trim()) {
      const id = item.trim();
      if (!seen.has(id)) {
        seen.add(id);
        models.push({ id });
      }
      continue;
    }
    if (!isRecord(item) || typeof item.id !== 'string' || !item.id.trim())
      continue;
    const id = item.id.trim();
    if (seen.has(id)) continue;
    seen.add(id);
    const rawLabel = item.display_name ?? item.name;
    const label =
      typeof rawLabel === 'string' && rawLabel.trim() && rawLabel.trim() !== id
        ? rawLabel.trim()
        : undefined;
    models.push(label ? { id, label } : { id });
  }
  return models.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * 从接口读取可用模型 / Lists available models from the configured endpoint.
 *
 * 与补全一样自动尝试 OpenAI / Anthropic 协议；总超时覆盖所有候选，不会因为多个地址
 * 成倍等待。失败时给出双方原因，绝不回显密钥。
 *
 * Like completion, tries both protocols automatically. One deadline covers every
 * candidate, so multiple URLs do not multiply the wait. Failures keep both causes and
 * never echo the key.
 */
export async function aiListModels(
  config: { apiUrl: string; apiKey: string; provider?: AiProvider },
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<AiModelInfo[]> {
  if (options.signal?.aborted) throw aiAbortedError();
  const apiKey = config.apiKey.trim();
  if (!apiKey) {
    throw new AiError('API 密钥不能为空 / API key must not be empty');
  }
  const urls = modelListUrls(config.apiUrl);
  const cacheKeyValue = config.apiUrl.trim().replace(/\/+$/, '').toLowerCase();
  const hints = config.provider
    ? [config.provider]
    : (() => {
        const cached = modelProviderCache.get(cacheKeyValue);
        const preferred = providerHints(config.apiUrl);
        return cached
          ? [cached, ...preferred.filter((provider) => provider !== cached)]
          : preferred;
      })();

  const deadline = Date.now() + (options.timeoutMs ?? 20000);
  const failures: string[] = [];
  for (const provider of hints) {
    for (const url of urls) {
      if (options.signal?.aborted) throw aiAbortedError();
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        failures.push('请求超时 / Request timed out');
        break;
      }
      const headers: Record<string, string> =
        provider === 'openai'
          ? { Authorization: `Bearer ${apiKey}` }
          : { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' };
      try {
        const response = await requestWithTimeout(
          { url, method: 'GET', throw: false, headers },
          remaining,
          options.signal,
        );
        if (response.status < 200 || response.status >= 300) {
          const snippet = redactedSnippet(response.text, apiKey);
          failures.push(
            `${provider} ${url}: HTTP ${response.status}` +
              (snippet ? ` ${snippet}` : ''),
          );
          continue;
        }
        const models = parseModelList(response.text);
        if (models.length > 0) {
          if (!config.provider) modelProviderCache.set(cacheKeyValue, provider);
          return models;
        }
        failures.push(`${provider} ${url}: 空模型列表 / empty model list`);
      } catch (error) {
        if (isAiAborted(error)) throw error;
        failures.push(
          `${provider}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
  throw new AiError(
    `无法读取模型列表 / Could not list models: ${failures
      .slice(0, 4)
      .join(' | ')
      .slice(0, 600)}`,
  );
}

/**
 * 自动协议顺序 / Auto protocol order.
 *
 * 有缓存先走缓存，再按地址线索；故意不把两个协议写死，网关可能只实现其中一个。
 * A cached winner goes first, then URL hints; neither protocol is hard-coded, since a
 * gateway may implement only one of them.
 */
function providerOrder(config: AiConfig): AiProvider[] {
  if (config.provider) return [config.provider];
  const hints = providerHints(config.apiUrl);
  const cached = providerCache.get(cacheKey(config.apiUrl, config.model));
  if (!cached) return hints;
  return [cached, ...hints.filter((provider) => provider !== cached)];
}

/** 换协议是否可能改变结果 / Whether the other protocol could plausibly succeed. */
function shouldTryOtherProtocol(error: unknown): boolean {
  if (!(error instanceof AiError)) return false;
  // 限流与超时换协议只会再等一轮 / Rate limits and timeouts only add another wait.
  if (error.status === 429) return false;
  if (error.message.includes('请求超时')) return false;
  // 其它失败（包括 401/404）都换一次：网关的鉴权失败可能与路径缺失难以区分。
  // Any other failure gets one retry: a gateway's auth failure and a missing route can be
  // hard to tell apart.
  return true;
}

/**
 * 发送一次补全请求并返回纯文本。
 * Sends one completion request and resolves to plain text.
 *
 * 未指定协议时自动在 OpenAI 与 Anthropic 之间探测，哪个成功就用哪个；成功后记住选择。
 * 失败一律抛出 `AiError`；网络层异常原样抛出（它们同样是 `Error` 子类）。
 *
 * Without a provider it probes OpenAI and Anthropic and keeps whichever works, remembering
 * the winner. All failures reject with `AiError`; transport errors propagate untouched.
 */
export async function aiComplete(
  config: AiConfig,
  options: {
    system: string;
    user: string;
    maxTokens?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
  },
): Promise<string> {
  if (options.signal?.aborted) throw aiAbortedError();
  const order = providerOrder(config);
  const failures: Array<{ provider: AiProvider; error: unknown }> = [];
  for (const [index, provider] of order.entries()) {
    if (options.signal?.aborted) throw aiAbortedError();
    try {
      const text = await completeWithProvider({ ...config, provider }, options);
      if (!config.provider) {
        providerCache.set(cacheKey(config.apiUrl, config.model), provider);
      }
      return text;
    } catch (error) {
      if (isAiAborted(error)) throw error;
      failures.push({ provider, error });
      const isLast = index === order.length - 1;
      if (isLast || !shouldTryOtherProtocol(error)) {
        // 固定协议或无法通过换协议解决：直接抛出，不掩盖真实原因。
        // A fixed provider or a non-protocol failure: surface the real cause.
        if (failures.length === 1) throw error;
        throw combinedError(failures);
      }
    }
  }
  throw combinedError(failures);
}

/** 两种协议都失败时保留双方原因 / Keeps both causes when every protocol failed. */
function combinedError(
  failures: Array<{ provider: AiProvider; error: unknown }>,
): AiError {
  const first = failures[0]?.error;
  const status = first instanceof AiError ? first.status : undefined;
  const details = failures
    .map(
      ({ provider, error }) =>
        `${provider}: ${error instanceof Error ? error.message : String(error)}`,
    )
    .join(' | ')
    .slice(0, 600);
  return new AiError(
    `两种接口协议均失败 / Both API protocols failed: ${details}`,
    status,
  );
}

/**
 * 带超时的请求 / Request with a timeout.
 *
 * `requestUrl` 无法中止，所以超时只能停止等待；计时器必须在 finally 中清除，避免残留回调。
 * `requestUrl` cannot be aborted, so a timeout only stops waiting; the timer is cleared in
 * `finally` so no callback survives the call.
 */
async function requestWithTimeout(
  request: RequestUrlParam,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<RequestUrlResponse> {
  if (signal?.aborted) throw aiAbortedError();
  let timer: number | null = null;
  let onAbort: (() => void) | null = null;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = window.setTimeout(
      () => reject(new AiError('请求超时 / Request timed out')),
      Math.max(1, timeoutMs),
    );
  });
  const aborted = signal
    ? new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(aiAbortedError());
        signal.addEventListener('abort', onAbort, { once: true });
      })
    : null;
  try {
    const result = await Promise.race(
      aborted
        ? [requestUrl(request), timeout, aborted]
        : [requestUrl(request), timeout],
    );
    if (signal?.aborted) throw aiAbortedError();
    return result;
  } finally {
    if (timer !== null) window.clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
}

/** DeepSeek 默认开启高强度思考；图标任务不需要。 / DeepSeek defaults to high-effort thinking; icon tasks do not need it. */
function isDeepSeekEndpoint(apiUrl: string): boolean {
  try {
    return new URL(apiUrl).hostname.toLowerCase().includes('deepseek');
  } catch {
    return false;
  }
}

async function completeWithProvider(
  config: AiConfig & { provider: AiProvider },
  options: {
    system: string;
    user: string;
    maxTokens?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
  },
): Promise<string> {
  const apiKey = config.apiKey.trim();
  if (!apiKey) {
    throw new AiError('API 密钥不能为空 / API key must not be empty');
  }
  const model = config.model.trim();
  if (!model) {
    throw new AiError('模型名称不能为空 / Model must not be empty');
  }

  const url = resolveAiEndpoint(config.provider, config.apiUrl);
  const maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  // 请求体按提供方分别构造，字段名差异（max_tokens 位置、system 归属）全部集中在这里。
  // Bodies are built per provider; every field-name difference lives in this one place.
  const disableThinking =
    config.provider === 'openai' && isDeepSeekEndpoint(config.apiUrl);
  const openAiRequest = (thinkingDisabled: boolean): RequestUrlParam => ({
    url,
    method: 'POST',
    throw: false,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: options.system },
        { role: 'user', content: options.user },
      ],
      temperature: 0.2,
      max_tokens: maxTokens,
      ...(thinkingDisabled ? { thinking: { type: 'disabled' } } : {}),
    }),
  });

  let request: RequestUrlParam =
    config.provider === 'openai'
      ? openAiRequest(disableThinking)
      : {
          url,
          method: 'POST',
          throw: false,
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify({
            model,
            max_tokens: maxTokens,
            system: options.system,
            messages: [{ role: 'user', content: options.user }],
            temperature: 0.2,
          }),
        };

  let response = await requestWithTimeout(request, timeoutMs, options.signal);
  // 某些兼容网关不认识 thinking 字段；只在明确的参数错误上重试一次。
  // Some compatible gateways reject `thinking`; retry once only on a clear parameter error.
  if (
    response.status === 400 &&
    disableThinking &&
    /thinking|reasoning|unknown|unsupported|invalid/i.test(response.text)
  ) {
    request = openAiRequest(false);
    response = await requestWithTimeout(request, timeoutMs, options.signal);
  }

  if (response.status < 200 || response.status >= 300) {
    const snippet = redactedSnippet(response.text, apiKey);
    throw new AiError(
      `AI 请求失败 (HTTP ${response.status}) / AI request failed (HTTP ${response.status})` +
        (snippet ? `: ${snippet}` : ''),
      response.status,
    );
  }

  const payload = parsePayload(response.text);
  const content =
    config.provider === 'openai'
      ? openAiContent(payload)
      : anthropicContent(payload);
  if (content === null || content.trim().length === 0) {
    throw new AiError('模型未返回可读文本 / Model returned no readable text');
  }
  return content;
}

/** 从模型响应体中取出 JSON，失败给出简短提示。 / Parses a model response, with a short hint on failure. */
function parsePayload(text: string): unknown {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch {
    throw new AiError(
      '模型响应不是合法 JSON / Model response was not valid JSON',
    );
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** OpenAI：content 可能是字符串，也可能是多段内容数组。 / OpenAI: content is a string or a parts array. */
function openAiContent(payload: unknown): string | null {
  if (!isRecord(payload) || !Array.isArray(payload.choices)) return null;
  const choices: unknown[] = payload.choices;
  const first = choices[0];
  if (!isRecord(first) || !isRecord(first.message)) return null;

  const content = first.message.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: unknown[] = content;
    return joinTextParts(parts);
  }
  return null;
}

/** 只拼接带 `text` 的片段，图片等其它类型忽略。 / Joins parts carrying `text`; other part types are ignored. */
function joinTextParts(parts: unknown[]): string {
  const texts: string[] = [];
  for (const part of parts) {
    if (isRecord(part) && typeof part.text === 'string') {
      texts.push(part.text);
    }
  }
  return texts.join('');
}

/** Anthropic：只拼接 `type === 'text'` 的内容块。 / Anthropic: joins only `type === 'text'` blocks. */
function anthropicContent(payload: unknown): string | null {
  if (!isRecord(payload) || !Array.isArray(payload.content)) return null;
  const blocks: unknown[] = payload.content;
  const texts: string[] = [];
  for (const block of blocks) {
    if (
      isRecord(block) &&
      block.type === 'text' &&
      typeof block.text === 'string'
    ) {
      texts.push(block.text);
    }
  }
  return texts.join('');
}

/**
 * 压缩并截断错误响应文本，同时抹掉其中可能回显的密钥。
 * Compacts and truncates an error body, stripping any echoed secret.
 */
function redactedSnippet(text: string, apiKey: string): string {
  const withoutSecret = apiKey ? text.split(apiKey).join('[redacted]') : text;
  return withoutSecret
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_ERROR_BODY_CHARS);
}

/**
 * 从模型输出中提取 JSON，兼容裸 JSON 与围栏代码块。
 * Extracts JSON from model output, accepting raw JSON or a fenced block.
 *
 * 做法是截取第一个 `[`/`{` 到与之匹配的最后一个 `]`/`}`，再交给 `JSON.parse`；
 * 这样不依赖正则，也不会出现灾难性回溯。
 *
 * It slices from the first `[`/`{` to the matching last `]`/`}` and hands that to
 * `JSON.parse`; no regex means no catastrophic backtracking.
 */
export function extractJson<T = unknown>(text: string): T | null {
  if (typeof text !== 'string') return null;

  const source = text.trim();
  const firstObject = source.indexOf('{');
  const firstArray = source.indexOf('[');
  const start =
    firstObject === -1
      ? firstArray
      : firstArray === -1
        ? firstObject
        : Math.min(firstObject, firstArray);
  if (start === -1) return null;

  const closing = source.charAt(start) === '{' ? '}' : ']';
  const end = source.lastIndexOf(closing);
  if (end <= start) return null;

  try {
    const parsed: unknown = JSON.parse(source.slice(start, end + 1));
    return parsed as T;
  } catch {
    return null;
  }
}
