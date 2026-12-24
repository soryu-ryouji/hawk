<script setup lang="ts">
// 检查器单选区：完整编辑（布局参考 Eagle）。编辑字段为本地副本，切换选中项时重置；失焦/回车提交。
// 只读的两个来源：触屏设备（编辑控件易误触）与只读查看（局域网 viewer token）——同结构全静态展示。
import { computed, nextTick, ref, watch } from 'vue';
import { api } from '@/shared/api/endpoints';
import { usePreviewStore } from '@/domains/preview';
import { useLibraryStore } from '../../store';
import { addCategoryToSelected, deleteLocation, updateItem } from '../../actions';
import { useLayout } from '@/shared/composables/useLayout';
import { THUMBNAIL_LOAD_OPTIONS } from '@/shared/lib/imageLoader';
import RemoteImage from '@/shared/ui/RemoteImage.vue';
import { displayPath, itemKey } from '../../logic/viewLogic';
import StarRating from './StarRating.vue';
import ItemMetaFields from './ItemMetaFields.vue';
import ItemPathList from './ItemPathList.vue';
import type { ViewState } from '@/shared/types';
import { TagEditor, CategoryPickerDialog, FolderTreePicker } from '@/domains/taxonomy';

const store = useLibraryStore();
const preview = usePreviewStore();
const { touch } = useLayout();
// 只读态：触屏（iPad/手机网页，实际生效于 wide 布局的 iPad 横屏；narrow 下检查器隐藏）或
// 只读查看（viewer token）——信息结构与桌面版一致但全部静态展示，无编辑控件
const readOnly = computed(() => touch.value || store.editLocked);
const showCategoryPicker = ref(false);

// 编辑字段为本地副本，切换选中项时重置；失焦/回车提交
const name = ref('');
const annotation = ref('');
const url = ref('');
const tags = ref<string[]>([]);
const star = ref(0);

// 名称与注释为自动增高的 textarea，内容长时换行显示完整
const nameArea = ref<HTMLTextAreaElement>();
const annotationArea = ref<HTMLTextAreaElement>();

function fit(el?: HTMLTextAreaElement) {
  if (el) {
    el.style.height = 'auto';
    el.style.height = el.scrollHeight + 'px';
  }
}

watch([name, annotation], async () => {
  await nextTick();
  fit(nameArea.value);
  fit(annotationArea.value);
});

const item = computed(() => store.primarySelected);
const previewUrl = computed(() => (item.value ? api.thumbnailUrl(item.value.id) : ''));

/** 当前条目位置所在目录（位置级：同内容多位置各自不同；回收站位置剥前缀；"" = 库根目录） */
const currentDir = computed(() => {
  const p = displayPath(item.value?.path ?? '');
  return p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
});

watch(
  // 以条目 key 为重置边界：同内容不同位置的条目切换时名称/大小等位置级字段也要重置
  () => (item.value ? itemKey(item.value.id, item.value.path) : undefined),
  () => {
    name.value = item.value?.name ?? '';
    annotation.value = item.value?.annotation ?? '';
    url.value = item.value?.url ?? '';
    tags.value = [...(item.value?.tags ?? [])];
    star.value = Number(item.value?.star ?? 0);
  },
  { immediate: true },
);

// SSE/其他来源更新了当前 item 时同步本地副本（编辑中的字段以服务器值为准）
watch(item, (fresh) => {
  if (fresh && document.activeElement?.tagName !== 'INPUT' && document.activeElement?.tagName !== 'TEXTAREA') {
    name.value = fresh.name;
    annotation.value = fresh.annotation ?? '';
    url.value = fresh.url ?? '';
    tags.value = [...(fresh.tags ?? [])];
    star.value = Number(fresh.star);
  }
});

function submitName() {
  // 文件名不允许换行：粘贴的多行文本以空格连接
  const value = name.value.replace(/[\r\n]+/g, ' ').trim();
  name.value = value || item.value?.name || '';
  if (item.value && value && value !== item.value.name) {
    // 改名是位置级操作（同内容多位置时只改本条目对应的文件）
    void updateItem(item.value.id, { name: value }, item.value.path);
  }
}

function submitAnnotation() {
  if (item.value && annotation.value !== (item.value.annotation ?? '')) {
    void updateItem(item.value.id, { annotation: annotation.value });
  }
}

function submitUrl() {
  if (item.value && url.value !== (item.value.url ?? '')) {
    void updateItem(item.value.id, { url: url.value });
  }
}

watch(tags, (value) => {
  if (item.value && JSON.stringify(value) !== JSON.stringify(item.value.tags ?? [])) {
    void updateItem(item.value.id, { tags: value });
  }
});

watch(star, (value) => {
  if (item.value && value !== Number(item.value.star)) {
    void updateItem(item.value.id, { star: value });
  }
});

// ---- 分类 ----

function removeCategory(category: string) {
  if (item.value) {
    void updateItem(item.value.id, {
      categories: (item.value.categories ?? []).filter((c) => c !== category),
    });
  }
}

/** 添加到分类（＋ 按钮确认后）：复用批量追加 action（单选即长度为 1 的批量） */
function addCategory(category: string) {
  showCategoryPicker.value = false;
  addCategoryToSelected(category);
}

/** 按位置删除（ItemPathList 的 remove 事件；同内容多位置只删本条目对应的路径） */
function removeLocation(path: string) {
  if (item.value) {
    deleteLocation(item.value.id, path);
  }
}

// ---- 文件夹 ----

const folderValueEl = ref<HTMLButtonElement | null>(null);
/** 树选择弹出层开关；视口定位由 FolderTreePicker 自行测量触发按钮 */
const showFolderPicker = ref(false);

function toggleFolderPicker() {
  showFolderPicker.value = !showFolderPicker.value;
}

function moveToFolder(path: string) {
  if (item.value && path !== currentDir.value) {
    // 移动是位置级操作（同上）
    void updateItem(item.value.id, { folder_path: path }, item.value.path);
  }
}

// ---- 视图跳转与颜色检索 ----

/** 点击信息（标签/分类/文件夹/文件位置）跳转对应视图；已在该视图时不重查 */
function goView(v: ViewState) {
  // 根目录素材 ⊆ 全部素材：在 all/root 视图里点根目录文件的文件夹信息不跳——
  // 两视图内容几乎一致，跳了像界面被重置
  if (v.kind === 'root' && (store.view.kind === 'all' || store.view.kind === 'root')) {
    return;
  }
  if (JSON.stringify(store.view) !== JSON.stringify(v)) {
    store.setView(v);
  }
}

/** 文件夹值（folders[0]，已是文件夹路径）→ 文件夹视图；根目录（""）→ 根目录素材视图 */
function folderViewOf(path: string): ViewState {
  return path ? { kind: 'folder', path } : { kind: 'root' };
}

/** 文件位置（完整文件路径）→ 所在文件夹视图（取目录部分；根目录文件 → 根目录素材视图） */
function parentFolderViewOf(filePath: string): ViewState {
  const dir = filePath.includes('/') ? filePath.slice(0, filePath.lastIndexOf('/')) : '';
  return dir ? { kind: 'folder', path: dir } : { kind: 'root' };
}

/** 点击色块：在当前视图范围内按颜色检索；再次点击当前检索色则清除 */
function searchColor(color: string) {
  store.setQuery({ color: store.query.color === color ? undefined : color });
}

function finishField(e: KeyboardEvent, reset?: 'name' | 'annotation' | 'url') {
  if (e.isComposing) return;
  if (reset === 'name') name.value = item.value?.name ?? '';
  if (reset === 'annotation') annotation.value = item.value?.annotation ?? '';
  if (reset === 'url') url.value = item.value?.url ?? '';
  e.preventDefault();
  (e.target as HTMLElement).blur();
}
</script>

<template>
  <template v-if="item">
    <button
      class="preview"
      :title="item.resource_kind === 'video' ? '打开视频（空格）' : '打开原图（空格）'"
      @click="preview.openPreview(itemKey(item.id, item.path))"
    >
      <span class="ext-badge">{{ item.ext.toUpperCase() }}</span>
      <RemoteImage :src="previewUrl || null" :alt="item.name" draggable="false" decoding="async" :image-options="THUMBNAIL_LOAD_OPTIONS">
        <template #error>
          <span class="preview-failed" role="img" :aria-label="`${item.name} 预览加载失败`">预览加载失败</span>
        </template>
      </RemoteImage>
    </button>

    <div v-if="item.palette?.length" class="palette">
      <button
        v-for="p in item.palette"
        :key="p.color"
        class="swatch"
        :class="{ active: store.query.color === p.color }"
        :style="{ background: p.color }"
        :title="`${p.color} (${p.percentage}%)`"
        @click="searchColor(p.color)"
      />
    </div>

    <!-- 只读态（触屏/只读查看）：与桌面版同样的信息结构，全部静态展示，不可修改 -->
    <div v-if="readOnly" class="fields ro-fields">
      <div class="ro-name">{{ item.name }}</div>
      <div v-if="item.annotation" class="ro-annotation">{{ item.annotation }}</div>
      <a v-if="item.url" class="ro-url" :href="item.url" target="_blank" rel="noreferrer">{{ item.url }}</a>

      <section>
        <div class="section-title">标签</div>
        <div v-if="item.tags?.length" class="chips">
          <span v-for="tag in item.tags" :key="tag" class="chip">
            <button class="jump" :title="`查看标签「${tag}」`" @click="goView({ kind: 'tag', name: tag })">{{ tag }}</button>
          </span>
        </div>
        <span v-else class="ro-empty">—</span>
      </section>

      <section>
        <div class="section-title">分类</div>
        <div v-if="item.categories?.length" class="chips">
          <span v-for="category in item.categories" :key="category" class="chip">
            <button class="jump" :title="`查看分类「${category}」`" @click="goView({ kind: 'category', name: category })">{{ category }}</button>
          </span>
        </div>
        <span v-else class="ro-empty">—</span>
      </section>

      <section>
        <div class="section-title">文件夹</div>
        <button v-if="currentDir" class="jump ro-text" @click="goView(folderViewOf(currentDir))">{{ currentDir }}</button>
        <span v-else class="ro-text">—</span>
      </section>

      <section>
        <div class="section-title">基本信息</div>
        <ItemMetaFields :item="item" />
      </section>

      <section>
        <div class="section-title">文件位置</div>
        <ItemPathList :paths="item.paths ?? []" @navigate="(p) => goView(parentFolderViewOf(p))" />
      </section>
    </div>

    <div v-else-if="!store.editLocked" class="fields">
      <textarea
        ref="nameArea"
        v-model="name"
        class="name-input"
        rows="1"
        title="重命名文件（回车提交）"
        @keydown.enter="finishField($event)"
        @keydown.esc.stop="finishField($event, 'name')"
        @blur="submitName"
      ></textarea>

      <textarea
        ref="annotationArea"
        v-model="annotation"
        rows="1"
        placeholder="添加注释"
        @keydown.ctrl.enter="finishField($event)"
        @keydown.esc.stop="finishField($event, 'annotation')"
        @blur="submitAnnotation"
      ></textarea>

      <input v-model="url" placeholder="来源网址" @keydown.enter="finishField($event)" @keydown.esc.stop="finishField($event, 'url')" @blur="submitUrl" />

      <section>
        <div class="section-title">标签</div>
        <TagEditor
          :key="itemKey(item.id, item.path)"
          :model-value="tags"
          @add="tags = [...tags, $event]"
          @remove="(tag) => (tags = tags.filter((t) => t !== tag))"
        />
      </section>

      <section>
        <div class="section-title">分类</div>
        <div class="chips">
          <span v-for="category in item.categories ?? []" :key="category" class="chip">
            <button class="jump" :title="`查看分类「${category}」`" @click="goView({ kind: 'category', name: category })">{{ category }}</button>
            <button class="remove" title="移出该分类" @click="removeCategory(category)">×</button>
          </span>
          <button class="add" title="添加到分类" @click="showCategoryPicker = true">＋</button>
        </div>
      </section>

      <section>
        <div class="section-title">文件夹</div>
        <div class="folder-row">
          <!-- Eagle 式：点击当前值弹出可折叠文件夹树，选择即移动（FolderTreePicker） -->
          <button ref="folderValueEl" class="folder-value" title="选择所在文件夹（点击移动）" @click="toggleFolderPicker">
            {{ currentDir || '（根目录）' }}
          </button>
          <button class="finder" title="打开所在文件夹" @click="goView(folderViewOf(currentDir))">›</button>
        </div>
        <FolderTreePicker v-if="showFolderPicker" :current="currentDir" :trigger="folderValueEl" @pick="moveToFolder" @close="showFolderPicker = false" />
      </section>

      <section>
        <div class="section-title">基本信息</div>
        <ItemMetaFields :item="item">
          <StarRating v-model="star" />
        </ItemMetaFields>
      </section>

      <section>
        <div class="section-title">文件位置</div>
        <ItemPathList :paths="item.paths ?? []" removable @navigate="(p) => goView(parentFolderViewOf(p))" @remove="removeLocation" />
      </section>
    </div>

    <CategoryPickerDialog
      v-if="showCategoryPicker"
      :excluded="item.categories"
      title="添加到分类"
      @confirm="addCategory"
      @cancel="showCategoryPicker = false"
    />
  </template>
</template>

<style src="./inspector-shared.css"></style>

<style scoped>
.preview {
  width: 100%;
  border: none;
  border-radius: 0;
  cursor: zoom-in;
  position: relative;
  padding: 12px;
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 160px;
  max-height: 280px;
  background: #171717;
}

.preview:hover {
  background: #171717;
}
.preview img {
  max-width: 100%;
  max-height: 256px;
  object-fit: contain;
}

.preview-failed {
  padding: 12px;
  color: var(--fg-1);
  font-size: 12px;
  text-align: center;
}

.ext-badge {
  position: absolute;
  top: 18px;
  left: 18px;
  padding: 1px 6px;
  border-radius: 3px;
  background: rgba(0, 0, 0, 0.55);
  color: #fff;
  font-size: 10px;
  letter-spacing: 0.5px;
}

.palette {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 10px 12px 0;
}

.swatch {
  width: 21px;
  height: 21px;
  padding: 0;
  border: 1px solid rgba(255, 255, 255, 0.15);
  border-radius: 50%;
  cursor: pointer;
}

.swatch.active {
  box-shadow:
    0 0 0 2px var(--bg-2),
    0 0 0 4px var(--accent);
}

.folder-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.folder-row .finder {
  font-size: 16px;
}

/* 文件夹为单值排他语义：Eagle 式树选择（点击当前值弹出 FolderTreePicker，选择即移动） */
.folder-value {
  flex: 1;
  min-width: 0;
  padding: 6px 8px;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: var(--bg-3);
  color: var(--fg-0);
  font-size: 12px;
  text-align: left;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

@media (hover: hover) {
  .folder-value:hover {
    border-color: var(--accent);
  }
}
</style>
