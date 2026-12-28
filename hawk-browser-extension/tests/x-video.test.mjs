import assert from 'node:assert/strict';
import test from 'node:test';
import { playerMp4, requestVideo, resolveXVideo, responseVideo, xVideoPost, xVideoPosterKey, xVideoSource } from '../lib/x-video.ts';

const post = 'https://x.com/user/status/1600649710662213632/video/2';
const poster = 'https://pbs.twimg.com/ext_tw_video_thumb/12345/pu/img/img.jpg?name=small';
const low = 'https://video.twimg.com/ext_tw_video/12345/pu/vid/avc1/320x180/small.mp4?tag=14';
const high = 'https://video.twimg.com/ext_tw_video/12345/pu/vid/avc1/1280x720/hd.mp4?tag=14';
const other = high.replace('12345', '98765');

test('X 帖子和封面保留完整 ID，媒体序号包含同帖照片', () => {
  assert.deepEqual(xVideoPost(post + '?s=20'), { id: '1600649710662213632', index: 2 });
  assert.equal(xVideoPost('https://twitter.com/i/web/status/1234567890').id, '1234567890');
  assert.equal(xVideoPost(post.replace('x.com', 'x.com.other.test')), undefined);
  assert.equal(xVideoPost(post.replace('/video/', '/photo/')), undefined);
  assert.equal(xVideoPosterKey(poster), 'ext_tw_video:12345');
  assert.equal(xVideoPosterKey(poster.replace('ext_tw_video', 'amplify_video')), 'amplify_video:12345');
  assert.equal(xVideoPosterKey(poster.replace('pbs.twimg.com', 'pbs.twimg.com.other.test')), undefined);
});

test('X GIF 从封面直接定位循环 MP4，无需请求帖子，也不取静态封面', async (t) => {
  const network = t.mock.method(globalThis, 'fetch', async () => assert.fail('不应访问网络'));
  const gif = 'https://video.twimg.com/tweet_video/Gif_A-1.mp4';
  for (const suffix of ['.jpg?name=large', '?format=jpg&name=small']) {
    const src = 'https://pbs.twimg.com/tweet_video_thumb/Gif_A-1' + suffix;
    assert.equal(xVideoSource({ src }), gif);
    assert.equal(await resolveXVideo('', src, src), gif);
  }
  assert.equal(network.mock.callCount(), 0);
});

test('blob 播放器只返回所选视频中最高码率的完整 MP4，忽略其他视频和 HLS', async () => {
  const video = new EventTarget();
  video.currentSrc = 'blob:https://x.com/abc';
  video.poster = poster;
  const media = [
    { video_info: { variants: [{ bitrate: 10_000_000, url: other }] } },
    { video_info: { variants: [
      { bitrate: 9_000_000, url: high.replace('.mp4', '.m3u8') },
      { bitrate: 8_000_000, url: high.replace('/vid/', '/pl/') },
      { bitrate: 7_000_000, url: high.replace('video.twimg.com', 'other.test') },
      { bitrate: 2_000_000, content_type: 'video/mp4', url: high },
      { bitrate: 256_000, content_type: 'video/mp4', url: low },
    ] } },
  ];
  video.__reactFiber$mock = { return: { memoizedProps: { tweet: { extended_entities: { media } } } } };
  video.addEventListener(requestVideo, ({ detail }) => {
    video.dispatchEvent(new CustomEvent(responseVideo, { detail: playerMp4(video, detail) }));
  });
  assert.equal(xVideoSource(video), high);
  assert.equal(await resolveXVideo(post, poster, xVideoSource(video)), high);
  video.poster = poster.replace('12345', '98765');
  assert.equal(xVideoSource(video), other);
  video.poster = poster.replace('12345', '22222');
  assert.equal(xVideoSource(video), undefined);
});

test('播放器在上层容器，复用节点时读当前组件，无码率按尺寸选取', () => {
  const current = { source: { variants: [{ url: low }, { url: high }] } };
  const element = { parentElement: {
    __reactProps$mock: current,
    __reactFiber$mock: { memoizedProps: { variants: [{ url: other }] }, alternate: { memoizedProps: current } },
  } };
  assert.equal(playerMp4(element, xVideoPosterKey(poster)), high);
});

test('播放器单独提供的 MP4 仍需匹配媒体 ID，不能混入外站、其他视频或 HLS', () => {
  const key = xVideoPosterKey(poster);
  const resolve = (props, id = key) => playerMp4({ __reactFiber$mock: { memoizedProps: props } }, id);
  assert.equal(resolve({ progressiveSrc: low, downloadUrl: high }), high);
  assert.equal(resolve({ progressiveSrc: low, variants: [{ url: high, bitrate: 2000000 }] }), high);
  assert.equal(resolve({ progressiveSrc: low, downloadUrl: other }), low);
  assert.equal(resolve({ progressiveSrc: low, downloadUrl: other }, ''), undefined);
  assert.equal(resolve({ progressiveSrc: low.replace('.mp4', '.m3u8'), downloadUrl: high.replace('video.twimg.com', 'other.test') }), undefined);
  const inner = { source: { variants: [{ url: low.replace('.mp4', '.m3u8') }] } };
  const element = { __reactFiber$mock: { memoizedProps: inner, return: { memoizedProps: { progressiveSrc: high } } } };
  assert.equal(playerMp4(element, ''), high);
});

test('没有封面的 blob 仅接受当前播放器的唯一视频，不从帖子猜选视频', async () => {
  const video = new EventTarget();
  video.src = 'blob:https://x.com/abc';
  video.poster = '';
  const variants = [{ src: low }, { src: high }];
  const props = { source: { variants }, tweet: { extended_entities: { media: [{ video_info: { variants: [{ url: other }] } }] } } };
  video.__reactFiber$mock = { memoizedProps: props };
  video.addEventListener(requestVideo, ({ detail }) => {
    video.dispatchEvent(new CustomEvent(responseVideo, { detail: playerMp4(video, detail) }));
  });
  assert.equal(xVideoSource(video), high);
  variants.push({ src: other });
  assert.equal(xVideoSource(video), undefined);
  variants.length = 0;
  assert.equal(xVideoSource(video), undefined);
});

test('读取同帖外层、播放器嵌套字段和 source 标签，列表地址仅用来核对媒体', () => {
  const video = Object.assign(new EventTarget(), { src: 'blob:https://x.com/player', poster });
  video.addEventListener(requestVideo, ({ detail }) => {
    video.dispatchEvent(new CustomEvent(responseVideo, { detail: playerMp4(video, detail) }));
  });
  const video_info = { variants: [{ url: high }, { url: other, bitrate: 999 }] };
  for (const props of [{ video: { video_info } }, { source: { progressiveSrc: high } }, { mediaEntity: { video_info } }]) {
    video.__reactFiber$mock = { memoizedProps: props };
    assert.equal(xVideoSource(video), high);
  }
  video.__reactFiber$mock = {
    memoizedProps: { tweet: { id_str: '123' } },
    return: { memoizedProps: { tweet: { legacy: { id_str: '123', entities: { media: [{ video_info }] } } } } },
  };
  assert.equal(xVideoSource(video), high);
  video.poster = '';
  video.src = 'https://video.twimg.com/ext_tw_video/12345/pu/pl/main.m3u8';
  assert.equal(xVideoSource(video), high);
  video.__reactFiber$mock = {};
  assert.equal(xVideoSource(video), undefined);
  video.querySelectorAll = () => [{ src: high }, { src: other }];
  assert.equal(xVideoSource(video), high);
  video.src = 'blob:https://x.com/player';
  assert.equal(xVideoSource(video), undefined);
});

test('直链可用，页面事件与后台均拒绝不可信、错视频和分片地址', async () => {
  const video = new EventTarget();
  video.src = low;
  video.poster = poster;
  video.addEventListener(requestVideo, () => video.dispatchEvent(new CustomEvent(responseVideo, { detail: other })));
  assert.equal(xVideoSource(video), low);
  assert.equal(await resolveXVideo(post, '', high), high);
  const amplify = high.replace('ext_tw_video', 'amplify_video').replace('/pu/', '/');
  assert.equal(await resolveXVideo(post, poster.replace('ext_tw_video', 'amplify_video'), amplify), amplify);
  for (const src of [
    undefined, poster, 'blob:https://x.com/a', other, amplify, high.replace('https:', 'http:'),
    high.replace('video.twimg.com', 'video.twimg.com.evil.test'), high.replace('video.', 'user@video.'),
    high.replace('/vid/', '/pl/'), high.replace('.mp4', '.m3u8'),
  ]) await assert.rejects(resolveXVideo(post, poster, src), /MP4/);
});
