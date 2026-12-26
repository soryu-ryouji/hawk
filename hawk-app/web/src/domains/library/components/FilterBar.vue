<script setup lang="ts">
import { computed } from 'vue';
import { useLibraryStore } from '../store';
import Icon from '@/shared/ui/Icon.vue';
import FilterChip from './FilterChip.vue';
import SizeMenu from './SizeMenu.vue';
import ColorMenu from './ColorMenu.vue';

const store = useLibraryStore();
const formats = computed(() => Object.entries(store.filterCounts.extensions).sort(([a, n], [b, m]) => m - n || a.localeCompare(b)));
const rating = (star: number) => (star ? star + ' 星' : '未评分');
</script>

<template>
  <div id="filterbar" class="filterbar" role="group" aria-label="素材筛选">
    <div class="conditions">
      <ColorMenu :color="store.query.color" @select="store.setQuery({ color: $event })" />

      <FilterChip
        v-slot="{ close }"
        name="评分"
        icon="star"
        :value="store.query.star === undefined ? undefined : rating(store.query.star)"
        @clear="store.setQuery({ star: undefined })"
      >
        <div role="menu" aria-label="评分">
          <button
            class="option"
            role="menuitemradio"
            :aria-checked="store.query.star === undefined"
            @click="
              store.setQuery({ star: undefined });
              close();
            "
          >
            全部评分
          </button>
          <button
            v-for="star in [5, 4, 3, 2, 1, 0]"
            :key="star"
            class="option"
            role="menuitemradio"
            :aria-label="rating(star)"
            :aria-checked="store.query.star === star"
            @click="
              store.setQuery({ star });
              close();
            "
          >
            <span v-if="star" class="stars"><Icon v-for="n in star" :key="n" name="star" :size="13" /></span>
            <span v-else>未评分</span>
            <span class="amount">{{ store.filterCounts.stars[star].toLocaleString() }}</span>
          </button>
        </div>
      </FilterChip>

      <FilterChip v-slot="{ close }" name="格式" icon="file" :value="store.query.ext?.toUpperCase()" @clear="store.setQuery({ ext: undefined })">
        <div role="menu" aria-label="文件格式">
          <button
            class="option"
            role="menuitemradio"
            :aria-checked="store.query.ext === undefined"
            @click="
              store.setQuery({ ext: undefined });
              close();
            "
          >
            全部格式
          </button>
          <button
            v-for="[ext, count] in formats"
            :key="ext"
            class="option"
            role="menuitemradio"
            :aria-label="ext.toUpperCase()"
            :aria-checked="store.query.ext === ext"
            @click="
              store.setQuery({ ext });
              close();
            "
          >
            <span class="ext">{{ ext.toUpperCase() }}</span>
            <span class="amount">{{ count.toLocaleString() }}</span>
          </button>
        </div>
      </FilterChip>

      <SizeMenu :size="store.query.size" @select="store.setQuery({ size: $event })" />
    </div>
    <div v-if="store.activeFilterCount || store.filtersPinned" class="actions">
      <button type="button" title="切换位置时保留筛选" :aria-pressed="store.filtersPinned" @click="store.filtersPinned = !store.filtersPinned">
        <Icon name="pin" :size="15" />
      </button>
      <button type="button" title="清除全部筛选" @click="store.resetFilters()">
        <Icon name="reset" :size="15" />
      </button>
    </div>
  </div>
</template>

<style scoped>
.filterbar {
  container-type: inline-size;
  display: flex;
  gap: 6px;
  min-width: 0;
  padding: 0 12px 5px;
  align-items: flex-start;
}
.conditions,
.actions {
  display: flex;
  align-items: center;
  gap: 3px;
}
.conditions {
  flex-wrap: wrap;
  min-width: 0;
}
.actions {
  margin-left: auto;
}
.actions button {
  width: 26px;
  height: 26px;
  display: grid;
  place-content: center;
  padding: 0;
  color: var(--fg-1);
  border: 0;
  background: transparent;
}
.actions [aria-pressed='true'] {
  color: var(--accent);
  background: color-mix(in srgb, var(--accent) 15%, transparent);
}
.option {
  width: 100%;
  height: 29px;
  border: none;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 0 9px;
  background: transparent;
  border-radius: 5px;
  font-size: 12px;
}
.option[aria-checked='true'] {
  background: color-mix(in srgb, var(--accent) 18%, transparent);
  color: #91c9ff;
}
.stars {
  display: flex;
  gap: 2px;
  color: #efbb65;
}
.stars :deep(svg) {
  fill: currentColor;
}
.amount {
  color: var(--fg-1);
  font-variant-numeric: tabular-nums;
  margin-left: auto;
}
.ext {
  max-width: 140px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
@media (hover: hover) {
  .actions button:hover,
  .option:hover {
    background: var(--hover);
    color: var(--fg-0);
  }
}
@media (pointer: coarse) {
  .actions button {
    height: 34px;
    width: 32px;
  }
  .option {
    height: 38px;
  }
}
</style>
