import { logger } from '@app/lib/logger';
import {
  App,
  SuggestModal,
  ColorComponent,
  Menu,
  Notice,
  setIcon,
} from 'obsidian';
import type IconizePlugin from '@app/main';
import emoji from '@app/emoji';
import { type Icon } from '@app/icon-pack-manager';
import iconLib from '@app/lib/icon';
import dom from '@app/lib/util/dom';
import { saveIconToIconPack } from '@app/util';
import IconPickerFilterModal, {
  type PickerFilterState,
} from './icon-picker-filter-modal';
import IconDetailsModal from './icon-details-modal';
import { aiExpandQuery } from '@app/lib/ai-icon-assistant';
import { buildAiConfig } from '@app/lib/ai-config';
import { isAiAborted } from '@app/lib/ai-client';

const FILTER_STORAGE_KEY = 'iconize:picker-filters';

/** 分片搜索只返回有限结果，预览仅解析当前建议。 / Cooperative bounded search with on-demand previews. */
export default class IconsPickerModal extends SuggestModal<Icon> {
  private request = 0;
  private closed = false;
  private closedQuery = '';
  /** 本轮查询已展示过的图标 / Icons already shown for the current query. */
  private seen = new Set<string>();
  private lastQuery = '';
  private lastResults: Icon[] = [];
  private refreshRequested = false;
  private familyFilter = new Set<string>();
  private fuzzySearch = false;
  private sortByRelevance = true;
  /** 仅查看图标信息，不选色、不赋给文件。 / Inspect only: no color, no assignment. */
  private inspect = false;
  /** 详情弹窗打开期间抑制 SDK 关闭搜索器。 / Suppress SDK close while details are open. */
  private detailOpen = false;
  /** AI 扩写出的关键词及对应查询 / AI keywords and the query they belong to. */
  private aiKeywords: string[] = [];
  private aiQuery = '';
  private aiRequest = 0;
  private aiPendingQuery = '';
  private aiFailedQuery = '';
  private aiTimer: number | null = null;
  private aiButton?: HTMLElement;
  private aiController: AbortController | null = null;
  private aiBusy = false;
  private aiStatusEl?: HTMLElement;
  private aiStatusTextEl?: HTMLElement;
  private readonly aiInputHandler = (): void => this.scheduleAiSearch();
  public selectedColor?: string;
  public onSelect?: (iconName: string) => void;
  public onColor?: (color: string | undefined, query: string) => void;
  public onDraftSelect?: (iconName: string, query: string) => void;
  public initialQuery = '';

  constructor(
    app: App,
    private plugin: IconizePlugin,
    private path: string,
    initialColor?: string,
    preserveUndefinedColor = false,
    inspect = false,
  ) {
    super(app);
    this.limit = 100;
    this.inspect = inspect;
    this.loadFilterPreferences();
    plugin.trackModal(this);
    this.setPlaceholder(
      inspect
        ? '搜索图标并查看标签、ID 与嵌入形式 / Search icons to inspect'
        : '搜索图标名称或图标包 / Search icon or pack',
    );
    this.resultContainerEl.classList.add('iconize-modal');
    this.selectedColor = inspect
      ? undefined
      : preserveUndefinedColor
        ? initialColor
        : (initialColor ??
          plugin.getIconColor(path) ??
          plugin.getSettings().iconColor ??
          undefined);
    const toolbar = this.inputEl.parentElement;
    if (toolbar) {
      toolbar.addClass('iconize-picker-search');
      if (inspect) toolbar.addClass('iconize-picker-inspect');
      // 保留 SDK 输入节点和行为，清除控件只通过原生 input 事件更新查询。
      // Keep the SDK-owned input; update its query through the native input event.
      const clear = toolbar.createEl('button', {
        cls: 'iconize-picker-clear',
        text: '×',
        attr: {
          type: 'button',
          'aria-label': '清除搜索 / Clear search',
          title: '清除搜索 / Clear search',
        },
      });
      const updateClear = () => {
        clear.hidden = this.inputEl.value.length === 0;
      };
      this.inputEl.addEventListener('input', updateClear);
      clear.addEventListener('click', () => {
        this.inputEl.value = '';
        this.inputEl.dispatchEvent(new Event('input', { bubbles: true }));
        this.inputEl.focus();
        updateClear();
      });
      updateClear();
      // 搜索框左侧显示当前已设置的图标；点击复制标签或原生 ID。
      // Show the icon already set for this path; click to copy its tag or native ID.
      if (!inspect && this.path) {
        const currentId = iconLib.getByPath(this.plugin, this.path);
        if (currentId) {
          toolbar.addClass('has-current-icon');
          const currentButton = toolbar.createEl('button', {
            cls: 'iconize-picker-current',
            attr: {
              type: 'button',
              'aria-label': '当前图标 / Current icon',
              title:
                '当前图标：点击复制标签或原生 ID / Current icon: copy tag or native ID',
            },
          });
          if (emoji.isEmoji(currentId)) currentButton.setText(currentId);
          else
            dom.setIconForNode(this.plugin, currentId, currentButton, {
              shouldApplyAllStyles: false,
              persist: false,
            });
          currentButton.addEventListener('click', (event) =>
            this.openCurrentIconMenu(currentId, event),
          );
        }
      }
      // AI 放在过滤左侧，保留「过滤器紧挨颜色、换一批在颜色右侧」的原有顺序。
      // AI sits left of the filter so the filter stays next to the color control and the
      // shuffle stays on its right.
      this.aiButton = toolbar.createEl('button', {
        cls: 'iconize-picker-ai',
        attr: {
          type: 'button',
          'aria-label': 'AI 语义检索 / AI semantic search',
          title: 'AI 语义检索 / AI semantic search',
        },
      });
      setIcon(this.aiButton, 'sparkles');
      this.aiButton.addEventListener('click', () => {
        if (this.aiBusy) this.stopAiSearch();
        else void this.runAiSearch(true);
      });
      // 显式停止条：AI 请求期间显示文字与停止按钮，结束后隐藏。
      // Explicit stop bar: text and a Stop button while the request runs, hidden afterwards.
      const statusBar = document.createElement('div');
      statusBar.className = 'iconize-picker-ai-status';
      statusBar.hidden = true;
      this.aiStatusTextEl = statusBar.createSpan({
        cls: 'iconize-picker-ai-status-text',
      });
      const actions = statusBar.createSpan({
        cls: 'iconize-picker-ai-actions',
      });
      // 旋转放在停止按钮外面、紧挨着它；星星本身不再转。
      // The spinner sits just outside the Stop button; the star itself no longer spins.
      const spinner = actions.createSpan({
        cls: 'iconize-picker-ai-spinner',
      });
      setIcon(spinner, 'loader');
      const stopButton = actions.createEl('button', {
        cls: 'iconize-picker-ai-stop',
        text: '停止 / Stop',
        attr: { type: 'button', 'aria-label': '停止 AI 检索 / Stop AI search' },
      });
      stopButton.addEventListener('click', () => this.stopAiSearch());
      toolbar.insertAdjacentElement('afterend', statusBar);
      this.aiStatusEl = statusBar;
      const filterButton = toolbar.createEl('button', {
        cls: 'iconize-picker-filter',
        attr: {
          type: 'button',
          'aria-label': '图标过滤器 / Icon filters',
          title: '图标过滤器 / Icon filters',
        },
      });
      setIcon(filterButton, 'filter');
      filterButton.toggleClass('is-active', this.familyFilter.size > 0);
      filterButton.addEventListener('click', () =>
        this.openFilterModal(filterButton),
      );
      if (!inspect) {
        const colorContainer = toolbar.createDiv({
          cls: 'iconize-picker-color',
        });
        new ColorComponent(colorContainer)
          .setValue(this.selectedColor ?? '#808080')
          .onChange((value) => {
            this.selectedColor = value;
            this.updatePreviewColor();
          });
        const colorInput = colorContainer.querySelector('input');
        colorInput?.setAttribute('aria-label', '设置图标颜色 / Set icon color');
        colorInput?.setAttribute('title', '设置图标颜色 / Set icon color');
        colorInput?.addEventListener('click', (event) => {
          if (!this.onColor) return;
          event.preventDefault();
          const query = this.inputEl.value;
          const color = this.selectedColor;
          this.close();
          this.onColor(color, query);
        });
      }
      const shuffle = toolbar.createEl('button', {
        cls: 'iconize-picker-shuffle',
        attr: {
          type: 'button',
          'aria-label': '换一批图标 / More icons',
          title: '换一批图标 / More icons',
        },
      });
      setIcon(shuffle, 'rotate-cw');
      shuffle.addEventListener('click', () => {
        // 同一查询下取下一批，跳过已经展示过的名称。
        // Fetch the next batch for the same query, skipping names already shown.
        this.refreshRequested = true;
        this.inputEl.dispatchEvent(new Event('input', { bubbles: true }));
        this.inputEl.focus();
      });
    }
    if (!inspect) this.updatePreviewColor();
  }

  private updatePreviewColor(): void {
    // undefined 表示继承默认值，不能把展示用的全局颜色保存成路径覆盖。
    // Undefined inherits the default; never persist its display color as a path override.
    const color = this.selectedColor ?? this.plugin.getSettings().iconColor;
    this.inputEl.parentElement?.setCssProps({
      '--iconize-picker-color': color ?? '#808080',
    });
    this.resultContainerEl.setCssProps({
      '--iconize-preview-color': color ?? 'var(--text-muted)',
    });
    this.resultContainerEl.toggleClass('iconize-preview-colored', !!color);
  }

  /**
   * 当前图标的复制菜单 / Copy menu for the current icon.
   *
   * 提供 Iconize 标签（如 `:LiCog:`）与去掉家族前缀的原生 ID（如 `Cog`）。
   * Offers the Iconize tag (`:LiCog:`) and the native ID without the pack prefix (`Cog`).
   */
  private openCurrentIconMenu(id: string, event: MouseEvent): void {
    const menu = new Menu();
    const identifier = this.plugin.getSettings().iconIdentifier;
    const pack = this.plugin
      .getIconPackManager()
      .getIconPacks()
      .find((candidate) => id.startsWith(candidate.getPrefix()));
    const native = pack ? id.slice(pack.getPrefix().length) || id : id;
    const tag = `${identifier}${id}${identifier}`;
    menu.addItem((item) =>
      item
        .setTitle(`复制 Iconize 标签 ${tag}`)
        .setIcon('copy')
        .onClick(() => void this.copyToClipboard(tag)),
    );
    menu.addItem((item) =>
      item
        .setTitle(`复制原生 ID ${native}`)
        .setIcon('copy')
        .onClick(() => void this.copyToClipboard(native)),
    );
    menu.showAtMouseEvent(event);
  }

  private async copyToClipboard(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      new Notice(`Iconize：已复制 ${text}`);
    } catch (error) {
      logger.error('[Iconize] Clipboard failed:', undefined, error);
      new Notice('Iconize：无法访问剪贴板，请手动复制。');
    }
  }

  onOpen(): void {
    this.closed = false;
    super.onOpen();
    this.inputEl.addEventListener('input', this.aiInputHandler);
    if (this.initialQuery) {
      this.inputEl.value = this.initialQuery;
      this.inputEl.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }

  close(): void {
    // 详情打开时 SDK 会尝试关闭搜索器；保留它以便「返回搜索器」。
    // The SDK may try to close the picker when a suggestion is chosen; keep it for "Back".
    if (this.inspect && this.detailOpen) return;
    super.close();
  }

  onClose(): void {
    this.closedQuery = this.inputEl.value;
    this.closed = true;
    this.request++;
    this.aiRequest++;
    this.aiController?.abort();
    this.aiController = null;
    this.aiBusy = false;
    this.hideAiStatus();
    if (this.aiTimer !== null) {
      window.clearTimeout(this.aiTimer);
      this.aiTimer = null;
    }
    this.inputEl.removeEventListener('input', this.aiInputHandler);
    // ZIP 目录受全局预算与闲时释放控制，关闭后短暂保留以避免重新打开重复扫描。
    // Global byte/idle limits retain a short grace period instead of rescanning on every reopen.
    this.plugin.releaseModal(this);
    super.onClose();
  }

  /**
   * 打开图标家族与搜索过滤 / Opens the icon-family and search filters.
   */
  private openFilterModal(button: HTMLElement): void {
    const manager = this.plugin.getIconPackManager();
    const families = manager.getIconPacks().map((pack) => ({
      name: pack.getName(),
      prefix: pack.getPrefix(),
      size: pack.size,
    }));
    families.push({ name: 'Emoji', prefix: 'Emoji', size: 0 });
    new IconPickerFilterModal(
      this.app,
      families,
      {
        packs: this.familyFilter,
        fuzzy: this.fuzzySearch,
        sortByRelevance: this.sortByRelevance,
      },
      (state: PickerFilterState | null) => {
        if (!state) return;
        this.familyFilter = state.packs;
        this.fuzzySearch = state.fuzzy;
        this.sortByRelevance = state.sortByRelevance;
        button.toggleClass('is-active', this.familyFilter.size > 0);
        this.saveFilterPreferences();
        // 过滤条件改变后重新从第一批开始，旧结果全部作废。
        // A filter change starts a fresh batch; previous results are obsolete.
        this.seen.clear();
        this.lastResults = [];
        this.lastQuery = '';
        this.refreshRequested = false;
        this.inputEl.dispatchEvent(new Event('input', { bubbles: true }));
        this.inputEl.focus();
      },
    ).open();
  }

  private loadFilterPreferences(): void {
    try {
      const raw = window.localStorage.getItem(FILTER_STORAGE_KEY);
      if (!raw) return;
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return;
      const value = parsed as Record<string, unknown>;
      if (Array.isArray(value.packs)) {
        this.familyFilter = new Set(
          value.packs.filter(
            (item): item is string => typeof item === 'string',
          ),
        );
      }
      if (typeof value.fuzzy === 'boolean') this.fuzzySearch = value.fuzzy;
      if (typeof value.relevance === 'boolean')
        this.sortByRelevance = value.relevance;
    } catch (error) {
      logger.warn(
        '[Iconize] Could not read picker filter preferences:',
        undefined,
        error,
      );
    }
  }

  private saveFilterPreferences(): void {
    try {
      window.localStorage.setItem(
        FILTER_STORAGE_KEY,
        JSON.stringify({
          packs: [...this.familyFilter],
          fuzzy: this.fuzzySearch,
          relevance: this.sortByRelevance,
        }),
      );
    } catch (error) {
      logger.warn(
        '[Iconize] Could not save picker filter preferences:',
        undefined,
        error,
      );
    }
  }

  /**
   * 停止输入后自动扩写 / Expands the query after typing stops.
   *
   * 只在设置里开启自动语义检索时运行；失败过的同一查询不再自动重试，避免反复扣费。
   * Runs only when auto semantic search is enabled; a query that failed is not retried
   * automatically, so a broken key does not keep spending requests.
   */
  private scheduleAiSearch(): void {
    if (this.aiTimer !== null) {
      window.clearTimeout(this.aiTimer);
      this.aiTimer = null;
    }
    const query = this.inputEl.value.trim();
    if (query !== this.aiQuery) {
      this.aiKeywords = [];
      this.aiQuery = '';
      this.aiButton?.removeClass('is-active');
      this.aiButton?.setAttribute('title', 'AI 语义检索 / AI semantic search');
    }
    if (this.aiBusy || !this.plugin.getSettings().aiSemanticSearch) return;
    if (
      query.length < 3 ||
      query === this.aiQuery ||
      query === this.aiPendingQuery ||
      query === this.aiFailedQuery
    )
      return;
    const scheduled = query;
    this.aiTimer = window.setTimeout(() => {
      this.aiTimer = null;
      if (this.inputEl.value.trim() !== scheduled) return;
      void this.runAiSearch(false);
    }, 1000);
  }

  /**
   * 用 AI 扩写当前描述并按相关性重排 / Expands the current description and reranks results.
   *
   * 关键词只用于本地搜索：模型不直接返回图标 ID，避免虚构不存在的图标。
   * Keywords only drive the local search; the model never returns icon IDs directly, so
   * it cannot invent an icon that does not exist.
   */
  private async runAiSearch(manual: boolean): Promise<void> {
    const query = this.inputEl.value.trim();
    if (!query) {
      if (manual) new Notice('请先输入一句描述 / Type a description first');
      return;
    }
    if (query === this.aiQuery && this.aiKeywords.length > 0) {
      if (manual)
        new Notice(`AI 关键词 / Keywords: ${this.aiKeywords.join(' · ')}`);
      return;
    }
    if (this.aiBusy || query === this.aiPendingQuery) return;
    const config = buildAiConfig(this.app, this.plugin.getSettings());
    if (!config) {
      if (manual)
        new Notice('Iconize：请先在设置中填写 AI 的链接、模型和密钥。');
      return;
    }

    const request = ++this.aiRequest;
    const controller = new AbortController();
    this.aiController = controller;
    this.aiBusy = true;
    this.aiPendingQuery = query;
    this.aiButton?.setAttribute('title', '停止 AI 检索 / Stop AI search');
    this.showAiStatus('AI 正在理解描述… / Understanding the description…');
    try {
      const keywords = await aiExpandQuery(config, query, {
        signal: controller.signal,
      });
      if (
        this.closed ||
        request !== this.aiRequest ||
        controller.signal.aborted
      )
        return;
      this.aiKeywords = keywords;
      this.aiQuery = query;
      this.aiFailedQuery = '';
      this.aiButton?.addClass('is-active');
      this.aiButton?.setAttribute(
        'title',
        `AI: ${keywords.slice(0, 8).join(' · ')}`,
      );
      if (manual) new Notice(`AI 关键词 / Keywords: ${keywords.join(' · ')}`);
      // 同一查询必须重新跑一遍，否则会显示扩写前的结果。
      // The same query must run again or the pre-expansion results stay visible.
      this.request++;
      this.lastQuery = '';
      this.seen.clear();
      this.lastResults = [];
      this.refreshRequested = false;
      this.inputEl.dispatchEvent(new Event('input', { bubbles: true }));
    } catch (error) {
      if (isAiAborted(error)) {
        if (!this.closed && request === this.aiRequest) this.hideAiStatus();
        return;
      }
      if (this.closed || request !== this.aiRequest) return;
      this.aiFailedQuery = query;
      this.aiButton?.removeClass('is-active');
      this.hideAiStatus();
      logger.error('[Iconize] AI semantic search failed:', undefined, error);
      if (manual)
        new Notice(
          `AI 检索失败 / AI search failed: ${
            error instanceof Error ? error.message.slice(0, 160) : ''
          }`,
        );
    } finally {
      if (this.aiController === controller) {
        this.aiController = null;
        this.aiBusy = false;
        this.aiPendingQuery = '';
        this.hideAiStatus();
        if (!this.aiKeywords.length)
          this.aiButton?.setAttribute(
            'title',
            'AI 语义检索 / AI semantic search',
          );
      }
    }
  }

  /** 显式停止 / Explicit stop for the current AI request. */
  private stopAiSearch(): void {
    if (!this.aiBusy) return;
    this.aiController?.abort();
    this.aiController = null;
    this.aiBusy = false;
    this.aiRequest++;
    this.aiPendingQuery = '';
    this.hideAiStatus();
    this.aiButton?.removeClass('is-active');
    this.aiButton?.setAttribute('title', 'AI 语义检索 / AI semantic search');
    new Notice('AI 检索已停止 / AI search stopped');
  }

  private showAiStatus(message: string): void {
    if (!this.aiStatusEl) return;
    this.aiStatusEl.hidden = false;
    this.aiStatusTextEl?.setText(message);
  }

  private hideAiStatus(): void {
    if (this.aiStatusEl) this.aiStatusEl.hidden = true;
  }

  async getSuggestions(query: string): Promise<Icon[]> {
    const request = ++this.request;
    // 让最新输入先到达，快速连续输入时旧查询无需遍历。 / Coalesce rapid input before scanning.
    await new Promise<void>((resolve) => window.setTimeout(resolve, 80));
    const cancelled = () => this.closed || request !== this.request;
    if (cancelled()) return [];

    // AI 查询按去除首尾空白后的值比较：输入框可能保留一个尾随空格。
    // Compare AI queries after trimming: the input may keep a trailing space.
    const aiQuery = query.trim();
    if (aiQuery !== this.aiQuery && this.aiKeywords.length > 0) {
      // 查询已改动，旧关键词不再对应当前输入。 / The query changed; old keywords no longer apply.
      this.aiKeywords = [];
      this.aiQuery = '';
      this.aiButton?.removeClass('is-active');
      this.aiButton?.setAttribute('title', 'AI 语义检索 / AI semantic search');
    }
    const aiActive =
      this.aiKeywords.length > 0 && this.aiQuery === aiQuery && !!aiQuery;
    if (query !== this.lastQuery) {
      this.lastQuery = query;
      this.seen.clear();
      this.lastResults = [];
      this.refreshRequested = false;
    }
    // 只有「换一批」才排除已展示项；普通输入从第一批开始。
    // Only the shuffle action excludes shown icons; ordinary input starts at the first batch.
    const refreshing = this.refreshRequested;
    const excluded = refreshing ? this.seen : null;
    const exclude = excluded ? (id: string) => excluded.has(id) : undefined;

    const manager = this.plugin.getIconPackManager();
    const allowEmoji =
      this.familyFilter.size === 0 || this.familyFilter.has('Emoji');
    const packFilter = new Set(
      [...this.familyFilter].filter((name) => name !== 'Emoji'),
    );
    const results: Icon[] = [];
    const emojiIcon = (unicode: string, name: string): Icon => ({
      name,
      prefix: 'Emoji',
      displayName: unicode,
      iconPackName: null,
      filename: '',
      svgContent: '',
      svgElement: '',
      svgViewbox: '',
    });
    if (!query.trim()) {
      for (const id of this.plugin.getSettings().recentlyUsedIcons) {
        let item: Icon | null = null;
        if (emoji.isEmoji(id)) {
          if (!allowEmoji) continue;
          item = emojiIcon(id, emoji.shortNames[id] ?? id);
        } else {
          const owner = manager
            .getIconPacks()
            .find((pack) => id.startsWith(pack.getPrefix()));
          if (packFilter.size && (!owner || !packFilter.has(owner.getName())))
            continue;
          const found = manager
            .getIconPacks()
            .map((pack) =>
              pack.getIcon(
                id.startsWith(pack.getPrefix())
                  ? id.slice(pack.getPrefix().length)
                  : id,
              ),
            )
            .find(Boolean);
          if (found) item = { ...found, displayName: id };
        }
        if (item && !excluded?.has(item.displayName)) results.push(item);
      }
    }
    results.push(
      ...(await manager.searchIcons(
        query,
        this.limit - results.length,
        cancelled,
        exclude,
        {
          packs: packFilter.size ? packFilter : undefined,
          fuzzy: this.fuzzySearch,
          // 语义检索必须按相关性排序，否则扩写后的关键词没有意义。
          // Semantic search must rank by relevance or the expanded keywords mean nothing.
          sortByRelevance: this.sortByRelevance || aiActive,
        },
      )),
    );
    if (cancelled()) return [];
    if (aiActive) {
      // 关键词按顺序合并：越靠前的关键词结果越靠前，原查询的直接命中已在最前。
      // Merge keywords in order: earlier keywords rank first; direct query hits lead.
      const perKeyword = Math.max(
        16,
        Math.ceil(this.limit / Math.max(1, this.aiKeywords.length)),
      );
      for (const keyword of this.aiKeywords) {
        if (cancelled() || results.length >= this.limit) break;
        results.push(
          ...(await manager.searchIcons(
            keyword,
            perKeyword,
            cancelled,
            exclude,
            {
              packs: packFilter.size ? packFilter : undefined,
              fuzzy: this.fuzzySearch,
              sortByRelevance: true,
            },
          )),
        );
      }
      if (cancelled()) return [];
    }
    if (results.length < this.limit && allowEmoji) {
      for (const [unicode, name] of Object.entries(emoji.shortNames)) {
        if (excluded?.has(name)) continue;
        if ((name + unicode).toLowerCase().includes(query.toLowerCase()))
          results.push(emojiIcon(unicode, name));
        if (results.length >= this.limit) break;
      }
    }
    const unique = [
      ...new Map(results.map((item) => [item.displayName, item])).values(),
    ].slice(0, this.limit);
    if (refreshing && !unique.length) {
      new Notice('没有更多图标了 / No more icons');
      this.refreshRequested = false;
      return this.lastResults;
    }
    if (refreshing) {
      for (const item of unique) this.seen.add(item.displayName);
    } else {
      this.seen = new Set(unique.map((item) => item.displayName));
    }
    this.lastResults = unique;
    this.refreshRequested = false;
    return unique;
  }

  onChooseSuggestion(item: Icon): void {
    if (this.inspect) {
      // 浏览模式只打开详情，不关闭搜索器。 / Browse mode opens details without closing the picker.
      this.detailOpen = true;
      new IconDetailsModal(this.plugin, item, {
        onClosed: () => {
          this.detailOpen = false;
        },
        closeSearch: () => {
          this.detailOpen = false;
          this.close();
        },
      }).open();
      return;
    }
    if (this.onDraftSelect) {
      const query = this.closed ? this.closedQuery : this.inputEl.value;
      if (!this.closed) this.close();
      this.onDraftSelect(item.displayName, query);
      return;
    }
    this.onChooseItem(item);
  }

  onChooseItem(item: Icon | string): void {
    const id = typeof item === 'string' ? item : item.displayName;
    void this.plugin
      .selectIcon(this.path, id, this.selectedColor)
      .then(() => {
        dom.createIconNode(this.plugin, this.path, id);
        this.onSelect?.(id);
        if (!emoji.isEmoji(id)) saveIconToIconPack(this.plugin, id);
        this.plugin.notifyPlugins();
      })
      .catch((error: unknown) => {
        logger.error('[Iconize] Could not select icon:', undefined, error);
        new Notice('Iconize：图标保存失败，请打开配置诊断与恢复。');
      });
  }

  renderSuggestion(item: Icon, el: HTMLElement): void {
    el.createDiv({ text: item.name + ' (' + item.prefix + ')' });
    const preview = el.createDiv({ cls: 'iconize-icon-preview' });
    if (item.prefix === 'Emoji') preview.setText(item.displayName);
    else
      dom.setIconForNode(this.plugin, item.displayName, preview, {
        shouldApplyAllStyles: false,
        persist: false,
      });
  }
}
