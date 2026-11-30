export type EmojiStyle = 'native' | 'twemoji';

export enum IconInTitlePosition {
  Above = 'above',
  Inline = 'inline',
}

export type LucideIconPackType = 'none' | 'custom' | 'native';

/**
 * 文档图标嵌入格式 / How icons are written into a document.
 *
 * `svg`：原始 SVG 标签；`data`：Base64 自包含图片；`file`：Iconize SVG 资源引用。
 * `svg`: raw SVG element; `data`: self-contained Base64 image; `file`: Iconize SVG asset.
 */
export type IconEmbedFormat = 'svg' | 'data' | 'file';

/** LLM 接口协议 / LLM API protocol. */
export type AiProvider = 'openai' | 'anthropic';

export interface ExtraMarginSettings {
  /**
   * Controls the extra margin on the top of the icon.
   * @default 0
   */
  top?: number;
  /**
   * Controls the extra margin on the right of the icon.
   * @default 4
   */
  right?: number;
  /**
   * Controls the extra margin on the bottom of the icon.
   * @default 0
   */
  bottom?: number;
  /**
   * Controls the extra margin on the left of the icon.
   * @default 0
   */
  left?: number;
}

export interface CustomRule {
  /**
   * Sets the actual rule of the custom rule. This can be in the form of a regex or a
   * string.
   */
  rule: string;
  /**
   * Sets the icon of the custom rule.
   */
  icon: string;
  /**
   * Controls the order of the custom rule. The lower the number, the more prioritized
   * the rule is. If two rules have the same order, the rule which was added first will
   * be prioritized.
   */
  order: number;
  /**
   * Sets the color of the icon for the custom rule. Setting this option to `null` will
   * use the default color of the theme.
   * @default null
   */
  color?: string;
  /**
   * Controls whether the rule should be applied to the whole file path or the file name.
   * @default false
   */
  useFilePath?: boolean;
  /**
   * Controls whether the rule should be applied to files, folders or both.
   * @default 'everything'
   */
  for?: 'everything' | 'files' | 'folders';
}

export interface IconFolderSettings {
  /** 正文标签自动转换 / Automatically convert prose shortcodes. */
  autoConvertIcons: boolean;
  /** 停止输入后的等待秒数 / Idle delay in seconds. */
  autoConvertDelay: number;
  /** 可移植图标输出格式 / Portable icon output format. */
  iconEmbedFormat: IconEmbedFormat;
  /**
   * The version of the settings which is used for migrations. This number should be
   * bumped up for every migration.
   */
  migrated: number;
  /**
   * Sets the path of where the icon packs are located and stored.
   * @default '.obsidian/icons'
   */
  iconPacksPath: string;
  /**
   * Controls the font size of the icons.
   * @default 16
   */
  fontSize: number;
  /**
   * Sets the style of the emoji. The option `none` means that no emojis will be used.
   * @default 'native'
   */
  emojiStyle: EmojiStyle;
  /**
   * Sets the overall color of all the icons. Setting this option to `null` will use the
   * default color of the theme.
   * @default null
   */
  iconColor: string | null;
  /**
   * Controls the extra margin around the icon.
   * @see ExtraMarginSettings
   */
  extraMargin: ExtraMarginSettings;
  /**
   * Stores the recently used icons.
   * @default []
   */
  recentlyUsedIcons: string[];
  /**
   * Controls the size of the recently used icons list which are displayed in the icon
   * picker.
   * @default 5
   */
  recentlyUsedIconsSize: number;
  /**
   * Stores the custom rules.
   * @see CustomRule
   * @default []
   */
  rules: CustomRule[];
  /**
   * Sets whether the plugin should show icons in the tabs when you open a file in your
   * vault. When no icon is set for the file, it will use the default file icon from
   * Obsidian.
   * @default false
   */
  iconInTabsEnabled: boolean;
  /**
   * Sets whether the plugin should show icons in the inline title of the currently open
   * file.
   * @default false
   */
  iconInTitleEnabled: boolean;
  /**
   * Sets the default position of the icon in the title of a file.
   * @default 'above'
   */
  iconInTitlePosition: IconInTitlePosition;
  /**
   * Sets whether the plugin should check in the background if icons are missing.
   * @default false
   */
  iconsBackgroundCheckEnabled: boolean;
  /**
   * Sets whether the plugin should add icons based on the `icon` frontmatter attribute.
   * @default false
   */
  iconInFrontmatterEnabled: boolean;
  /**
   * Sets the name of the frontmatter field which contains the icon.
   * @default 'icon'
   */
  iconInFrontmatterFieldName: string;
  /**
   * Sets the name of the frontmatter field which contains the color of the icon.
   * @default 'iconColor'
   */
  iconColorInFrontmatterFieldName: string;
  /**
   * Sets whether the plugin should be able to show icons in the editor while
   * editing notes.
   * @default true
   */
  iconsInNotesEnabled: boolean;
  /**
   * Sets whether the plugin should be able to show icons in the links.
   * @default true
   */
  iconsInLinksEnabled: boolean;
  /**
   * Sets the icon identifier used in notes.
   * @default ':'
   */
  iconIdentifier: string;
  /**
   * Specifies which Lucide icon pack to use.
   * - 'none': Don't use any Lucide icon pack
   * - 'native': Use the native Lucide icon pack
   * - 'custom': Use a custom Lucide icon pack
   * @default 'native'
   */
  lucideIconPackType: LucideIconPackType;
  /**
   * Sets whether the plugin should be in debug mode. This will enable more logging
   * in the console.
   */
  debugMode?: boolean;
  /**
   * Adds icons to internal plugins such as the bookmarks and outline plugins.
   * This is experimental.
   * @default false
   */
  useInternalPlugins?: boolean;
  /** 在 Notebook Navigator 中提供图标与菜单。 / Show icons and menu actions in Notebook Navigator. */
  notebookNavigatorEnabled: boolean;
  // ===== AI 辅助 / AI assistance =====
  /** 基础地址或完整端点；协议自动探测。 / Base URL or full endpoint; protocol is auto-detected. */
  aiApiUrl: string;
  /** 模型名称，由用户填写。 / Model name supplied by the user. */
  aiModel: string;
  /** 图标检索器是否默认使用语义扩展。 / Whether the picker expands queries semantically. */
  aiSemanticSearch: boolean;
  /** 每次发送给模型的图标数量上限。 / Upper bound of icon IDs sent to the model per run. */
  aiCatalogLimit: number;
  /** 上次未能确定、留待后续处理的文件夹。 / Folders deferred from the last run. */
  aiDeferredFolders: string[];
  // 密钥本身不进入配置：1.11.4+ 用系统密钥库，旧版本用本机应用存储。
  // Keys never enter the config: the keychain on 1.11.4+, local app storage otherwise.
  // ===== END AI =====
  // ===== PATCHED: 自定义配置文件目录 + Folder note 图标继承 / 双向同步 =====
  /**
   * Path of the config file that stores the plugin data (icons, rules, settings).
   * @default '.obsidian/plugins/obsidian-icon-folder/data.json'
   */
  configFilePath?: string;
  /** Values explicitly removed by the user, for safe cross-device deletion. */
  configRemovals?: Record<string, unknown>;
  /** Per-item edit clocks and deletion tombstones for union / latest-item merging. */
  configItemVersions?: Record<
    string,
    {
      updatedAt: number;
      writer: string;
      value?: unknown;
      deleted?: boolean;
    }
  >;
  /**
   * Automatically inherit each folder note icon from its parent folder.
   * @default false
   */
  inheritFolderNoteIconEnabled?: boolean;
  /**
   * Bidirectionally sync folder <-> folder note icon records in data.json.
   * @default false
   */
  bidirectionalFolderNoteIconSyncEnabled?: boolean;
  /**
   * Filename (without extension) of folder notes. Empty means use the folder's own name.
   * @default ''
   */
  folderNoteName?: string;
  /**
   * Installed plugin id used to import the folder note name.
   * @default ''
   */
  folderNotePluginId?: string;
  // ===== END PATCH =====
}

export const DEFAULT_SETTINGS: IconFolderSettings = {
  autoConvertIcons: false,
  autoConvertDelay: 10,
  iconEmbedFormat: 'data',
  migrated: 2,
  iconPacksPath: '.obsidian/icons',
  fontSize: 16,
  emojiStyle: 'native',
  iconColor: null,
  recentlyUsedIcons: [],
  recentlyUsedIconsSize: 5,
  rules: [],
  extraMargin: {
    top: 0,
    right: 4,
    bottom: 0,
    left: 0,
  },
  iconInTabsEnabled: false,
  iconInTitleEnabled: false,
  iconInTitlePosition: IconInTitlePosition.Above,
  iconInFrontmatterEnabled: false,
  iconInFrontmatterFieldName: 'icon',
  iconColorInFrontmatterFieldName: 'iconColor',
  iconsBackgroundCheckEnabled: false,
  iconsInNotesEnabled: true,
  iconsInLinksEnabled: true,
  iconIdentifier: ':',
  lucideIconPackType: 'native',
  debugMode: false,
  useInternalPlugins: false,
  notebookNavigatorEnabled: true,
  // ===== AI 辅助 / AI assistance =====
  aiApiUrl: '',
  aiModel: '',
  aiSemanticSearch: false,
  aiCatalogLimit: 1500,
  aiDeferredFolders: [],
  // ===== END AI =====
  // ===== PATCHED: 自定义配置文件目录 + Folder note 图标继承 / 双向同步 =====
  configFilePath: '.obsidian/plugins/obsidian-icon-folder/data.json',
  inheritFolderNoteIconEnabled: false,
  bidirectionalFolderNoteIconSyncEnabled: false,
  folderNoteName: '',
  folderNotePluginId: '',
  // ===== END PATCH =====
};
