import {
  SecretComponent,
  Setting,
  type ButtonComponent,
  type DropdownComponent,
} from 'obsidian';
import IconFolderSetting from './iconFolderSetting';
import type IconizePlugin from '@app/main';
import AiFolderIconsModal, {
  deferredFolderCount,
} from '@app/ui/ai-folder-icons-modal';
import {
  aiComplete,
  aiListModels,
  isAiAborted,
  type AiModelInfo,
} from '@app/lib/ai-client';
import {
  buildAiConfig,
  configuredSecretId,
  getAiApiKey,
  getSecretStorage,
  isSecretEncryptionAvailable,
  saveAiLocalKey,
  saveAiSecretId,
} from '@app/lib/ai-config';
import { logger } from '@app/lib/logger';

/**
 * AI 图标助手设置 / AI icon assistant settings.
 *
 * 用户只填写地址、模型和密钥；协议由客户端探测，不提供容易选错的下拉框。
 * 设置改动在输入时就写进内存并自动保存；模型可以从接口读取成下拉菜单。
 *
 * Users enter only the URL, model and key; the protocol is detected, so there is no
 * easy-to-get-wrong protocol dropdown. Edits update memory on input and save
 * automatically; models can be loaded from the API into a select menu.
 */
export default class AiAssistantSetting extends IconFolderSetting {
  private urlField?: HTMLInputElement;
  private modelField?: HTMLInputElement;
  private saveStatusEl?: HTMLElement;
  private testStatusEl?: HTMLElement;
  private fetchStatusEl?: HTMLElement;
  private fetchButton?: ButtonComponent;
  private fetchStopButton?: ButtonComponent;
  private testStopButton?: ButtonComponent;
  private fetchController: AbortController | null = null;
  private testController: AbortController | null = null;
  private modelSelect?: DropdownComponent;
  private models: AiModelInfo[] = [];
  private fetchedUrl = '';
  private fetching = false;
  private saveSequence = 0;

  /** 设置页被重建时停止所有在飞的 AI 请求 / Stop in-flight AI requests when the page is rebuilt. */
  dispose(): void {
    this.fetchController?.abort();
    this.testController?.abort();
    this.fetchController = null;
    this.testController = null;
  }

  private stopFetch(): void {
    if (!this.fetchController) return;
    this.fetchController.abort();
    this.setFetchStatus('正在停止… / Stopping…');
  }

  private stopTest(): void {
    // 测试在缺模型时会转去读取模型列表，这里的停止同时覆盖两种请求。
    // Test may switch to listing models when the model is missing; stop covers both.
    if (!this.testController && !this.fetchController) return;
    this.testController?.abort();
    this.fetchController?.abort();
    this.testStatusEl?.setText('正在停止… / Stopping…');
  }

  constructor(
    plugin: IconizePlugin,
    containerEl: HTMLElement,
    /** 重建设置页；关闭 AI 弹窗后刷新待处理计数。 / Rebuild the page after the AI modal closes. */
    private refresh?: () => void,
  ) {
    super(plugin, containerEl);
  }

  display(): void {
    const settings = this.plugin.getSettings();

    this.containerEl.createEl('p', {
      cls: 'iconize-ai-disclosure',
      text: 'AI 功能会把文件夹路径、图标 ID 和搜索描述发送到你填写的 API 地址；插件不做遥测。密钥只保存在本机（密钥库或本机应用存储），不会写进 data.json。',
    });
    this.saveStatusEl = this.containerEl.createEl('p', {
      cls: 'iconize-ai-save-status',
      attr: { role: 'status', 'aria-live': 'polite' },
      text: '修改会自动保存 / Changes save automatically',
    });

    new Setting(this.containerEl)
      .setName('API 链接 / API URL')
      .setDesc(
        '可填基础地址或完整端点，例如 https://api.openai.com/v1 、https://api.anthropic.com/v1 或任意兼容网关。OpenAI 与 Anthropic 协议会自动识别，哪个能用就用哪个。',
      )
      .addText((text) => {
        this.urlField = text.inputEl;
        text
          .setPlaceholder('https://api.openai.com/v1')
          .setValue(settings.aiApiUrl);
        const commit = () => {
          const value = text.getValue().trim();
          if (value !== settings.aiApiUrl) {
            settings.aiApiUrl = value;
            // 地址变了，旧模型列表不再对应当前接口。
            // The URL changed, so the previous model list no longer belongs to it.
            if (this.fetchedUrl && this.fetchedUrl !== value)
              this.resetModelList();
            this.queueSave();
          }
        };
        // input 覆盖键入，change/blur 覆盖粘贴后立即离开或 IME 结束未触发 input 的情况。
        // `input` covers typing; change/blur covers paste-then-leave and IME edge cases.
        text.onChange(commit);
        text.inputEl.addEventListener('change', commit);
        text.inputEl.addEventListener('blur', commit);
      });

    const modelSetting = new Setting(this.containerEl)
      .setName('模型 / Model')
      .setDesc(
        '可以手动填写，也可以从 API 链接读取可用模型后选择；插件不猜测模型名。',
      )
      .addText((text) => {
        this.modelField = text.inputEl;
        text
          .setPlaceholder('点击右侧“获取”或手动填写')
          .setValue(settings.aiModel);
        const commit = () => {
          const value = text.getValue().trim();
          if (value !== settings.aiModel) {
            settings.aiModel = value;
            if (this.modelSelect && this.models.some((m) => m.id === value))
              this.modelSelect.setValue(value);
            this.queueSave();
          }
        };
        text.onChange(commit);
        text.inputEl.addEventListener('change', commit);
        text.inputEl.addEventListener('blur', commit);
      });
    modelSetting.addButton((button) => {
      this.fetchStopButton = button;
      button
        .setButtonText('停止 / Stop')
        .setDisabled(true)
        .onClick(() => this.stopFetch());
    });
    modelSetting.addButton((button) => {
      this.fetchButton = button;
      button
        .setButtonText('获取模型 / Fetch')
        .setTooltip(
          '从上面的 API 链接读取模型列表 / List models from the API URL',
        )
        .onClick(() => void this.fetchModels(false));
    });

    new Setting(this.containerEl)
      .setName('可用模型 / Available models')
      .setDesc('点击模型行的“获取模型”后，从接口返回的列表中选择。')
      .addDropdown((dropdown) => {
        this.modelSelect = dropdown;
        dropdown
          .addOption('', '尚未获取 / Not fetched')
          .setDisabled(true)
          .onChange((value) => {
            if (value) this.applyModel(value);
          });
      });
    this.fetchStatusEl = this.containerEl.createEl('p', {
      cls: 'iconize-ai-fetch-status',
      attr: { role: 'status', 'aria-live': 'polite' },
    });

    this.renderApiKey();
    this.renderCatalogLimit();
    this.renderSemanticToggle();
    this.renderSaveNow();
    this.renderActions();
    this.updateSaveStatus();
  }

  /** 把界面上的文本写进设置，测试/开始前调用。 / Commits the on-screen fields before actions. */
  private commitFields(): void {
    const settings = this.plugin.getSettings();
    if (this.urlField) settings.aiApiUrl = this.urlField.value.trim();
    if (this.modelField) settings.aiModel = this.modelField.value.trim();
  }

  /** 自动保存并显示结果 / Saves automatically and reports the outcome. */
  private queueSave(): void {
    const sequence = ++this.saveSequence;
    this.saveStatusEl?.setText('保存中 / Saving…');
    void this.plugin
      .saveIconFolderData()
      .then(() => {
        if (sequence !== this.saveSequence) return;
        this.updateSaveStatus();
      })
      .catch((error: unknown) => {
        logger.error('[Iconize] AI settings save failed:', undefined, error);
        if (sequence === this.saveSequence)
          this.saveStatusEl?.setText('保存失败 / Save failed');
      });
  }

  private updateSaveStatus(): void {
    if (!this.saveStatusEl) return;
    const status = this.plugin.getConfigurationStatus();
    const failed =
      status.includes('最近保存失败') || status.includes('读取失败');
    this.saveStatusEl.setText(
      failed
        ? '保存失败 / Save failed — 请查看“配置诊断与恢复”'
        : '已保存 / Saved',
    );
    this.saveStatusEl.toggleClass('is-error', failed);
  }

  /** 读取模型列表并填入 select / Loads the model list into the select. */
  private async fetchModels(auto: boolean): Promise<void> {
    if (this.fetching) return;
    this.commitFields();
    const settings = this.plugin.getSettings();
    const url = settings.aiApiUrl.trim();
    const apiKey = getAiApiKey(this.plugin.app);
    if (!url) {
      this.setFetchStatus('请先填写 API 链接 / Fill the API URL first');
      return;
    }
    if (!apiKey) {
      this.setFetchStatus('请先设置 API 密钥 / Set the API key first');
      return;
    }

    const controller = new AbortController();
    this.fetchController = controller;
    this.fetching = true;
    this.fetchButton?.setDisabled(true);
    this.fetchStopButton?.setDisabled(false);
    this.setFetchStatus('正在读取模型列表… / Loading models…');
    try {
      const models = await aiListModels(
        { apiUrl: url, apiKey },
        {
          timeoutMs: 20000,
          signal: controller.signal,
        },
      );
      this.models = models;
      this.fetchedUrl = url;
      this.populateModelSelect();
      if (models.length === 1 && !settings.aiModel)
        this.applyModel(models[0].id);
      this.setFetchStatus(
        `已读取 ${models.length} 个模型，请选择或手动填写。/ ${models.length} models loaded.`,
      );
    } catch (error) {
      if (isAiAborted(error)) {
        this.setFetchStatus('已停止 / Stopped');
        if (auto) this.testStatusEl?.setText('已停止 / Stopped');
      } else {
        logger.error('[Iconize] Could not list AI models:', undefined, error);
        this.setFetchStatus(
          error instanceof Error
            ? `读取失败 / Failed: ${error.message.slice(0, 300)}`
            : '读取失败 / Failed',
        );
        if (auto) {
          this.testStatusEl?.setText(
            error instanceof Error
              ? `模型列表读取失败：${error.message.slice(0, 240)}`
              : '模型列表读取失败',
          );
        }
      }
    } finally {
      if (this.fetchController === controller) this.fetchController = null;
      this.fetching = false;
      this.fetchButton?.setDisabled(false);
      this.fetchStopButton?.setDisabled(true);
    }
  }

  private populateModelSelect(): void {
    const dropdown = this.modelSelect;
    if (!dropdown) return;
    dropdown.selectEl.empty();
    dropdown.addOption('', '选择模型 / Choose a model');
    for (const model of this.models) {
      dropdown.addOption(
        model.id,
        model.label ? `${model.id} — ${model.label}` : model.id,
      );
    }
    dropdown.setDisabled(this.models.length === 0);
    const current = this.plugin.getSettings().aiModel.trim();
    dropdown.setValue(
      this.models.some((model) => model.id === current) ? current : '',
    );
  }

  private resetModelList(): void {
    this.models = [];
    this.fetchedUrl = '';
    const dropdown = this.modelSelect;
    if (!dropdown) return;
    dropdown.selectEl.empty();
    dropdown.addOption('', '尚未获取 / Not fetched');
    dropdown.setDisabled(true);
  }

  private applyModel(modelId: string): void {
    this.plugin.getSettings().aiModel = modelId;
    if (this.modelField) this.modelField.value = modelId;
    this.queueSave();
    this.testStatusEl?.setText(`已选择模型 ${modelId} / Model selected`);
  }

  private setFetchStatus(message: string): void {
    this.fetchStatusEl?.setText(message);
  }

  /** 密钥只存本机：密钥库优先，旧版本用本机应用存储。 / Device-local only: keychain, or app storage. */
  private renderApiKey(): void {
    const app = this.plugin.app;
    const storage = getSecretStorage(app);
    const setting = new Setting(this.containerEl).setName('API 密钥 / API key');

    if (storage) {
      setting.setDesc(
        isSecretEncryptionAvailable(app)
          ? '密钥保存在系统密钥库，不会写进 data.json；密钥库按设备保存，其他设备需要各自填写一次。'
          : '系统密钥库当前未加密；插件仍不会把密钥写进 data.json。密钥按设备保存。',
      );
      // 打开设置时就把旧版本机密钥迁进密钥库，组件初始化即可看到已有条目。
      // Migrate an old local key when the settings open, so the component sees the entry.
      getAiApiKey(app);
      const component = new SecretComponent(app, setting.controlEl);
      component.setValue(configuredSecretId(app)).onChange((secretId) => {
        // 组件移除密钥时会回调 null；只记录条目名，密钥值始终留在密钥库。
        // The component reports null when removed; only the entry name is remembered.
        saveAiSecretId(app, secretId || null);
        this.resetModelList();
        this.saveStatusEl?.setText(
          '密钥已保存在本机 / Key stored on this device',
        );
      });
      return;
    }

    setting.setDesc(
      '此 Obsidian 版本没有密钥库；密钥保存在本机应用存储（未加密，不会同步），不会写进 data.json。升级 Obsidian 后首次读取会自动迁移进密钥库。',
    );
    setting.addText((text) => {
      text.inputEl.type = 'password';
      text.inputEl.autocomplete = 'off';
      text.inputEl.spellcheck = false;
      text.inputEl.setAttribute('aria-label', 'API 密钥 / API key');
      text.setValue(getAiApiKey(app));
      // 用 onChange 而不是 change：关闭设置页时未失焦的输入也不会丢。
      // `onChange` rather than `change`, so closing the tab without blurring still saves.
      text.onChange((raw) => {
        saveAiLocalKey(app, raw.trim() || null);
        this.resetModelList();
        this.saveStatusEl?.setText(
          '密钥已保存在本机 / Key stored on this device',
        );
      });
    });
  }

  private renderCatalogLimit(): void {
    const settings = this.plugin.getSettings();
    new Setting(this.containerEl)
      .setName('候选图标上限 / Catalog limit')
      .setDesc(
        '每次发送给模型的图标 ID 数量，范围 200–2500。越大越可能命中细分图标，但请求更慢、费用更高。',
      )
      .addText((text) => {
        text.inputEl.type = 'number';
        text.inputEl.min = '200';
        text.inputEl.max = '2500';
        text.inputEl.step = '100';
        text.inputEl.setAttribute('aria-label', '候选图标上限 / Catalog limit');
        text.setValue(String(settings.aiCatalogLimit));
        text.inputEl.addEventListener('input', () => {
          text.inputEl.setCustomValidity('');
          text.inputEl.removeAttribute('aria-invalid');
          const value = Number(text.getValue());
          if (Number.isInteger(value) && value >= 200 && value <= 2500) {
            settings.aiCatalogLimit = value;
            this.queueSave();
          }
        });
        text.inputEl.addEventListener('change', () => {
          const value = Number(text.getValue());
          if (!Number.isInteger(value) || value < 200 || value > 2500) {
            text.inputEl.setCustomValidity('请输入 200–2500 的整数。');
            text.inputEl.setAttribute('aria-invalid', 'true');
            text.inputEl.reportValidity();
            return;
          }
          settings.aiCatalogLimit = value;
          this.queueSave();
        });
      });
  }

  private renderSemanticToggle(): void {
    const settings = this.plugin.getSettings();
    new Setting(this.containerEl)
      .setName('搜索时自动语义扩展 / Auto semantic search')
      .setDesc(
        '开启后，图标检索器在停止输入约 1 秒后请求一次 AI，把描述扩写成关键词并按相关性排列；关闭后仍可点击搜索框旁的 AI 按钮手动触发。',
      )
      .addToggle((toggle) =>
        toggle.setValue(settings.aiSemanticSearch).onChange((value) => {
          settings.aiSemanticSearch = value;
          this.queueSave();
        }),
      );
  }

  private renderSaveNow(): void {
    new Setting(this.containerEl)
      .setName('立即保存 / Save now')
      .setDesc('设置会在输入时自动保存；此按钮用于立即写入并确认结果。')
      .addButton((button) =>
        button.setButtonText('保存 / Save').onClick(async () => {
          this.commitFields();
          button.setDisabled(true);
          this.saveStatusEl?.setText('保存中 / Saving…');
          try {
            await this.plugin.saveConfigurationNow();
          } finally {
            button.setDisabled(false);
            this.updateSaveStatus();
          }
        }),
      );
  }

  /** 缺失字段的明确提示 / Names the missing fields instead of listing all three. */
  private missingFields(): string[] {
    const settings = this.plugin.getSettings();
    const missing: string[] = [];
    if (!settings.aiApiUrl.trim()) missing.push('API 链接 / URL');
    if (!settings.aiModel.trim()) missing.push('模型 / Model');
    if (!getAiApiKey(this.plugin.app)) missing.push('API 密钥 / Key');
    return missing;
  }

  private renderActions(): void {
    this.testStatusEl = this.containerEl.createEl('p', {
      cls: 'iconize-ai-test-status',
      attr: { role: 'status', 'aria-live': 'polite' },
    });

    new Setting(this.containerEl)
      .setName('连接测试 / Test connection')
      .setDesc('发送一次最小请求；协议会自动尝试。')
      .addButton((button) => {
        this.testStopButton = button;
        button
          .setButtonText('停止 / Stop')
          .setDisabled(true)
          .onClick(() => this.stopTest());
      })
      .addButton((button) =>
        button.setButtonText('测试 / Test').onClick(async () => {
          this.commitFields();
          button.setDisabled(true);
          const missing = this.missingFields();
          if (missing.length > 0) {
            this.testStatusEl?.setText(
              `请填写：${missing.join('、')} / Missing: ${missing.join(', ')}`,
            );
            // 只差模型时顺手读取模型列表，直接给出可选菜单。
            // When only the model is missing, fetch the list right away.
            const settings = this.plugin.getSettings();
            if (
              settings.aiApiUrl.trim() &&
              getAiApiKey(this.plugin.app) &&
              !settings.aiModel.trim()
            ) {
              this.testStopButton?.setDisabled(false);
              await this.fetchModels(true);
              this.testStopButton?.setDisabled(true);
            }
            button.setDisabled(false);
            return;
          }
          this.testStatusEl?.setText('正在测试 / Testing…');
          const controller = new AbortController();
          this.testController = controller;
          this.testStopButton?.setDisabled(false);
          try {
            const config = buildAiConfig(
              this.plugin.app,
              this.plugin.getSettings(),
            );
            if (!config) {
              this.testStatusEl?.setText(
                '配置仍不完整 / Configuration is still incomplete',
              );
              return;
            }
            const text = await aiComplete(config, {
              system: 'Reply with the single word: ok',
              user: 'ping',
              // 推理模型会先消耗推理 token；8 太小，内容可能为空。
              // Reasoning models spend tokens before content; 8 can leave content empty.
              maxTokens: 64,
              timeoutMs: 20000,
              signal: controller.signal,
            });
            this.testStatusEl?.setText(
              `连接成功 / Connection OK: ${text.trim().slice(0, 40)}`,
            );
          } catch (error) {
            if (isAiAborted(error)) {
              this.testStatusEl?.setText('已停止 / Stopped');
            } else {
              logger.error(
                '[Iconize] AI connection test failed:',
                undefined,
                error,
              );
              this.testStatusEl?.setText(
                error instanceof Error
                  ? `连接失败 / Failed: ${error.message.slice(0, 300)}`
                  : '连接失败 / Failed',
              );
            }
          } finally {
            if (this.testController === controller) this.testController = null;
            this.testStopButton?.setDisabled(true);
            button.setDisabled(false);
          }
        }),
      );

    new Setting(this.containerEl)
      .setName('自动设置文件夹图标 / Assign folder icons')
      .setDesc(
        '每个文件夹先取概率最大的图标，再为没把握的文件夹尝试最接近的图标；仍不确定的进入待处理队列。',
      )
      .addButton((button) =>
        button
          .setButtonText('开始 / Start')
          .setCta()
          .onClick(() => {
            this.commitFields();
            // 交给设置页整体重建；直接调本组件的 display 会在页尾追加副本。
            // Let the settings tab rebuild; calling this section's display would append a
            // second copy at the end of the page.
            new AiFolderIconsModal(this.plugin, 'missing', this.refresh).open();
          }),
      );

    const deferred = deferredFolderCount(this.plugin.getSettings());
    new Setting(this.containerEl)
      .setName('待处理文件夹 / Deferred folders')
      .setDesc(
        deferred > 0
          ? `上次仍有 ${deferred} 个文件夹没有合适的图标，可以只处理这些文件夹。`
          : '当前没有待处理文件夹。',
      )
      .addButton((button) => {
        button
          .setButtonText('处理 / Process')
          .setDisabled(deferred === 0)
          .onClick(() => {
            this.commitFields();
            new AiFolderIconsModal(
              this.plugin,
              'deferred',
              this.refresh,
            ).open();
          });
      });
  }
}
