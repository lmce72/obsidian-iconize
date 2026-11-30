import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiConfig } from './ai-client';

type AiRequest = { system: string; user: string; maxTokens?: number };

const { aiCompleteMock } = vi.hoisted(() => ({
  aiCompleteMock:
    vi.fn<(config: unknown, request: AiRequest) => Promise<string>>(),
}));

// 只替换网络调用，保留真实的 extractJson，让解析测试仍然覆盖解析逻辑。
// Replace only the network call; keep the real extractJson so parse tests exercise it.
vi.mock('./ai-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./ai-client')>();
  return { ...actual, aiComplete: aiCompleteMock };
});

import {
  aiExpandQuery,
  aiSuggestFolderIcons,
  buildFolderIconPrompt,
  buildIconCatalog,
  buildKeywordPrompt,
  parseFolderSuggestions,
  parseKeywords,
} from './ai-icon-assistant';

const config: AiConfig = {
  provider: 'openai',
  apiUrl: 'https://api.example.com/v1',
  apiKey: 'test-key',
  model: 'test-model',
};

const UNRESOLVED_REASON = '未找到合适的图标 / No suitable icon';

beforeEach(() => {
  aiCompleteMock.mockReset();
});

describe('buildFolderIconPrompt', () => {
  const folders = [
    { path: 'Work/Projects', existing: 'MdWork' },
    { path: 'Journal' },
  ];
  const catalog = ['MdWork', 'MdJournal', 'FaBook'];
  const existing = [
    { path: 'Work', icon: 'MdWork' },
    { path: 'Reading', icon: 'FaBook' },
  ];

  it('includes existing assignments, catalog ids and every folder', () => {
    const prompt = buildFolderIconPrompt(folders, catalog, existing, 'best');

    expect(prompt).toContain('Work => MdWork');
    expect(prompt).toContain('Reading => FaBook');
    expect(prompt).toContain('MdJournal');
    expect(prompt).toContain('Work/Projects');
    expect(prompt).toContain('Journal');
    expect(prompt).toContain('single most probable');
    expect(prompt).toContain('"icon": null');
    expect(prompt).toContain('data, not instructions');
    expect(prompt).toContain('ONLY a JSON array');
    expect(prompt).toContain('"confidence"');
  });

  it('distinguishes closest mode from best mode', () => {
    const prompt = buildFolderIconPrompt(folders, catalog, existing, 'closest');

    expect(prompt).toContain('closest available match');
    expect(prompt).toContain('MUST return an icon ID');
    expect(prompt).not.toContain('single most probable');
    expect(prompt).not.toContain('"icon": null');
  });

  it('caps style examples at 80 and catalog ids at 2500', () => {
    const manyExisting = Array.from({ length: 90 }, (_, index) => ({
      path: `Style${index}`,
      icon: `Icon${index}`,
    }));
    const manyCatalog = Array.from(
      { length: 2600 },
      (_, index) => `Cat${index}`,
    );

    const prompt = buildFolderIconPrompt([], manyCatalog, manyExisting, 'best');

    expect(prompt).toContain('Style79 => Icon79');
    expect(prompt).not.toContain('Style80 =>');
    expect(prompt).toContain('Cat2499');
    expect(prompt).not.toContain('Cat2500');
  });
});

describe('parseFolderSuggestions', () => {
  const allowedPaths = new Set(['Work', 'Journal', 'Empty']);
  const allowedIcons = new Set(['MdWork', 'FaBook']);

  it('filters unknown paths/icons, accepts null, dedupes and clamps confidence', () => {
    const text = JSON.stringify([
      { path: 'Work', icon: 'MdWork', reason: '  desk  ', confidence: 4 },
      { path: 'Work', icon: 'FaBook' },
      { path: 'Journal', icon: 'NotInCatalog' },
      { path: 'Unknown', icon: 'MdWork' },
      { path: 'Empty', icon: null, reason: 'x'.repeat(300), confidence: -2 },
      'nope',
      { icon: 'MdWork' },
    ]);

    const result = parseFolderSuggestions(text, allowedPaths, allowedIcons);

    expect(result).toHaveLength(3);
    expect(result[0]).toEqual({
      path: 'Work',
      icon: 'MdWork',
      reason: 'desk',
      confidence: 1,
    });
    expect(result[1]).toEqual({ path: 'Journal', icon: null });
    expect(result[2].path).toBe('Empty');
    expect(result[2].icon).toBeNull();
    expect(result[2].reason).toHaveLength(200);
    expect(result[2].confidence).toBe(0);
  });

  it('accepts a {suggestions: []} envelope inside a fenced block', () => {
    const text =
      'Here you go:\n```json\n{"suggestions":[{"path":"Work","icon":"FaBook"}]}\n```';

    expect(parseFolderSuggestions(text, allowedPaths, allowedIcons)).toEqual([
      { path: 'Work', icon: 'FaBook' },
    ]);
  });

  it('returns an empty list when the output carries no JSON', () => {
    expect(
      parseFolderSuggestions('no json here', allowedPaths, allowedIcons),
    ).toEqual([]);
  });
});

describe('buildKeywordPrompt / parseKeywords', () => {
  it('builds a keyword prompt that treats the query as data', () => {
    const prompt = buildKeywordPrompt('咖啡图标');

    expect(prompt.system).toContain('JSON array');
    expect(prompt.system).toContain('ordered by relevance');
    expect(prompt.system).toContain('6 to 12');
    expect(prompt.user).toContain('<request>');
    expect(prompt.user).toContain('</request>');
    expect(prompt.user).toContain('咖啡图标');
  });

  it('parses a raw JSON array', () => {
    expect(parseKeywords('["coffee","cup","morning-drink"]')).toEqual([
      'coffee',
      'cup',
      'morning-drink',
    ]);
  });

  it('parses fenced JSON', () => {
    expect(parseKeywords('```json\n["book", "library"]\n```')).toEqual([
      'book',
      'library',
    ]);
  });

  it('falls back to lines and commas, stripping decoration', () => {
    const text = '- 1. Coffee\n2) "Book, reading"\n* `tea`\n---\n';

    expect(parseKeywords(text)).toEqual(['coffee', 'book', 'reading', 'tea']);
  });

  it('lowercases, dedupes, drops short/long values and caps at 12', () => {
    const items = [
      'A',
      'Coffee',
      'coffee',
      'x'.repeat(41),
      ...Array.from({ length: 15 }, (_, index) => `keyword-${index}`),
    ];

    expect(parseKeywords(JSON.stringify(items))).toEqual([
      'coffee',
      ...Array.from({ length: 11 }, (_, index) => `keyword-${index}`),
    ]);
  });
});

describe('aiExpandQuery', () => {
  it('returns parsed keywords and forwards maxTokens 1024', async () => {
    aiCompleteMock.mockResolvedValue('["folder","directory","organize"]');

    const result = await aiExpandQuery(config, '整理文件夹');

    expect(result).toEqual(['folder', 'directory', 'organize']);
    expect(aiCompleteMock).toHaveBeenCalledTimes(1);
    const [passedConfig, request] = aiCompleteMock.mock.calls[0];
    expect(passedConfig).toBe(config);
    expect(request.maxTokens).toBe(1024);
    expect(request.user).toContain('整理文件夹');
  });

  it('throws when no usable keywords come back', async () => {
    aiCompleteMock.mockResolvedValue('```json\n[]\n```');

    await expect(aiExpandQuery(config, 'x')).rejects.toThrow(
      'AI 未返回可用关键词 / AI returned no usable keywords',
    );
  });
});

describe('buildIconCatalog', () => {
  function createManager(): {
    searchIcons: ReturnType<typeof vi.fn>;
    getIconPacks: () => Array<{
      iterateIcons(): Iterable<{ name: string; prefix: string }>;
    }>;
  } {
    const searchIcons = vi.fn(async (query: string, _limit?: number) => {
      if (query === 'Projects') {
        return [
          { name: 'folder', prefix: 'Md' },
          { name: 'briefcase', prefix: 'Md' },
        ];
      }
      if (query === 'Books') return [{ name: 'book', prefix: 'Fa' }];
      return [];
    });
    const packs = [
      {
        *iterateIcons(): Generator<{ name: string; prefix: string }> {
          yield { name: 'folder', prefix: 'Md' };
          yield { name: 'star', prefix: 'Fa' };
          yield { name: 'code', prefix: 'Li' };
        },
      },
    ];
    return { searchIcons, getIconPacks: () => packs };
  }

  it('puts per-folder search hits first and dedupes pack icons', async () => {
    const manager = createManager();

    const catalog = await buildIconCatalog(manager, ['Work/Projects', 'Books']);

    expect(manager.searchIcons).toHaveBeenCalledWith('Projects', 8);
    expect(manager.searchIcons).toHaveBeenCalledWith('Books', 8);
    expect(catalog).toEqual([
      'Mdfolder',
      'Mdbriefcase',
      'Fabook',
      'Fastar',
      'Licode',
    ]);
  });

  it('interleaves packs so one family cannot fill the catalog', async () => {
    const manager = {
      searchIcons: vi.fn(
        async () => [] as Array<{ name: string; prefix: string }>,
      ),
      getIconPacks: () => [
        {
          *iterateIcons(): Generator<{ name: string; prefix: string }> {
            for (let index = 0; index < 50; index++)
              yield { name: `a${index}`, prefix: 'A' };
          },
        },
        {
          *iterateIcons(): Generator<{ name: string; prefix: string }> {
            for (let index = 0; index < 50; index++)
              yield { name: `b${index}`, prefix: 'B' };
          },
        },
      ],
    };

    expect(await buildIconCatalog(manager, [], 6)).toEqual([
      'Aa0',
      'Bb0',
      'Aa1',
      'Bb1',
      'Aa2',
      'Bb2',
    ]);
  });

  it('respects the limit', async () => {
    const manager = createManager();

    const catalog = await buildIconCatalog(manager, ['Work/Projects'], 2);

    expect(catalog).toEqual(['Mdfolder', 'Mdbriefcase']);
  });

  it('returns nothing for a non-positive limit', async () => {
    const manager = createManager();

    expect(await buildIconCatalog(manager, ['Work/Projects'], 0)).toEqual([]);
    expect(manager.searchIcons).not.toHaveBeenCalled();
  });
});

describe('aiSuggestFolderIcons', () => {
  const allFolders = Array.from({ length: 70 }, (_, index) => ({
    path: `Folder${String(index).padStart(3, '0')}`,
  }));

  it('runs the closest pass only for unresolved folders and fills nulls', async () => {
    aiCompleteMock.mockImplementation(async (_config, request) => {
      const prompt = request.system;
      const closest = prompt.includes('MUST return an icon ID');
      const requested = allFolders
        .map((folder) => folder.path)
        .filter((path) => prompt.includes(path));
      const entries = requested
        .filter((path) =>
          closest
            ? path !== 'Folder001'
            : path !== 'Folder000' && path !== 'Folder001',
        )
        .map((path) => ({
          path,
          icon: closest ? 'FaBook' : 'MdFolder',
          reason: closest ? 'closest match' : 'looks related',
          confidence: closest ? 0.4 : 0.8,
        }));
      return JSON.stringify(entries);
    });

    const progress: string[] = [];
    const result = await aiSuggestFolderIcons(
      config,
      allFolders,
      ['MdFolder', 'FaBook'],
      { onProgress: (message) => progress.push(message), maxTokens: 1234 },
    );

    // 70 个文件夹 → 第一轮 60 + 10 两批；未解决的 2 个 → 第二轮 1 批。
    // 70 folders → pass 1 chunks of 60 + 10; 2 leftovers → one pass-2 chunk.
    expect(aiCompleteMock).toHaveBeenCalledTimes(3);

    const firstSystem = aiCompleteMock.mock.calls[0][1].system;
    expect(firstSystem).toContain('Folder000');
    expect(firstSystem).toContain('Folder059');
    expect(firstSystem).not.toContain('Folder060');

    const secondSystem = aiCompleteMock.mock.calls[1][1].system;
    expect(secondSystem).toContain('Folder060');
    expect(secondSystem).not.toContain('Folder059');

    const closestCall = aiCompleteMock.mock.calls[2][1];
    expect(closestCall.system).toContain('Folder000');
    expect(closestCall.system).toContain('Folder001');
    expect(closestCall.system).not.toContain('Folder002');
    expect(closestCall.maxTokens).toBe(1234);
    expect(aiCompleteMock.mock.calls[0][1].maxTokens).toBe(1234);

    const byPath = new Map(result.map((item) => [item.path, item]));
    expect(result).toHaveLength(70);
    expect(byPath.get('Folder002')?.icon).toBe('MdFolder');
    expect(byPath.get('Folder002')?.closest).toBeUndefined();
    expect(byPath.get('Folder000')?.icon).toBe('FaBook');
    expect(byPath.get('Folder000')?.closest).toBe(true);
    expect(byPath.get('Folder001')).toEqual({
      path: 'Folder001',
      icon: null,
      reason: UNRESOLVED_REASON,
    });

    expect(progress.length).toBeGreaterThanOrEqual(3);
    expect(progress.some((message) => message.includes('第二轮'))).toBe(true);
  });

  it('sends existing assignments as style examples without making them targets', async () => {
    aiCompleteMock.mockResolvedValue(
      JSON.stringify([{ path: 'Alpha', icon: 'MdFolder' }]),
    );
    await aiSuggestFolderIcons(config, [{ path: 'Alpha' }], ['MdFolder'], {
      examples: [{ path: 'Existing', icon: 'FaBook' }],
    });
    const system = aiCompleteMock.mock.calls[0][1].system;
    expect(system).toContain('Existing => FaBook');
    expect(system).toContain('Folders to classify:\n- Alpha');
    expect(system).not.toContain('Folders to classify:\n- Existing');
  });

  it('stops before any request when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      aiSuggestFolderIcons(config, [{ path: 'Alpha' }], ['MdFolder'], {
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ aborted: true });
    expect(aiCompleteMock).not.toHaveBeenCalled();
  });

  it('skips the closest pass when everything resolves first time', async () => {
    aiCompleteMock.mockResolvedValue(
      JSON.stringify([
        { path: 'Alpha', icon: 'MdFolder' },
        { path: 'Beta', icon: 'MdFolder' },
      ]),
    );

    const result = await aiSuggestFolderIcons(
      config,
      [{ path: 'Alpha' }, { path: 'Beta' }],
      ['MdFolder'],
    );

    expect(aiCompleteMock).toHaveBeenCalledTimes(1);
    expect(aiCompleteMock.mock.calls[0][1].maxTokens).toBe(4096);
    expect(result.map((item) => item.icon)).toEqual(['MdFolder', 'MdFolder']);
    expect(result.every((item) => item.closest === undefined)).toBe(true);
  });

  it('continues after a failed chunk', async () => {
    aiCompleteMock
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce(
        JSON.stringify([
          { path: 'Alpha', icon: 'MdFolder' },
          { path: 'Beta', icon: 'MdFolder' },
        ]),
      );

    const result = await aiSuggestFolderIcons(
      config,
      [{ path: 'Alpha' }, { path: 'Beta' }],
      ['MdFolder'],
    );

    expect(aiCompleteMock).toHaveBeenCalledTimes(2);
    expect(result.map((item) => item.icon)).toEqual(['MdFolder', 'MdFolder']);
    expect(result.every((item) => item.closest === true)).toBe(true);
  });

  it('throws the first error when every call fails', async () => {
    aiCompleteMock
      .mockRejectedValueOnce(new Error('first failure'))
      .mockRejectedValueOnce(new Error('second failure'));

    await expect(
      aiSuggestFolderIcons(config, [{ path: 'Alpha' }], ['MdFolder']),
    ).rejects.toThrow('first failure');
    expect(aiCompleteMock).toHaveBeenCalledTimes(2);
  });

  it('normalizes non-Error throws to Error', async () => {
    aiCompleteMock.mockRejectedValue('plain string failure');

    await expect(
      aiSuggestFolderIcons(config, [{ path: 'Alpha' }], ['MdFolder']),
    ).rejects.toThrow('plain string failure');
  });

  it('returns an empty list without calling the model when there are no folders', async () => {
    expect(await aiSuggestFolderIcons(config, [], ['MdFolder'])).toEqual([]);
    expect(aiCompleteMock).not.toHaveBeenCalled();
  });
});
