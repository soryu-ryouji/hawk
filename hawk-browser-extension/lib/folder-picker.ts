import { folderPickerExpanded } from './preferences';
import { folderEntries, searchFolderEntries, type FolderEntry, type FolderView } from './folders';
import styles from './folder-picker.css?raw';

export type FolderChoice = { kind: 'folder'; path: string } | { kind: 'create'; name: string };

type PickerItem =
  | { kind: 'root' }
  | { kind: 'folder'; entry: FolderEntry; flat: boolean; section?: string }
  | { kind: 'create'; name: string };

const FOLDER_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>';
const CHEVRON_ICON =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 4 4 4-4 4"/></svg>';
const PLUS_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';
const ROW_BATCH = 60;

/**
 * 最近项置顶，目录按需展开；搜索不受折叠影响，平铺结果附上父路径。
 * 返回空路径表示根目录，null 表示取消；create 由调用方通过 background 建目录。
 */
export function openFolderPicker(data: FolderView, selectedPath = '', signal?: AbortSignal): Promise<FolderChoice | null> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(null);
      return;
    }
    const preference = folderPickerExpanded(data.key);
    const expanded = new Set<string>();
    const entries = folderEntries(data.folders);
    const byPath = new Map(entries.map((entry) => [entry.node.path, entry]));
    const recent = data.recent.slice(0, 5).map(({ path }) => byPath.get(path)).filter((entry) => entry !== undefined);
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
        <button class="collapse-all" type="button">全部收起</button>
        <button class="close" type="button" aria-label="关闭">×</button>
      </header>
      <div class="search-wrap">
        <input class="search" type="search" placeholder="搜索文件夹名称或路径" autocomplete="off"
          role="combobox" aria-haspopup="tree" aria-expanded="true"
          aria-label="搜索文件夹" aria-controls="hawk-folder-list" aria-keyshortcuts="ArrowUp ArrowDown ArrowLeft ArrowRight Enter" />
      </div>
      <div class="folder-list" id="hawk-folder-list" role="tree" aria-label="文件夹"></div>`;
    shadow.append(style, dialog);
    const target = dialog.querySelector<HTMLElement>('small')!;
    const input = dialog.querySelector<HTMLInputElement>('.search')!;
    const collapseAll = dialog.querySelector<HTMLButtonElement>('.collapse-all')!;
    const list = dialog.querySelector<HTMLElement>('.folder-list')!;
    target.textContent = data.targetLabel;

    const items: PickerItem[] = [];
    const rows: HTMLElement[] = [];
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

    function addRow(item: PickerItem, index: number) {
      if (item.kind === 'folder' && item.section) list.appendChild(section(item.section));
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
        const isCollapsed = hasChildren && !expanded.has(node.path);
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
          parent.textContent = item.flat ? item.entry.parent.path.replaceAll('/', ' › ') : item.entry.parent.name;
          row.appendChild(parent);
        }
      }
      rows.push(row);
      list.appendChild(row);
    }

    function addGroup(label: string, group: FolderEntry[], flat: boolean) {
      for (const [i, entry] of group.entries()) {
        items.push({ kind: 'folder', entry, flat, section: i === 0 ? label : undefined });
      }
    }

    // 目录较大时，搜索和展开只创建首批行，接近底部或键盘移出当前批次时再追加。
    function renderThrough(index: number) {
      const end = Math.min(items.length, index + ROW_BATCH);
      while (rows.length < end) addRow(items[rows.length]!, rows.length);
    }
    list.addEventListener('scroll', () => {
      if (list.scrollTop + list.clientHeight >= list.scrollHeight - 120) renderThrough(rows.length);
    });

    function treeIndex(path: string) {
      return items.findIndex((item) => item.kind === 'folder' && !item.flat && item.entry.node.path === path);
    }

    function render(focusPath = selectedPath, preserveScroll = false) {
      const scrollTop = list.scrollTop;
      const keyword = input.value.trim();
      items.length = rows.length = 0;
      list.replaceChildren();
      collapseAll.hidden = !!keyword || !expanded.size;
      activeIndex = 0;
      if (!keyword) {
        items.push({ kind: 'root' });
        const visible = folderEntries(data.folders, expanded);
        const current = byPath.get(focusPath);
        // 搜索选中的目录可能排在几千行之后，重新打开时直接置顶，避免创建前面的所有行。
        const pinCurrent = !preserveScroll && current && visible.findIndex(({ node }) => node.path === focusPath) >= ROW_BATCH;
        if (pinCurrent) addGroup('当前位置', [current], true);
        addGroup('最近使用', pinCurrent ? recent.filter((entry) => entry !== current) : recent, true);
        addGroup('全部文件夹', visible, false);
        activeIndex = pinCurrent ? 1 : focusPath ? Math.max(0, treeIndex(focusPath)) : 0;
      } else {
        const matches = searchFolderEntries(entries, keyword);
        const query = keyword.replaceAll('\\', '/').toLowerCase();
        const exact = matches.filter(({ node }) => node.path.toLowerCase() === query || node.name.toLowerCase() === query);
        const rest = new Set(matches);
        for (const entry of exact) rest.delete(entry);
        addGroup('精确匹配', exact, true);
        addGroup('最近使用', recent.filter((entry) => rest.delete(entry)), true);
        addGroup('搜索结果', [...rest], true);
        if (!query.includes('/') && !exact.length) {
          items.push({ kind: 'create', name: keyword });
        }
        if (!items.length) list.appendChild(section('没有匹配的文件夹'));
      }
      renderThrough(activeIndex);
      list.scrollTop = preserveScroll ? scrollTop : 0;
      setActive(activeIndex, !preserveScroll && activeIndex > 0);
    }

    function setActive(index: number, scroll = false) {
      if (!items.length) {
        input.removeAttribute('aria-activedescendant');
        return;
      }
      rows[activeIndex]?.classList.remove('active');
      activeIndex = Math.max(0, Math.min(index, items.length - 1));
      if (!rows[activeIndex]) renderThrough(activeIndex);
      const active = rows[activeIndex]!;
      active.classList.add('active');
      input.setAttribute('aria-activedescendant', active.id);
      if (scroll) active.scrollIntoView({ block: 'nearest' });
    }

    function choose(item: PickerItem | undefined) {
      if (!item) return;
      if (item.kind === 'create') finish({ kind: 'create', name: item.name });
      else if (item.kind === 'root') finish({ kind: 'folder', path: '' });
      else finish({ kind: 'folder', path: item.entry.node.path });
    }

    function toggle(path: string) {
      if (!expanded.delete(path)) expanded.add(path);
      render(path, true);
      input.focus({ preventScroll: true });
      void preference.setValue([...expanded]).catch(() => {});
    }

    collapseAll.addEventListener('click', () => {
      expanded.clear();
      render('');
      input.focus();
      void preference.setValue([]).catch(() => {});
    });

    input.addEventListener('input', () => render());
    dialog.querySelector('.close')!.addEventListener('click', () => finish(null));
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      finish(null);
    });
    dialog.addEventListener('keydown', (event) => {
      if (event.isComposing || event.target !== input) return;
      const item = items[activeIndex];
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        setActive(activeIndex + (event.key === 'ArrowDown' ? 1 : -1), true);
      } else if ((event.key === 'ArrowRight' || event.key === 'ArrowLeft') && item?.kind === 'folder' && !item.flat) {
        event.preventDefault();
        const { node, parent } = item.entry;
        if (event.key === 'ArrowRight') {
          if (expanded.has(node.path)) setActive(activeIndex + 1, true);
          else if (node.children.length) toggle(node.path);
        } else if (expanded.has(node.path)) {
          toggle(node.path);
        } else if (parent) {
          setActive(treeIndex(parent.path), true);
        }
      } else if (event.key === 'Enter' && !event.repeat) {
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
    dialog.showModal();
    // 先让模态框接管 Esc，恢复展开状态后只渲染一次。
    void preference
      .getValue()
      .catch(() => [])
      .then((stored) => {
        if (settled) return;
        for (const path of stored) {
          if (byPath.get(path)?.node.children.length) expanded.add(path);
        }
        // 批量收集重新选择位置时，沿当前路径展开并定位到原目录。
        for (let parent = byPath.get(selectedPath)?.parent; parent; parent = byPath.get(parent.path)?.parent) {
          expanded.add(parent.path);
        }
        render();
        dialog.style.visibility = '';
        dialog.dataset.ready = 'true';
        input.focus({ preventScroll: true });
      });
  });
}
