// @vitest-environment jsdom
import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import ItemMetaFields from './ItemMetaFields.vue';
import type { Item } from '@/shared/types';

const item = {
  id: 'hash',
  name: '片段',
  path: '片段.mp4',
  ext: 'mp4',
  size: 100,
  star: 0,
  width: 1920,
  height: 1080,
  modification_time: 1,
  resource_kind: 'video',
  media: { status: 'ready', duration_ms: 65_000, mime_type: 'video/mp4', video_codec: 'h264', audio_codec: 'aac', has_audio: true },
} as unknown as Item;

describe('素材媒体信息', () => {
  it('视频显示时长、MIME、编码和音轨，图片不显示视频字段', () => {
    const video = mount(ItemMetaFields, { props: { item } });
    expect(video.text()).toContain('1:05');
    expect(video.text()).toContain('video/mp4');
    expect(video.text()).toContain('h264');
    expect(video.text()).toContain('aac');
    expect(video.text()).toContain('就绪');
    video.unmount();
    const image = mount(ItemMetaFields, { props: { item: { ...item, resource_kind: 'image', media: undefined } } });
    expect(image.text()).not.toContain('视频编码');
    expect(image.text()).not.toContain('媒体状态');
  });
});
