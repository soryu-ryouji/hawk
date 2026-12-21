import { folderPickerCollapsed } from './preferences';
import {
  folderEntries,
  searchFolderEntries,
  visibleFolderEntries,
  type FolderEntry,
  type FolderView,
} from './folders';
import styles from './folder-picker.css?raw';

export type FolderChoice = { kind: 'folder'; path: string } | { kind: 'create'; name: string };

type PickerItem =
  | { kind: 'root' }
  | { kind: 'folder'; entry: FolderEntry; flat: boolean }
  | { kind: 'create'; name: string };

const FOLDER_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>';
const CHEVRON_ICON =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 4 4 4-4 4"/></svg>';
const PLUS_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';

/**
 * Eagle 式文件夹选择器：最近项置顶，完整树默认展开；搜索时压平层级并显示直接父级。
 * 返回空路径表示根目录，null 表示取消；create 由调用方通过 background 建目录。
 */
export function openFolderPicker(data: FolderView, selectedPath = '', signal?: AbortSignal): Promise<FolderChoice | null> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(null);
      return;
    }
    const collapsed = new Set<string>();
    const host = document.createElement('div');
    host.setAttribute('data-hawk-folder-picker', '');
    const shadow = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = styles;
    const dialog = document.createElement('dialog');
    dialog.className = 'folder-picker';
    dialog.setAttribute('aria-label', '选择文件夹');
    dialog.style.visibility = 'hidden';
    dialog.innerHTML = `
      <header>
        <div class="heading"><strong>选择文件夹</strong><small></small></div>
        <button class="close" type="button" aria-label="关闭">×</button>
      </header>
      <div class="search-wrap"><input class="search" type="search" placeholder="搜索文件夹" autocomplete="off" /></div>
      <div class="folder-list" role="tree" aria-label="文件夹"></div>
      <footer><span>↑↓ 移动</span><span>← → 折叠 / 展开</span><span>Enter 选择</span></footer>`;
    shadow.append(style, dialog);
    const target = dialog.querySelector<HTMLElement>('small')!;
    const input = dialog.querySelector<HTMLInputElement>('.search')!;
    const list = dialog.querySelector<HTMLElement>('.folder-list')!;
    target.textContent = data.targetLabel;

    let items: PickerItem[] = [];
    let activeIndex = 0;
    let settled = false;

    function finish(choice: FolderChoice | null) {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolve(choice);
      dialog.close();
    }
    const onAbort = () => finish(null);
    signal?.addEventListener('abort', onAbort, { once: true });

    function section(label: string): HTMLElement {
      const element = document.createElement('div');
      element.className = 'folder-section';
      element.textContent = label;
      return element;
    }

    function addItem(item: PickerItem) {
      items.push(item);
      const index = items.length - 1;
      const row = document.createElement('div');
      row.className = 'folder-row';
      row.id = `hawk-folder-${index}`;
      row.dataset.index = String(index);
      row.setAttribute('role', 'treeitem');
      row.addEventListener('mousemove', () => {
        if (index !== activeIndex) setActive(index);
      });
      row.addEventListener('click', () => choose(item));

      if (item.kind === 'create') {
        row.classList.add('folder-create');
        row.dataset.create = item.name;
        row.innerHTML = `<span class="folder-disclosure"></span>${PLUS_ICON}<span class="folder-name"></span>`;
        row.querySelector('.folder-name')!.textContent = `新建文件夹“${item.name}”`;
      } else {
        const node = item.kind === 'root' ? data.folders : item.entry.node;
        const depth = item.kind === 'folder' && !item.flat ? item.entry.depth : 0;
        const hasChildren = item.kind === 'folder' && node.children.length > 0;
        const isCollapsed = hasChildren && collapsed.has(node.path);
        row.dataset.path = node.path;
        row.dataset.kind = item.kind;
        row.style.setProperty('--depth', String(Math.min(depth, 8)));
        row.title = node.path || `${data.targetLabel} · 根目录`;
        row.setAttribute('aria-level', String(depth + 1));
        row.setAttribute('aria-selected', String(node.path === selectedPath));
        if (hasChildren && !item.flat) row.setAttribute('aria-expanded', String(!isCollapsed));

        const disclosure = document.createElement('button');
        disclosure.type = 'button';
        disclosure.tabIndex = -1;
        disclosure.className = 'folder-disclosure';
        disclosure.setAttribute('aria-label', isCollapsed ? '展开' : '折叠');
        if (hasChildren && item.kind === 'folder' && !item.flat) {
          disclosure.innerHTML = CHEVRON_ICON;
          disclosure.classList.toggle('collapsed', isCollapsed);
          disclosure.addEventListener('click', (event) => {
            event.stopPropagation();
            toggle(node.path);
          });
        } else {
          disclosure.disabled = true;
        }
        row.appendChild(disclosure);
        row.insertAdjacentHTML('beforeend', FOLDER_ICON);
        const name = document.createElement('span');
        name.className = 'folder-name';
        name.textContent = item.kind === 'root' ? '根目录' : node.name;
        row.appendChild(name);
        if (item.kind === 'folder' && item.entry.parent) {
          const parent = document.createElement('span');
          parent.className = 'folder-parent';
          parent.textContent = item.entry.parent.name;
          row.appendChild(parent);
        }
      }
      list.appendChild(row);
    }

    function render(preserveScroll = false) {
      const scrollTop = list.scrollTop;
      const keyword = input.value.trim();
      items = [];
      list.innerHTML = '';
      if (!keyword) {
        addItem({ kind: 'root' });
        if (data.recent.length) {
          const byPath = new Map(folderEntries(data.folders).map((entry) => [entry.node.path, entry]));
          const entries = data.recent
            .slice(0, 5)
            .map((node) => byPath.get(node.path))
            .filter((entry): entry is FolderEntry => entry !== undefined);
          if (entries.length) {
            list.appendChild(section('最近使用'));
            for (const entry of entries) addItem({ kind: 'folder', entry, flat: true });
          }
        }
        if (data.folders.children.length) {
          list.appendChild(section('全部文件夹'));
          for (const entry of visibleFolderEntries(data.folders, collapsed)) addItem({ kind: 'folder', entry, flat: false });
        }
      } else {
        const matches = searchFolderEntries(data.folders, keyword);
        const recentPaths = new Set(data.recent.slice(0, 5).map((node) => node.path));
        const recent = matches.filter(({ node }) => recentPaths.has(node.path));
        const rest = matches.filter(({ node }) => !recentPaths.has(node.path));
        if (recent.length) {
          list.appendChild(section('最近使用'));
          for (const entry of recent) addItem({ kind: 'folder', entry, flat: true });
        }
        if (rest.length) {
          list.appendChild(section('搜索结果'));
          for (const entry of rest) addItem({ kind: 'folder', entry, flat: true });
        }
        if (!matches.some(({ node }) => node.name === keyword)) addItem({ kind: 'create', name: keyword });
      }
      if (!items.length) {
        const empty = document.createElement('div');
        empty.className = 'folder-empty';
        empty.textContent = '没有匹配的文件夹';
        list.appendChild(empty);
      }
      const selected = items.findIndex((item) => item.kind !== 'create' && (item.kind === 'root' ? selectedPath === '' : item.entry.node.path === selectedPath));
      activeIndex = keyword && items.length ? 0 : Math.max(0, selected);
      setActive(activeIndex);
      list.scrollTop = preserveScroll ? scrollTop : 0;
    }

    function setActive(index: number, scroll = false) {
      if (!items.length) return;
      activeIndex = Math.max(0, Math.min(index, items.length - 1));
      for (const row of list.querySelectorAll('.folder-row')) row.classList.remove('active');
      const active = list.querySelector<HTMLElement>(`.folder-row[data-index="${activeIndex}"]`);
      active?.classList.add('active');
      input.setAttribute('aria-activedescendant', active?.id ?? '');
      if (scroll) active?.scrollIntoView({ block: 'nearest' });
    }

    function choose(item: PickerItem | undefined) {
      if (!item) return;
      if (item.kind === 'create') finish({ kind: 'create', name: item.name });
      else if (item.kind === 'root') finish({ kind: 'folder', path: '' });
      else finish({ kind: 'folder', path: item.entry.node.path });
    }

    function toggle(path: string) {
      const currentItem = items[activeIndex];
      if (collapsed.has(path)) collapsed.delete(path);
      else collapsed.add(path);
      render(true);
      if (currentItem?.kind === 'folder') {
        const index = items.findIndex(
          (item) => item.kind === 'folder' && item.flat === currentItem.flat && item.entry.node.path === currentItem.entry.node.path,
        );
        setActive(index);
      }
      input.focus({ preventScroll: true });
      void persistCollapsed().catch(() => {});
    }

    async function persistCollapsed() {
      const current = await folderPickerCollapsed.getValue();
      const paths = new Set(folderEntries(data.folders).map(({ node }) => node.path));
      await folderPickerCollapsed.setValue({
        ...current,
        [data.key]: [...collapsed].filter((path) => paths.has(path)),
      });
    }

    input.addEventListener('input', () => render());
    dialog.querySelector('.close')!.addEventListener('click', () => finish(null));
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      finish(null);
    });
    dialog.addEventListener('keydown', (event) => {
      if (event.isComposing) return;
      const item = items[activeIndex];
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        setActive(activeIndex + (event.key === 'ArrowDown' ? 1 : -1), true);
      } else if ((event.key === 'ArrowRight' || event.key === 'ArrowLeft') && item?.kind === 'folder' && !item.flat) {
        const path = item.entry.node.path;
        if (item.entry.node.children.length && (event.key === 'ArrowRight') === collapsed.has(path)) {
          event.preventDefault();
          toggle(path);
        }
      } else if (event.key === 'Enter' && event.target === input && !event.repeat) {
        event.preventDefault();
        choose(item);
      }
    });
    dialog.addEventListener('click', (event) => {
      if (event.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) finish(null);
    });
    dialog.addEventListener('close', () => {
      signal?.removeEventListener('abort', onAbort);
      if (!settled) {
        settled = true;
        resolve(null);
      }
      host.remove();
    });

    document.documentElement.appendChild(host);
    render();
    dialog.showModal();
    // 先让模态框接管 Esc，再恢复折叠状态；初始化存储期间也能可靠取消。
    void folderPickerCollapsed
      .getValue()
      .then((stored) => {
        if (settled) return;
        for (const path of stored[data.key] ?? []) collapsed.add(path);
        render();
      })
      .catch(() => {})
      .finally(() => {
        if (settled) return;
        dialog.style.visibility = '';
        dialog.dataset.ready = 'true';
        input.focus();
      });
  });
}
