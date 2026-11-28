import config from '@app/config';
import IconizePlugin from '@app/main';
import { logger } from '@app/lib/logger';
import style from './style';
import svg from './svg';
import emoji from '@app/emoji';
import { sanitizeHTMLToDom } from 'obsidian';
import {
  getSvgFromLoadedIcon,
  nextIdentifier,
} from '@app/icon-pack-manager/util';

// 每次绘制均有独立身份；旧解析结果不得覆盖较新的请求。 / Each render invalidates older asynchronous results.
const renderRequests = new WeakMap<HTMLElement, object>();
const coloredNodes = new WeakSet<HTMLElement>();

/**
 * Removes the `iconize-icon` icon node from the provided HTMLElement.
 * @param el HTMLElement from which the icon node will be removed.
 */
const removeIconInNode = (el: HTMLElement): void => {
  const iconNode = el.querySelector('.iconize-icon');
  if (!iconNode) {
    return;
  }

  iconNode.remove();
};

/**
 * 清掉节点上的图标身份 / Clears a node's icon identity.
 *
 * 与 `applyIconContent` 的登记相对：节点不再由我们绘制时（该路径没有图标、图标被移除），
 * 身份与悬停提示都必须一并撤掉。留着标记的话，按该属性查询的逻辑（图标缺失检查）会把这个
 * 节点当成那个图标的容器，把它覆盖回去——显示的就不是当前文件该有的东西了。
 *
 * The counterpart of the stamping in `applyIconContent`: once a node is no longer painted by
 * us (no icon for that path, or the icon was removed), both the identity and the tooltip must
 * go. Left behind, `[data-icon=...]` queries (the missing-icon check) treat this node as that
 * icon's container and overwrite it back — showing something other than what it should.
 */
const clearIconIdentity = (node: HTMLElement): void => {
  renderRequests.delete(node);
  node.removeAttribute(config.ICON_ATTRIBUTE_NAME);
  node.removeAttribute('title');
};

interface RemoveOptions {
  /**
   * The container that will be used to remove the icon. If not defined, it will try to
   * find the path within the `document`.
   */
  container?: HTMLElement;
}

/**
 * Removes the 'iconize-icon' icon node from the HTMLElement corresponding
 * to the specified file path.
 * @param path File path for which the icon node will be removed.
 */
const removeIconInPath = (path: string, options?: RemoveOptions): void => {
  const node =
    options?.container ?? document.querySelector(`[data-path="${path}"]`);
  if (!node) {
    logger.warn(`Element with data path not found (path: ${path})`);
    return;
  }

  removeIconInNode(node);
};

interface SetIconForNodeOptions {
  color?: string;
  shouldApplyAllStyles?: boolean;
  /**
   * 是否把解析结果写入磁盘缓存 / Whether the resolved icon is written to the disk cache.
   *
   * 浏览图标拾取器会触及上千个图标，其中绝大多数只是预览，不该逐个落盘。
   * Browsing the picker touches thousands of icons that are only ever previewed.
   */
  persist?: boolean;
  /**
   * 是否把图标名写成节点的 `title`（悬停提示）/ Whether the icon name becomes the node's title.
   *
   * 默认开启，与文件浏览器等既有节点保持一致；建议列表里图标旁边已经写了名称，
   * 再挂一个重复的提示只是噪声，那里传 `false`。
   *
   * On by default, matching existing nodes such as the file explorer. Suggestions already
   * print the name next to the icon, where a duplicate tooltip is only noise.
   */
  applyTitle?: boolean;
}

/**
 * 把图标内容应用到节点上 / Applies icon content to a node.
 *
 * 同步与异步两条路径共用，避免样式逻辑散落成两份。
 * Shared by the synchronous and on-demand paths so the styling logic exists once.
 */
const applyIconContent = (
  plugin: IconizePlugin,
  content: string,
  node: HTMLElement,
  options: SetIconForNodeOptions,
  iconName: string,
): void => {
  let iconContent = options.shouldApplyAllStyles
    ? style.applyAll(plugin, content, node)
    : content;
  if (options.color) {
    node.setCssStyles({ color: options.color });
    coloredNodes.add(node);
    iconContent = svg.colorize(iconContent, options.color);
  } else if (coloredNodes.has(node)) {
    // applyAll 已恢复全局颜色；仅在未应用全局样式时清除旧覆盖。
    // applyAll restores the global color; otherwise remove the old override.
    if (!options.shouldApplyAllStyles) node.setCssStyles({ color: '' });
    coloredNodes.delete(node);
  }
  node.replaceChildren(sanitizeHTMLToDom(iconContent));
  if (options.applyTitle !== false) {
    node.setAttribute('title', iconName);
  }

  // 写入即登记身份：节点上的标记必须始终与它此刻渲染的图标一致。跨路径复用的节点（标签页
  // 最典型——同一个标签换文件时节点不变）若留着旧标记，该节点自己的异步结果回来时会因比对
  // 失败而被丢弃，于是永远停在旧图标上，显示的就不是当前文件了。
  // Stamping the identity is part of the write: the marker must always match what the node
  // renders right now. A node reused for another path — the tab header above all, whose node
  // survives a file switch — that kept a stale marker would fail the comparison when its own
  // async result arrives and would stay on the old icon, i.e. not the current file's.
  node.setAttribute(config.ICON_ATTRIBUTE_NAME, iconName);
};

/**
 * Sets an icon or emoji for an HTMLElement based on the specified icon name and color.
 * The function manipulates the specified node inline.
 *
 * 内存中没有该图标时会异步按需解析；未挂载的预览也可填充，与同步路径一致。
 * Resolve missing icons on demand, including detached previews, just like the synchronous path.
 *
 * @param plugin Instance of the IconizePlugin.
 * @param iconName Name of the icon or emoji to add.
 * @param node HTMLElement to which the icon or emoji will be added.
 * @param options Options for adjusting settings while the icon is being set.
 */
const setIconForNode = (
  plugin: IconizePlugin,
  iconName: string,
  node: HTMLElement,
  options?: SetIconForNodeOptions,
): void => {
  const request = {};
  renderRequests.set(node, request);
  options ??= {};
  options.shouldApplyAllStyles ??= true;

  // Gets the possible icon based on the icon name.
  const iconNextIdentifier = nextIdentifier(iconName);
  const possibleIcon = getSvgFromLoadedIcon(
    plugin,
    iconName.substring(0, iconNextIdentifier),
    iconName.substring(iconNextIdentifier),
  );

  if (possibleIcon) {
    applyIconContent(plugin, possibleIcon, node, options, iconName);
    return;
  }

  // 按需加载：图标在索引中但尚未解析时，异步取回后再填充。
  const resolver = plugin.iconResolver;
  if (resolver?.find(iconName)) {
    // 登记该节点当前代表哪个图标，作为异步回调的比对依据。每次请求都必须重写：节点可能已被
    // 复用去代表另一个图标，保留旧标记会让新图标的解析结果永远被丢弃（「有就不写」正是如此）。
    // Mark what the node currently stands for, so the async callback can compare against it.
    // Every request must rewrite it: the node may have been reused for a different icon, and
    // keeping the old marker makes the new icon's result get dropped forever — which is
    // exactly what the previous "write only when absent" did.
    node.setAttribute(config.ICON_ATTRIBUTE_NAME, iconName);

    resolver
      .resolve(iconName, { persist: options.persist ?? true })
      .then((icon) => {
        // 容器可能还在离屏构建，是否失效由请求身份判断，不能用挂载状态判断。
        // Containers may still be built off-document; request identity determines validity.
        if (!icon) {
          return;
        }
        // 节点可能已被复用去显示另一个图标——异步结果晚到时不能覆盖它。
        // The node may have been reused for a different icon; a late result must not
        // overwrite it.
        if (
          renderRequests.get(node) !== request ||
          node.getAttribute(config.ICON_ATTRIBUTE_NAME) !== iconName
        ) {
          return;
        }
        applyIconContent(plugin, icon.svgElement, node, options, iconName);
      })
      .catch((error) => {
        console.error(
          `[Iconize] Failed to resolve icon '${iconName}' on demand:`,
          error,
        );
      });
    return;
  }

  const parsedEmoji =
    emoji.parseEmoji(plugin.getSettings().emojiStyle, iconName) ?? iconName;
  applyIconContent(plugin, parsedEmoji, node, options, iconName);
};

interface CreateOptions {
  /**
   * The container that will be used to insert the icon. If not defined, it will try to
   * find the path within the `document`.
   */
  container?: HTMLElement;
  /**
   * The color that will be applied to the icon.
   */
  color?: string;
}

/**
 * Creates an icon node for the specified path and inserts it to the DOM.
 * @param plugin Instance of the IconizePlugin.
 * @param path Path for which the icon node will be created.
 * @param iconName Name of the icon or emoji to add.
 * @param color Optional color of the icon to add.
 */
const createIconNode = (
  plugin: IconizePlugin,
  path: string,
  iconName: string,
  options?: CreateOptions,
): void => {
  // Get the container from the provided options or try to find the node that has the
  // path from the document itself.
  const node =
    options?.container ?? document.querySelector(`[data-path="${path}"]`);
  if (!node) {
    logger.warn(`Element with data path not found (path: ${path})`);
    return;
  }

  // Get the folder or file title node.
  let titleNode = node.querySelector('.nav-folder-title-content');
  if (!titleNode) {
    titleNode = node.querySelector('.nav-file-title-content');

    if (!titleNode) {
      logger.warn(`Element with title node not found (path: ${path})`);
      return;
    }
  }

  let iconNode: HTMLDivElement = node.querySelector('.iconize-icon');
  // If the icon is already set in the path, we do not need to create a new div element.
  if (iconNode) {
    setIconForNode(plugin, iconName, iconNode, { color: options?.color });
  } else {
    // Creates a new icon node and inserts it to the DOM.
    iconNode = document.createElement('div');
    iconNode.setAttribute(config.ICON_ATTRIBUTE_NAME, iconName);
    iconNode.classList.add('iconize-icon');

    setIconForNode(plugin, iconName, iconNode, { color: options?.color });

    node.insertBefore(iconNode, titleNode);
  }
};

/**
 * Checks if the element has an icon node by checking if the element has a child with the
 * class `iconize-icon`.
 * @param element HTMLElement which will be checked if it has an icon.
 * @returns Boolean whether the element has an icon node or not.
 */
const doesElementHasIconNode = (element: HTMLElement): boolean => {
  return element.querySelector('.iconize-icon') !== null;
};

/**
 * Gets the icon name of the element if it has an icon node.
 * @param element HTMLElement parent which includes a node with the icon.
 * @returns String with the icon name if the element has an icon, `undefined` otherwise.
 */
const getIconFromElement = (element: HTMLElement): string | undefined => {
  const iconNode = element.querySelector('.iconize-icon');
  const existingIcon = iconNode?.getAttribute(config.ICON_ATTRIBUTE_NAME);
  return existingIcon;
};

const getIconNodeFromPath = (path: string): HTMLElement | undefined => {
  return document
    .querySelector(`[data-path="${path}"]`)
    ?.querySelector('[data-icon]');
};

export default {
  setIconForNode,
  createIconNode,
  doesElementHasIconNode,
  getIconFromElement,
  getIconNodeFromPath,
  removeIconInNode,
  removeIconInPath,
  clearIconIdentity,
};
