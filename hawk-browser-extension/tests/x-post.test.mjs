import assert from 'node:assert/strict';
import test from 'node:test';
import { componentPost, linkedVideo, requestPost, responsePost, xPostMedia } from '../lib/x-post.ts';
import { playerMp4, requestVideo, responseVideo, resolveXVideo, xPostLink } from '../lib/x-video.ts';

const id = '1840000000000000001';
const base = 'https://x.com/author/status/' + id;
const photo = { type: 'photo', media_url_https: 'https://pbs.twimg.com/media/First.png', expanded_url: base + '/photo/1' };
const preview = 'https://pbs.twimg.com/media/First?format=webp&name=small';
const poster = 'https://pbs.twimg.com/ext_tw_video_thumb/12345/pu/img/cover.jpg';
const high = 'https://video.twimg.com/ext_tw_video/12345/pu/vid/avc1/1280x720/hi.mp4';
const low = high.replace('1280x720/hi', '320x180/lo');
const video = { type: 'video', media_url_https: poster, video_info: { variants: [
  { url: high.replace('12345', '43210'), bitrate: 5000 },
  { url: high, bitrate: 2000 },
  { url: low, bitrate: 100 },
] } };
const gif = { type: 'animated_gif', media_url_https: 'https://pbs.twimg.com/tweet_video_thumb/Loop-3.jpg' };
const last = { type: 'photo', media_url_https: 'https://pbs.twimg.com/media/Last.jpg' };
const tweet = { id_str: id, extended_entities: { media: [photo, video, gif, last] } };

function element(props, data = { src: preview }) {
  const target = Object.assign(new EventTarget(), data);
  target.__reactFiber$mock = { return: { memoizedProps: props } };
  target.addEventListener(requestPost, () => {
    const post = componentPost(target);
    if (post) target.dispatchEvent(new CustomEvent(responsePost, { detail: JSON.stringify(post) }));
  });
  target.addEventListener(requestVideo, ({ detail }) => {
    target.dispatchEvent(new CustomEvent(responseVideo, { detail: playerMp4(target, detail) }));
  });
  return target;
}

test('只渲染一张时也能从所选组件取得整帖图、视频与 GIF，保持混排顺序且不预取', (t) => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('枚举不应下载媒体'));
  const expected = [
    { kind: 'image', url: photo.media_url_https, pageUrl: base + '/photo/1' },
    { kind: 'x-video', url: high, poster, pageUrl: base + '/video/2' },
    { kind: 'x-video', url: 'https://video.twimg.com/tweet_video/Loop-3.mp4', poster: gif.media_url_https, pageUrl: base + '/video/3' },
    { kind: 'image', url: last.media_url_https, pageUrl: base + '/photo/4' },
  ];
  assert.deepEqual(xPostMedia(element({ tweet }), base + '/photo/1?test=1'), expected);
  const player = element({ tweet }, { currentSrc: 'blob:https://x.com/example', poster: poster + '?name=small' });
  assert.deepEqual(xPostMedia(player, base + '/video/2'), expected);
  const noPoster = element({ tweet, source: { variants: [{ src: low }] } }, { src: 'blob:https://x.com/example', poster: '' });
  assert.deepEqual(xPostMedia(noPoster, 'https://x.com/home'), expected);
  assert.deepEqual(xPostMedia(element({ tweet }, { src: gif.media_url_https }), base), expected);
});

test('X 长轮播从首图识别整组，超过 20 项或页面响应超过 64 KiB 仍保留末项的图片和视频页码', () => {
  for (const count of [5, 7, 20, 21, 100, 1500]) {
    const media = Array.from({ length: count }, (_, n) => n === 0 ? photo :
      { type: 'photo', media_url_https: 'https://pbs.twimg.com/media/Album' + (n + 1) + '.jpg' });
    const props = { tweet: { id_str: id, extended_entities: { media } } };
    const items = xPostMedia(element(props), base + '/photo/1');
    assert.equal(items?.length, count);
    const link = base + '/photo/' + count;
    assert.equal(items.at(-1).pageUrl, link);
    assert.equal(xPostLink(link + '?s=20')?.index, count);
    media[count - 1] = video;
    const player = element(props, { src: 'blob:https://x.com/player', poster: '' });
    assert.equal(linkedVideo(player, base + '/video/' + count)?.url, high);
  }
});

test('拒绝不合法或无法精确表示的 X 媒体序号', () => {
  for (const number of ['0', '01', '-1', '1.5', '9007199254740993', '9'.repeat(400)]) {
    assert.equal(xPostLink(base + '/video/' + number), undefined);
    assert.equal(xPostLink(base + '/photo/' + number), undefined);
  }
});

test('长轮播仍逐项核对来源，末项是外站地址时整组无效', () => {
  const media = Array.from({ length: 25 }, (_, index) => index ? { media_url_https: 'https://pbs.twimg.com/media/Extra' + index + '.png' } : photo);
  media.push({ media_url_https: 'https://example.org/media/Other.jpg' });
  assert.equal(componentPost(element({ tweet: { id_str: id, extended_entities: { media } } })), undefined);
  const target = Object.assign(new EventTarget(), { src: preview });
  target.addEventListener(requestPost, () => {
    const detail = JSON.stringify({ id, items: media.map((item) => ({ url: item.media_url_https })) });
    target.dispatchEvent(new CustomEvent(responsePost, { detail }));
  });
  assert.equal(xPostMedia(target, base), undefined);
});

test('无封面独立播放器须同时匹配帖号、混排序号及视频分组，拒绝错帖和其他格', () => {
  const selected = element({ tweet: { id_str: id } }, { src: 'blob:https://x.com/selected', poster: '' });
  const parent = selected.__reactFiber$mock.return;
  parent.return = { memoizedProps: { tweet: { rest_id: id, mediaDetails: [photo, video] } } };
  assert.equal(linkedVideo(selected, base + '/video/2')?.url, high);
  assert.equal(xPostMedia(selected, base, 'ext_tw_video:12345')?.length, 2);
  assert.equal(xPostMedia(selected, base, 'ext_tw_video:777'), undefined);
  assert.equal(linkedVideo(selected, base + '/video/1'), undefined);
  assert.equal(linkedVideo(selected, base + '/video/3'), undefined);
  assert.equal(linkedVideo(selected, base), undefined);
  assert.equal(linkedVideo(selected, base.replace(id, '456') + '/video/2'), undefined);
  selected.src = 'https://video.twimg.com/ext_tw_video/777/pu/pl/test.m3u8';
  assert.equal(linkedVideo(selected, base + '/video/2'), undefined);
  selected.src = 'blob:https://x.com/selected';
  parent.memoizedProps.tweet.id_str = '123';
  assert.equal(linkedVideo(selected, base + '/video/2'), undefined);
  const noId = element({ tweet: { extended_entities: { media: [video] } } }, { src: selected.src, poster: '' });
  assert.equal(linkedVideo(noId, base + '/video/1'), undefined);
});

test('转发解析原帖，明确的来源优先。引用帖仅保留自身素材，不继续合并外层帖子', () => {
  const repost = { legacy: { retweeted_status_result: { result: { rest_id: id, legacy: tweet } } } };
  assert.equal(xPostMedia(element({ tweet: repost }), 'https://x.com/home').length, 4);
  const short = { id_str: '321', quoted_status: tweet, extended_entities: { media: [last] } };
  const selected = element({ tweet: short }, { src: last.media_url_https });
  selected.__reactFiber$mock.return.return = { memoizedProps: { tweet } };
  assert.deepEqual(xPostMedia(selected, 'https://twitter.com/person/status/321'), [
    { kind: 'image', url: last.media_url_https, pageUrl: 'https://twitter.com/person/status/321/photo/1' },
  ]);
  assert.equal(xPostMedia(selected, 'https://x.com/home')[0].pageUrl, 'https://x.com/i/web/status/321/photo/1');
  assert.equal(xPostMedia(selected, base), undefined);
  assert.equal(xPostMedia(element({ tweet: short }), 'https://x.com/home'), undefined);
});

test('静态图按媒体 ID 去重，缺少可下载 MP4 的视频仍单独计为失败', async () => {
  const media = [photo, { ...photo, media_url_https: preview }, { ...video, video_info: { variants: [{ url: 'https://video.twimg.com/pl.m3u8' }] } }];
  const items = xPostMedia(element({ tweet: { extended_entities: { media } } }), base);
  assert.equal(items.length, 2);
  assert.equal(items[1].kind, 'x-video');
  assert.equal(items[1].pageUrl, base + '/video/3');
  await assert.rejects(resolveXVideo(items[1].pageUrl, items[1].poster, items[1].url), /MP4/);
});

test('页面伪造响应、替换节点、错误帖号、错误媒体 ID 或非 X 地址均不产生整帖保存候选', () => {
  assert.equal(xPostMedia(element({ tweet }), base.replace(id, '444')), undefined);
  assert.equal(xPostMedia(element({ tweet }, { src: preview.replace('First', 'Other') }), base), undefined);
  for (const extra of [
    { url: 'https://pbs.twimg.com.invalid.test/media/Unknown.jpg' },
    { url: 'http://pbs.twimg.com/media/Unknown.jpg' },
    { url: high.replace('12345', '67890'), poster },
    { url: high.replace('video.twimg.com', 'video.twimg.com.invalid.test'), poster },
    { url: high.replace('.mp4', '.m3u8'), poster },
  ]) {
    const target = new EventTarget();
    target.src = preview;
    target.addEventListener(requestPost, () => {
      const detail = JSON.stringify({ id, items: [{ url: photo.media_url_https }, extra] });
      target.dispatchEvent(new CustomEvent(responsePost, { detail }));
    });
    assert.equal(xPostMedia(target, base), undefined);
  }
});
