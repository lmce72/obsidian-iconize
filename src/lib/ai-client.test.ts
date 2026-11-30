import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  RequestUrlParam,
  RequestUrlResponse,
  RequestUrlResponsePromise,
} from 'obsidian';

// 只替换网络入口，其余 obsidian 导出在本模块中未被使用。
// Only the network entry point is replaced; no other obsidian export is used here.
vi.mock('obsidian', () => ({
  requestUrl: vi.fn(),
}));

import { requestUrl } from 'obsidian';
import {
  AiError,
  aiComplete,
  aiListModels,
  clearProviderCache,
  extractJson,
  modelListUrls,
  resolveAiEndpoint,
} from './ai-client';
import type { AiConfig } from './ai-client';

const mockedRequestUrl = vi.mocked(requestUrl);

beforeEach(() => {
  mockedRequestUrl.mockReset();
  clearProviderCache();
});

/** 构造一个完整的 `RequestUrlResponse` / Builds a complete `RequestUrlResponse`. */
function jsonResponse(
  payload: unknown,
  status = 200,
  text?: string,
): RequestUrlResponse {
  return {
    status,
    headers: { 'content-type': 'application/json' },
    arrayBuffer: new ArrayBuffer(0),
    json: payload,
    text: text ?? JSON.stringify(payload),
  };
}

function config(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'openai',
    apiUrl: 'https://api.openai.com',
    apiKey: 'sk-test-key',
    model: 'gpt-test',
    ...overrides,
  };
}

function options(maxTokens?: number): {
  system: string;
  user: string;
  maxTokens?: number;
} {
  return { system: 'You name icons.', user: 'Name this icon.', maxTokens };
}

/** 取出最后一次请求，断言它是对象形式的参数。 / Returns the last request, asserting it is object-shaped. */
function lastRequest(): RequestUrlParam {
  const calls = mockedRequestUrl.mock.calls;
  expect(calls.length).toBeGreaterThan(0);
  const request = calls[calls.length - 1][0];
  if (typeof request === 'string') {
    throw new Error('expected an object request, got a URL string');
  }
  return request;
}

function parseBody(request: RequestUrlParam): Record<string, unknown> {
  if (typeof request.body !== 'string') {
    throw new Error('expected a string body');
  }
  const parsed: unknown = JSON.parse(request.body);
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('expected a JSON object body');
  }
  return parsed as Record<string, unknown>;
}

function headerOf(request: RequestUrlParam, name: string): string | undefined {
  return request.headers?.[name];
}

describe('resolveAiEndpoint', () => {
  it('normalizes OpenAI base, v1 and full URLs', () => {
    expect(resolveAiEndpoint('openai', 'https://api.openai.com')).toBe(
      'https://api.openai.com/v1/chat/completions',
    );
    expect(resolveAiEndpoint('openai', 'https://api.openai.com/v1')).toBe(
      'https://api.openai.com/v1/chat/completions',
    );
    expect(resolveAiEndpoint('openai', 'https://api.openai.com/v1/')).toBe(
      'https://api.openai.com/v1/chat/completions',
    );
    expect(
      resolveAiEndpoint('openai', 'https://api.openai.com/v1/chat/completions'),
    ).toBe('https://api.openai.com/v1/chat/completions');
  });

  it('normalizes Anthropic base, v1 and full URLs', () => {
    expect(resolveAiEndpoint('anthropic', 'https://api.anthropic.com')).toBe(
      'https://api.anthropic.com/v1/messages',
    );
    expect(resolveAiEndpoint('anthropic', 'https://api.anthropic.com/v1')).toBe(
      'https://api.anthropic.com/v1/messages',
    );
    expect(
      resolveAiEndpoint('anthropic', 'https://api.anthropic.com/v1/messages/'),
    ).toBe('https://api.anthropic.com/v1/messages');
  });

  it('keeps the query string and hash while changing the path', () => {
    expect(
      resolveAiEndpoint(
        'openai',
        'https://gateway.example/openai?api-version=2024-01-01',
      ),
    ).toBe(
      'https://gateway.example/openai/v1/chat/completions?api-version=2024-01-01',
    );
    expect(
      resolveAiEndpoint(
        'anthropic',
        'https://gateway.example/v1/messages?beta=1#frag',
      ),
    ).toBe('https://gateway.example/v1/messages?beta=1#frag');
  });

  it('trims surrounding whitespace and accepts http', () => {
    expect(resolveAiEndpoint('openai', '  http://localhost:8080/v1  ')).toBe(
      'http://localhost:8080/v1/chat/completions',
    );
  });

  it('rejects non-http(s) schemes and unparseable URLs', () => {
    expect(() => resolveAiEndpoint('openai', 'ftp://example.com')).toThrow(
      AiError,
    );
    expect(() => resolveAiEndpoint('openai', 'ftp://example.com')).toThrow(
      'http(s)',
    );
    expect(() => resolveAiEndpoint('anthropic', 'not a url')).toThrow(AiError);
    expect(() => resolveAiEndpoint('anthropic', '')).toThrow(AiError);
  });
});

describe('aiComplete', () => {
  it('posts the OpenAI request shape and returns the message text', async () => {
    mockedRequestUrl.mockResolvedValue(
      jsonResponse({ choices: [{ message: { content: 'hello world' } }] }),
    );

    await expect(aiComplete(config(), options())).resolves.toBe('hello world');

    const request = lastRequest();
    expect(request.url).toBe('https://api.openai.com/v1/chat/completions');
    expect(request.method).toBe('POST');
    expect(request.throw).toBe(false);
    expect(headerOf(request, 'Content-Type')).toBe('application/json');
    expect(headerOf(request, 'Authorization')).toBe('Bearer sk-test-key');

    expect(parseBody(request)).toMatchObject({
      model: 'gpt-test',
      temperature: 0.2,
      max_tokens: 1024,
      messages: [
        { role: 'system', content: 'You name icons.' },
        { role: 'user', content: 'Name this icon.' },
      ],
    });
  });

  it('honours the maxTokens override', async () => {
    mockedRequestUrl.mockResolvedValue(
      jsonResponse({ choices: [{ message: { content: 'ok' } }] }),
    );

    await aiComplete(config(), options(37));

    expect(parseBody(lastRequest())).toMatchObject({ max_tokens: 37 });
  });

  it('joins OpenAI content parts and ignores non-text parts', async () => {
    mockedRequestUrl.mockResolvedValue(
      jsonResponse({
        choices: [
          {
            message: {
              content: [
                { type: 'text', text: 'Hello ' },
                { type: 'image_url', image_url: { url: 'https://x' } },
                { type: 'text', text: 'world' },
              ],
            },
          },
        ],
      }),
    );

    await expect(aiComplete(config(), options())).resolves.toBe('Hello world');
  });

  it('posts the Anthropic request shape and returns joined text blocks', async () => {
    mockedRequestUrl.mockResolvedValue(
      jsonResponse({
        content: [
          { type: 'text', text: 'alpha' },
          { type: 'tool_use', id: 't1', name: 'lookup' },
          { type: 'text', text: ' beta' },
        ],
      }),
    );

    await expect(
      aiComplete(
        config({
          provider: 'anthropic',
          apiUrl: 'https://api.anthropic.com',
          model: 'claude-test',
        }),
        options(),
      ),
    ).resolves.toBe('alpha beta');

    const request = lastRequest();
    expect(request.url).toBe('https://api.anthropic.com/v1/messages');
    expect(request.method).toBe('POST');
    expect(request.throw).toBe(false);
    expect(headerOf(request, 'x-api-key')).toBe('sk-test-key');
    expect(headerOf(request, 'anthropic-version')).toBe('2023-06-01');
    expect(headerOf(request, 'Authorization')).toBeUndefined();

    expect(parseBody(request)).toMatchObject({
      model: 'claude-test',
      max_tokens: 1024,
      system: 'You name icons.',
      temperature: 0.2,
      messages: [{ role: 'user', content: 'Name this icon.' }],
    });
  });

  it('rejects an empty response with a readable hint', async () => {
    mockedRequestUrl.mockResolvedValue(
      jsonResponse({ choices: [{ message: { content: '' } }] }),
    );

    await expect(aiComplete(config(), options())).rejects.toThrow(AiError);
    await expect(aiComplete(config(), options())).rejects.toThrow(
      'no readable text',
    );
  });

  it('rejects a non-JSON response body', async () => {
    mockedRequestUrl.mockResolvedValue(jsonResponse(null, 200, '<html>oops'));

    await expect(aiComplete(config(), options())).rejects.toThrow(
      'not valid JSON',
    );
  });

  it('throws AiError with the status but never the API key', async () => {
    const secret = 'sk-live-super-secret-value';
    mockedRequestUrl.mockResolvedValue(
      jsonResponse(
        null,
        401,
        `unauthorized: invalid key ${secret} ${'detail '.repeat(100)}`,
      ),
    );

    let caught: unknown;
    try {
      await aiComplete(config({ apiKey: secret }), options());
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(AiError);
    const message = (caught as Error).message;
    expect(message).toContain('401');
    expect(message).not.toContain(secret);
    // 截断保证错误消息不会变成整页日志。 / Truncation keeps the message from becoming a full log dump.
    expect(message.length).toBeLessThan(450);
  });

  it('rejects immediately when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      aiComplete(config(), { ...options(), signal: controller.signal }),
    ).rejects.toMatchObject({ aborted: true });
    expect(mockedRequestUrl).not.toHaveBeenCalled();
  });

  it('stops waiting when the signal aborts during the request', async () => {
    mockedRequestUrl.mockReturnValue(
      new Promise<RequestUrlResponse>(
        () => {},
      ) as unknown as RequestUrlResponsePromise,
    );
    const controller = new AbortController();
    const pending = aiComplete(config(), {
      ...options(),
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ aborted: true });
  });

  it('disables DeepSeek thinking for these short tasks', async () => {
    mockedRequestUrl.mockResolvedValue(
      jsonResponse({ choices: [{ message: { content: 'ok' } }] }),
    );
    await aiComplete(
      config({
        apiUrl: 'https://api.deepseek.com',
        model: 'deepseek-flash',
      }),
      options(),
    );
    expect(parseBody(lastRequest()).thinking).toEqual({ type: 'disabled' });
  });

  it('does not send the DeepSeek thinking field to other endpoints', async () => {
    mockedRequestUrl.mockResolvedValue(
      jsonResponse({ choices: [{ message: { content: 'ok' } }] }),
    );
    await aiComplete(config({ model: 'gpt-test' }), options());
    expect(parseBody(lastRequest()).thinking).toBeUndefined();
  });

  it('retries without thinking when a gateway rejects the field', async () => {
    mockedRequestUrl
      .mockResolvedValueOnce(
        jsonResponse(
          { error: { message: 'Unrecognized request argument: thinking' } },
          400,
        ),
      )
      .mockResolvedValueOnce(
        jsonResponse({ choices: [{ message: { content: 'ok' } }] }),
      );
    await expect(
      aiComplete(
        config({
          apiUrl: 'https://api.deepseek.com',
          model: 'deepseek-flash',
        }),
        options(),
      ),
    ).resolves.toBe('ok');
    expect(mockedRequestUrl).toHaveBeenCalledTimes(2);
    expect(parseBody(lastRequest()).thinking).toBeUndefined();
  });

  it('validates the API key and model before any request', async () => {
    await expect(
      aiComplete(config({ apiKey: '   ' }), options()),
    ).rejects.toThrow('API key must not be empty');
    await expect(aiComplete(config({ model: '' }), options())).rejects.toThrow(
      'Model must not be empty',
    );
    expect(mockedRequestUrl).not.toHaveBeenCalled();
  });

  it('rejects with AiError when the request outlives the timeout', async () => {
    mockedRequestUrl.mockReturnValue(
      new Promise<RequestUrlResponse>(
        () => {},
      ) as unknown as RequestUrlResponsePromise,
    );

    await expect(
      aiComplete(config(), { ...options(), timeoutMs: 1 }),
    ).rejects.toBeInstanceOf(AiError);
    await expect(
      aiComplete(config(), { ...options(), timeoutMs: 1 }),
    ).rejects.toThrow('请求超时 / Request timed out');
  });
});

describe('automatic protocol detection', () => {
  const auto = (apiUrl = 'https://gateway.example/v1'): AiConfig => ({
    apiUrl,
    apiKey: 'sk-test-key',
    model: 'test-model',
  });

  it('tries OpenAI first on an ambiguous URL and caches the winner', async () => {
    mockedRequestUrl.mockResolvedValue(
      jsonResponse({ choices: [{ message: { content: 'ok' } }] }),
    );

    await expect(aiComplete(auto(), options())).resolves.toBe('ok');
    expect(lastRequest().url).toContain('/v1/chat/completions');
    expect(mockedRequestUrl).toHaveBeenCalledTimes(1);

    mockedRequestUrl.mockClear();
    await expect(aiComplete(auto(), options())).resolves.toBe('ok');
    expect(lastRequest().url).toContain('/v1/chat/completions');
    expect(mockedRequestUrl).toHaveBeenCalledTimes(1);
  });

  it('falls back to Anthropic when the first protocol is not found', async () => {
    mockedRequestUrl
      .mockResolvedValueOnce(jsonResponse(null, 404, 'not found'))
      .mockResolvedValueOnce(
        jsonResponse({ content: [{ type: 'text', text: 'ok' }] }),
      );

    await expect(aiComplete(auto(), options())).resolves.toBe('ok');
    expect(mockedRequestUrl).toHaveBeenCalledTimes(2);
    expect(lastRequest().url).toContain('/v1/messages');
    expect(lastRequest().headers?.['x-api-key']).toBe('sk-test-key');
  });

  it('uses a URL hint before probing', async () => {
    mockedRequestUrl.mockResolvedValue(
      jsonResponse({ content: [{ type: 'text', text: 'ok' }] }),
    );

    await aiComplete(auto('https://api.anthropic.com'), options());
    expect(lastRequest().url).toBe('https://api.anthropic.com/v1/messages');
    expect(mockedRequestUrl).toHaveBeenCalledTimes(1);
  });

  it('reports both protocols when neither works', async () => {
    mockedRequestUrl
      .mockResolvedValueOnce(jsonResponse(null, 404, 'no route'))
      .mockResolvedValueOnce(jsonResponse(null, 401, 'bad key'));

    let caught: unknown;
    try {
      await aiComplete(auto(), options());
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AiError);
    const message = (caught as Error).message;
    expect(message).toContain('两种接口协议均失败');
    expect(message).toContain('404');
    expect(message).toContain('401');
    expect(message).not.toContain('sk-test-key');
  });

  it('does not retry a rate limit on another protocol', async () => {
    mockedRequestUrl.mockResolvedValue(jsonResponse(null, 429, 'slow down'));
    await expect(aiComplete(auto(), options())).rejects.toBeInstanceOf(AiError);
    expect(mockedRequestUrl).toHaveBeenCalledTimes(1);
  });
});

describe('model list discovery', () => {
  it('derives candidates from base, v1, full chat and full messages URLs', () => {
    expect(modelListUrls('https://api.deepseek.com')).toEqual([
      'https://api.deepseek.com/v1/models',
      'https://api.deepseek.com/models',
    ]);
    expect(modelListUrls('https://api.openai.com/v1')).toEqual([
      'https://api.openai.com/v1/models',
    ]);
    expect(modelListUrls('https://api.openai.com/v1/chat/completions')).toEqual(
      ['https://api.openai.com/v1/models'],
    );
    expect(modelListUrls('https://api.anthropic.com/v1/messages')).toEqual([
      'https://api.anthropic.com/v1/models',
    ]);
    expect(modelListUrls('https://gateway.example/v1/models?x=1')).toEqual([
      'https://gateway.example/v1/models?x=1',
    ]);
    expect(() => modelListUrls('ftp://example.com')).toThrow(AiError);
  });

  it('reads an OpenAI model list, sorts it and sends the bearer header', async () => {
    mockedRequestUrl.mockResolvedValue(
      jsonResponse({
        data: [{ id: 'z-model' }, { id: 'a-model', name: 'A model' }],
      }),
    );

    await expect(
      aiListModels({ apiUrl: 'https://api.openai.com', apiKey: 'sk-test' }),
    ).resolves.toEqual([
      { id: 'a-model', label: 'A model' },
      { id: 'z-model' },
    ]);
    expect(lastRequest().url).toBe('https://api.openai.com/v1/models');
    expect(lastRequest().headers?.Authorization).toBe('Bearer sk-test');
    expect(lastRequest().method).toBe('GET');
  });

  it('tries /models after /v1/models, as DeepSeek needs', async () => {
    mockedRequestUrl
      .mockResolvedValueOnce(jsonResponse(null, 404, 'not found'))
      .mockResolvedValueOnce(jsonResponse({ data: [{ id: 'deepseek-chat' }] }));

    await expect(
      aiListModels({
        apiUrl: 'https://api.deepseek.com',
        apiKey: 'sk-test',
      }),
    ).resolves.toEqual([{ id: 'deepseek-chat' }]);
    expect(mockedRequestUrl).toHaveBeenCalledTimes(2);
    expect(lastRequest().url).toBe('https://api.deepseek.com/models');
  });

  it('falls back to Anthropic auth and reads display names', async () => {
    mockedRequestUrl
      .mockResolvedValueOnce(jsonResponse(null, 401, 'bad key'))
      .mockResolvedValueOnce(
        jsonResponse({
          data: [{ id: 'claude-x', display_name: 'Claude X' }],
        }),
      );

    await expect(
      aiListModels({
        apiUrl: 'https://gateway.example/v1',
        apiKey: 'sk-ant',
      }),
    ).resolves.toEqual([{ id: 'claude-x', label: 'Claude X' }]);
    expect(mockedRequestUrl).toHaveBeenCalledTimes(2);
    expect(lastRequest().headers?.['x-api-key']).toBe('sk-ant');
    expect(lastRequest().headers?.['anthropic-version']).toBe('2023-06-01');
  });

  it('requires a key and never echoes it on failure', async () => {
    await expect(
      aiListModels({ apiUrl: 'https://api.example/v1', apiKey: '  ' }),
    ).rejects.toThrow('API key must not be empty');
    expect(mockedRequestUrl).not.toHaveBeenCalled();

    const secret = 'sk-live-super-secret';
    mockedRequestUrl.mockResolvedValue(
      jsonResponse(null, 401, `unauthorized ${secret}`),
    );
    let caught: unknown;
    try {
      await aiListModels({
        apiUrl: 'https://api.example/v1',
        apiKey: secret,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AiError);
    expect((caught as Error).message).toContain('无法读取模型列表');
    expect((caught as Error).message).not.toContain(secret);
  });
});

describe('extractJson', () => {
  it('parses raw JSON objects and arrays', () => {
    expect(extractJson<{ name: string }>('{"name":"heart"}')).toEqual({
      name: 'heart',
    });
    expect(extractJson('[1,2,3]')).toEqual([1, 2, 3]);
  });

  it('parses a fenced JSON block with surrounding prose', () => {
    const text =
      'Here you go:\n```json\n{"name":"heart","confidence":0.9}\n```\nDone.';
    expect(extractJson<{ name: string }>(text)).toEqual({
      name: 'heart',
      confidence: 0.9,
    });
  });

  it('parses a fence without a language marker', () => {
    expect(extractJson('```\n[{"a":1}]\n```')).toEqual([{ a: 1 }]);
  });

  it('returns null for malformed or empty input', () => {
    expect(extractJson('{"a":')).toBeNull();
    expect(extractJson('{"a":1]')).toBeNull();
    expect(extractJson('no json at all')).toBeNull();
    expect(extractJson('')).toBeNull();
    expect(extractJson('```json\nnot json\n```')).toBeNull();
  });
});
