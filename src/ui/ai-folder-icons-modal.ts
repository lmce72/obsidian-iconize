import {
  Modal,
  Notice,
  Setting,
  TFolder,
  setIcon,
  type ButtonComponent,
} from 'obsidian';
import type IconizePlugin from '@app/main';
import type { IconFolderSettings } from '@app/settings/data';
import { isAiAborted, type AiConfig } from '@app/lib/ai-client';
import {
  aiSuggestFolderIcons,
  buildIconCatalog,
  type FolderSuggestion,
} from '@app/lib/ai-icon-assistant';
import { buildAiConfig } from '@app/lib/ai-config';
import { logger } from '@app/lib/logger';
import dom from '@app/lib/util/dom';
import IconsPickerModal from './icons-picker-modal';

/** 目标范围 / Which folders this run targets. */
export type AiFolderScope = 'missing' | 'all' | 'deferred';

interface FolderRow {
  path: string;
  /** 运行前的已有图标 / Icon present before this run. */
  existing: string | null;
  suggestion: FolderSuggestion;
  checked: boolean;
  applied: boolean;
}

const SCOPE_LABELS: Record<AiFolderScope, string> = {
  missing: '仅没有图标的文件夹 / Folders without icons',
  all: '所有文件夹 / All folders',
  deferred: '待处理队列 / Deferred queue',
};

/**
 * 一次 AI 文件夹图标分配 / One AI folder-icon assignment run.
 *
 * 第一轮要求模型返回概率最大的单个图标；仍不确定的文件夹进入第二轮「最接近」，
 * 第二轮也无结果的留在待处理队列，下次可以只处理这些文件夹。
 *
 * Pass one asks for the single most probable icon; leftovers go through a closest-match
 * pass, and whatever remains is kept in a deferred queue for a later run.
 */
export default class AiFolderIconsModal extends Modal {
  private targetScope: AiFolderScope;
  private rows: FolderRow[] = [];
  private generating = false;
  private lastRunStopped = false;
  private closed = false;
  private statusEl!: HTMLElement;
  private summaryEl!: HTMLElement;
  private listEl!: HTMLElement;
  private deferredEl!: HTMLElement;
  private generateButton!: ButtonComponent;
  private applyButton!: ButtonComponent;
  private stopButton!: ButtonComponent;
  private abortController: AbortController | null = null;

  constructor(
    private plugin: IconizePlugin,
    initialScope: AiFolderScope = 'missing',
    /** 关闭后刷新设置页的待处理计数 / Refresh the settings page's deferred count. */
    private onClosed?: () => void,
  ) {
    super(plugin.app);
    this.targetScope = initialScope;
    plugin.trackModal(this);
  }

  onOpen(): void {
    this.closed = false;
    this.modalEl.addClass('iconize-ai-folder-modal');
    this.setTitle('AI 自动设置文件夹图标 / AI folder icons');
    this.contentEl.createEl('p', {
      text: 'AI 读取文件夹名和现有图标分配，为每个文件夹选择概率最大的图标；没有把握的文件夹会再尝试最接近的图标，仍不确定的记入待处理队列。只有文件夹路径和图标 ID 会发送到你填写的 API 地址。',
    });

    new Setting(this.contentEl)
      .setName('处理范围 / Scope')
      .setDesc('待处理队列保存的是上次仍无法确定的文件夹。')
      .addDropdown((dropdown) => {
        for (const value of ['missing', 'all', 'deferred'] as const)
          dropdown.addOption(value, SCOPE_LABELS[value]);
        dropdown.setValue(this.targetScope).onChange((value) => {
          // 生成期间切换范围会让结果与列表对不上，直接还原选择。
          // Switching scope mid-run would mix results from two target sets; revert it.
          if (this.generating) {
            dropdown.setValue(this.targetScope);
            return;
          }
          this.targetScope =
            value === 'all'
              ? 'all'
              : value === 'deferred'
                ? 'deferred'
                : 'missing';
          this.rows = [];
          this.lastRunStopped = false;
          this.setStatus('');
          this.renderDeferred();
          this.renderList();
          this.updateButtons();
        });
      });

    this.deferredEl = this.contentEl.createEl('p', {
      cls: 'iconize-ai-deferred',
    });
    this.summaryEl = this.contentEl.createEl('p', {
      cls: 'iconize-ai-summary',
    });

    // 全选/全不选只是界面动作，不触发任何模型调用。
    // Select all/none is a local UI action and never calls the model.
    const bulk = this.contentEl.createDiv({ cls: 'iconize-ai-bulk' });
    for (const [label, checked] of [
      ['全选 / Select all', true],
      ['全不选 / Select none', false],
    ] as const) {
      const button = bulk.createEl('button', {
        text: label,
        attr: { type: 'button' },
      });
      button.addEventListener('click', () => {
        for (const row of this.rows) {
          if (!row.applied) row.checked = checked;
        }
        this.renderList();
      });
    }

    this.listEl = this.contentEl.createDiv({ cls: 'iconize-ai-folder-list' });
    this.statusEl = this.contentEl.createEl('p', {
      cls: 'iconize-ai-status',
      attr: { role: 'status', 'aria-live': 'polite' },
    });

    new Setting(this.contentEl)
      .addButton((button) =>
        button.setButtonText('关闭 / Close').onClick(() => this.close()),
      )
      .addButton((button) => {
        this.stopButton = button;
        button
          .setButtonText('停止 / Stop')
          .setDisabled(true)
          .onClick(() => this.stopGenerate());
      })
      .addButton((button) => {
        this.applyButton = button;
        button
          .setButtonText('应用所选 / Apply')
          .setDisabled(true)
          .onClick(() => void this.apply());
      })
      .addButton((button) => {
        this.generateButton = button;
        button
          .setButtonText('生成建议 / Generate')
          .setCta()
          .onClick(() => void this.generate());
      })
      .settingEl.addClass('iconize-modal-footer');

    this.renderDeferred();
    this.renderList();
    this.updateButtons();
  }

  onClose(): void {
    this.closed = true;
    this.abortController?.abort();
    this.abortController = null;
    this.plugin.releaseModal(this);
    this.contentEl.empty();
    this.onClosed?.();
  }

  /** 停止当前生成；底层请求可能继续，但结果会被丢弃。 / Stops the run; late results are dropped. */
  private stopGenerate(): void {
    if (!this.generating || !this.abortController) return;
    this.abortController.abort();
    this.setStatus('正在停止… / Stopping…');
  }

  /** 当前库里的全部普通文件夹 / Every ordinary folder in the vault. */
  private allFolderPaths(): string[] {
    return this.app.vault
      .getAllLoadedFiles()
      .filter(
        (file): file is TFolder => file instanceof TFolder && file.path !== '/',
      )
      .map((folder) => folder.path)
      .filter(
        (path) =>
          !path.startsWith('.') &&
          path !== '.trash' &&
          !path.startsWith('.trash/') &&
          // 顶层 settings/migrated 与配置对象同名；当图标路径写入会覆盖配置。
          // Root settings/migrated collide with config keys; writing an icon path there
          // would overwrite the configuration.
          path !== 'settings' &&
          path !== 'migrated',
      )
      .sort((a, b) => a.localeCompare(b));
  }

  /**
   * 读取全部已保存的图标，包括 emoji / Reads every saved icon, including emoji.
   *
   * `getAllWithPath` 会过滤 emoji；这里直接读原始记录，否则带 emoji 的文件夹会被当成
   * 「没有图标」，默认勾选后覆盖掉用户原来的 emoji。
   * `getAllWithPath` filters emoji; reading the raw records prevents an emoji folder from
   * being treated as empty and overwritten by the pre-checked suggestion.
   */
  private existingIcons(): Map<string, string> {
    const result = new Map<string, string>();
    for (const [path, value] of Object.entries(this.plugin.getData())) {
      if (path === 'settings' || path === 'migrated') continue;
      if (typeof value === 'string' && value) result.set(path, value);
      else if (value && typeof value === 'object') {
        const iconName = (value as { iconName?: unknown }).iconName;
        if (typeof iconName === 'string' && iconName)
          result.set(path, iconName);
      }
    }
    return result;
  }

  private targetPaths(existing: Map<string, string>): string[] {
    const settings = this.plugin.getSettings();
    const all = this.allFolderPaths();
    if (this.targetScope === 'deferred') {
      const deferred = new Set(settings.aiDeferredFolders);
      return all.filter((path) => deferred.has(path));
    }
    if (this.targetScope === 'missing')
      return all.filter((path) => !existing.has(path));
    return all;
  }

  private async generate(): Promise<void> {
    if (this.generating) return;
    const settings = this.plugin.getSettings();
    const endpoint = buildAiConfig(this.app, settings);
    if (!endpoint) {
      this.setStatus('请先在设置中填写 API 链接、模型和密钥。');
      new Notice('Iconize：AI 尚未配置。');
      return;
    }

    const existing = this.existingIcons();
    const paths = this.targetPaths(existing);
    if (paths.length === 0) {
      this.setStatus(
        this.targetScope === 'deferred'
          ? '待处理队列为空。'
          : '没有符合当前范围的文件夹。',
      );
      return;
    }

    // 目标之外的现有文件夹图标作为风格示例发送；文件图标不参与。
    // Existing folder icons outside the targets are sent as style examples; file icons are
    // not included.
    const folderSet = new Set(this.allFolderPaths());
    const examples = [...existing]
      .filter(([path]) => folderSet.has(path))
      .map(([path, icon]) => ({ path, icon }));

    const config: AiConfig = endpoint;
    const controller = new AbortController();
    this.abortController = controller;
    this.generating = true;
    this.lastRunStopped = false;
    this.updateButtons();
    this.rows = [];
    this.renderList();
    try {
      this.setStatus('正在建立图标目录 / Building the icon catalog…');
      const catalog = await buildIconCatalog(
        this.plugin.getIconPackManager(),
        paths,
        settings.aiCatalogLimit,
      );
      if (this.closed) return;
      if (controller.signal.aborted) {
        this.lastRunStopped = true;
        this.setStatus('未写入任何图标 / Nothing applied');
        return;
      }
      if (catalog.length === 0) {
        this.setStatus('图标目录为空，请先导入图标包。');
        return;
      }

      this.setStatus(
        `候选图标 ${catalog.length} 个，正在请求 AI / ${catalog.length} candidates, asking AI…`,
      );
      const suggestions = await aiSuggestFolderIcons(
        config,
        paths.map((path) => ({ path, existing: existing.get(path) })),
        catalog,
        {
          examples,
          signal: controller.signal,
          onProgress: (message) => {
            if (!this.closed) this.setStatus(message);
          },
        },
      );
      if (this.closed) return;

      const byPath = new Map(
        suggestions.map((suggestion) => [suggestion.path, suggestion]),
      );
      this.rows = paths.map((path) => {
        const suggestion = byPath.get(path) ?? {
          path,
          icon: null,
          reason: 'AI 未返回该文件夹 / No result returned',
        };
        return {
          path,
          existing: existing.get(path) ?? null,
          suggestion,
          // 已有图标默认不勾选，避免一次生成就覆盖用户原来的选择。
          // Existing icons start unchecked so one run never silently replaces them.
          checked: suggestion.icon !== null && !existing.has(path),
          applied: false,
        };
      });
      this.commitDeferred();
      this.renderDeferred();
      this.renderList();
      const resolved = this.rows.filter((row) => row.suggestion.icon).length;
      this.setStatus(
        `已得到 ${resolved} 个建议，${this.rows.length - resolved} 个留待后续处理。`,
      );
    } catch (error) {
      if (isAiAborted(error)) {
        this.lastRunStopped = true;
        if (!this.closed) this.setStatus('未写入任何图标 / Nothing applied');
      } else {
        logger.error(
          '[Iconize] AI folder suggestion failed:',
          undefined,
          error,
        );
        if (!this.closed)
          this.setStatus(
            error instanceof Error
              ? error.message
              : 'AI 请求失败，请稍后重试。',
          );
        new Notice('Iconize：AI 文件夹图标生成失败。');
      }
    } finally {
      if (this.abortController === controller) this.abortController = null;
      this.generating = false;
      // 重新渲染空态，否则停止后仍会显示“正在生成建议…”。
      // Re-render the empty state or a stopped run keeps saying "Generating…".
      if (!this.closed) this.renderList();
    }
  }

  /** 把本轮无结果的文件夹写进待处理队列 / Persists this run's unresolved folders. */
  private commitDeferred(): void {
    const settings = this.plugin.getSettings();
    const next = new Set(settings.aiDeferredFolders);
    for (const row of this.rows) {
      next.delete(row.path);
      if (!row.suggestion.icon) next.add(row.path);
    }
    const existingFolders = new Set(this.allFolderPaths());
    const changed =
      next.size !== settings.aiDeferredFolders.length ||
      [...next].some((path) => !settings.aiDeferredFolders.includes(path));
    settings.aiDeferredFolders = [...next]
      .filter((path) => existingFolders.has(path))
      .sort((a, b) => a.localeCompare(b));
    if (changed) void this.plugin.saveIconFolderData();
  }

  private async apply(): Promise<void> {
    const selected = this.rows.filter(
      (row) => row.checked && !row.applied && row.suggestion.icon,
    );
    if (selected.length === 0) {
      new Notice('Iconize：没有勾选可应用的图标。');
      return;
    }

    this.applyButton.setDisabled(true);
    this.generateButton.setDisabled(true);
    this.setStatus('正在写入图标 / Writing icons…');
    try {
      await this.plugin.applyFolderIcons(
        selected.map((row) => ({
          path: row.path,
          icon: row.suggestion.icon as string,
        })),
      );
      for (const row of selected) {
        row.applied = true;
        row.checked = false;
        row.existing = row.suggestion.icon;
      }
      const settings = this.plugin.getSettings();
      const applied = new Set(selected.map((row) => row.path));
      settings.aiDeferredFolders = settings.aiDeferredFolders.filter(
        (path) => !applied.has(path),
      );
      await this.plugin.saveIconFolderData();
      this.renderDeferred();
      this.renderList();
      const deferred = this.rows.filter((row) => !row.suggestion.icon).length;
      new Notice(
        `Iconize：已写入 ${selected.length} 个文件夹图标${
          deferred > 0 ? `；${deferred} 个留待后续处理` : ''
        }。`,
      );
      this.setStatus(`已写入 ${selected.length} 个文件夹图标。`);
    } catch (error) {
      logger.error(
        '[Iconize] Could not apply AI folder icons:',
        undefined,
        error,
      );
      new Notice('Iconize：写入文件夹图标失败，请打开配置诊断与恢复。');
      this.setStatus('写入失败，请检查配置状态。');
    } finally {
      if (!this.closed) this.updateButtons();
    }
  }

  private renderDeferred(): void {
    const count = this.plugin.getSettings().aiDeferredFolders.length;
    this.deferredEl.setText(
      count > 0
        ? `待处理队列：${count} 个文件夹；可在上方范围中选择“待处理队列”。`
        : '待处理队列为空；无法确定的文件夹会自动记入这里。',
    );
  }

  private renderList(): void {
    this.listEl.empty();
    if (this.rows.length === 0) {
      const empty = this.listEl.createDiv({ cls: 'iconize-ai-empty-state' });
      empty.setAttribute('aria-live', 'polite');
      if (this.generating) {
        const spinner = empty.createSpan({ cls: 'iconize-ai-spinner' });
        setIcon(spinner, 'loader');
        empty.createDiv({
          cls: 'iconize-ai-empty-title',
          text: '正在生成建议… / Generating suggestions…',
        });
      } else if (this.lastRunStopped) {
        empty.createDiv({
          cls: 'iconize-ai-empty-title',
          text: '已停止 / Stopped',
        });
        empty.createDiv({
          cls: 'iconize-ai-empty-hint',
          text: '没有写入图标。可重新生成，或调整范围后再试。',
        });
        const retry = empty.createEl('button', {
          cls: 'iconize-ai-retry',
          text: '重新生成 / Generate again',
          attr: { type: 'button' },
        });
        retry.addEventListener('click', () => void this.generate());
      } else {
        empty.createDiv({
          cls: 'iconize-ai-empty-title',
          text: '还没有建议 / No suggestions yet',
        });
        empty.createDiv({
          cls: 'iconize-ai-empty-hint',
          text: '选择范围后点击“生成建议”。',
        });
      }
      this.updateSummary();
      this.updateButtons();
      return;
    }

    // 有建议的排在前面，待处理的集中在后面，便于先处理能确定的。
    // Suggested rows come first; unresolved ones are grouped at the end.
    const ordered = [...this.rows].sort((a, b) => {
      const rank = (row: FolderRow) => (row.suggestion.icon ? 0 : 1);
      return rank(a) - rank(b) || a.path.localeCompare(b.path);
    });

    for (const row of ordered) this.renderRow(row);
    this.updateSummary();
    this.updateButtons();
  }

  private renderRow(row: FolderRow): void {
    const el = this.listEl.createDiv({
      cls: `iconize-ai-folder-row${row.suggestion.icon ? '' : ' is-deferred'}${
        row.applied ? ' is-applied' : ''
      }`,
    });
    const checkbox = el.createEl('input', { type: 'checkbox' });
    checkbox.checked = row.checked;
    checkbox.disabled = row.applied;
    checkbox.setAttribute(
      'aria-label',
      `选择 ${row.path} / Select ${row.path}`,
    );
    checkbox.addEventListener('change', () => {
      row.checked = checkbox.checked;
      this.updateSummary();
      this.updateButtons();
    });

    const preview = el.createDiv({ cls: 'iconize-ai-folder-icon' });
    if (row.suggestion.icon) {
      dom.setIconForNode(this.plugin, row.suggestion.icon, preview, {
        shouldApplyAllStyles: false,
        persist: false,
      });
    } else {
      preview.setText('?');
    }

    const body = el.createDiv({ cls: 'iconize-ai-folder-body' });
    const title = body.createDiv({ cls: 'iconize-ai-folder-path' });
    title.setText(row.path);
    if (row.suggestion.closest)
      title.createSpan({ cls: 'iconize-ai-badge', text: '近似 / closest' });
    if (row.applied)
      title.createSpan({ cls: 'iconize-ai-badge', text: '已应用 / applied' });
    if (!row.suggestion.icon)
      title.createSpan({ cls: 'iconize-ai-badge', text: '待处理 / deferred' });

    const meta: string[] = [];
    if (row.existing) meta.push(`当前 / current: ${row.existing}`);
    if (row.suggestion.icon) meta.push(`建议 / pick: ${row.suggestion.icon}`);
    if (row.suggestion.reason) meta.push(row.suggestion.reason);
    body.createDiv({
      cls: 'iconize-ai-folder-meta',
      text: meta.join(' · '),
    });

    const pick = el.createEl('button', {
      cls: 'iconize-ai-folder-pick',
      text: '手选 / Pick',
      attr: { type: 'button', 'aria-label': `手动选择 ${row.path} 的图标` },
    });
    pick.addEventListener('click', () => this.pickManually(row));
  }

  /** 用完整搜索器手动解决一行 / Resolves one row with the full picker. */
  private pickManually(row: FolderRow): void {
    const picker = new IconsPickerModal(this.app, this.plugin, row.path);
    picker.onSelect = (iconName: string) => {
      row.suggestion = {
        path: row.path,
        icon: iconName,
        reason: '手动选择 / Picked manually',
      };
      row.checked = false;
      row.applied = true;
      row.existing = iconName;
      const settings = this.plugin.getSettings();
      settings.aiDeferredFolders = settings.aiDeferredFolders.filter(
        (path) => path !== row.path,
      );
      void this.plugin.saveIconFolderData();
      this.renderDeferred();
      this.renderList();
    };
    picker.open();
  }

  private updateSummary(): void {
    if (this.rows.length === 0) {
      this.summaryEl.setText('');
      return;
    }
    const suggested = this.rows.filter((row) => row.suggestion.icon).length;
    const checked = this.rows.filter(
      (row) => row.checked && row.suggestion.icon,
    ).length;
    this.summaryEl.setText(
      `目标 ${this.rows.length} 个文件夹 · 建议 ${suggested} 个 · 已选 ${checked} 个 · 待处理 ${this.rows.length - suggested} 个`,
    );
  }

  private updateButtons(): void {
    if (this.generating) {
      this.generateButton?.setDisabled(true);
      this.applyButton?.setDisabled(true);
      this.stopButton?.setDisabled(false);
      return;
    }
    this.generateButton?.setDisabled(false);
    this.stopButton?.setDisabled(true);
    this.applyButton?.setDisabled(
      !this.rows.some(
        (row) => row.checked && !row.applied && row.suggestion.icon,
      ),
    );
  }

  private setStatus(message: string): void {
    this.statusEl.setText(message);
  }
}

/** 供设置页读取待处理数量 / Deferred count for the settings page. */
export function deferredFolderCount(settings: IconFolderSettings): number {
  return settings.aiDeferredFolders.length;
}
