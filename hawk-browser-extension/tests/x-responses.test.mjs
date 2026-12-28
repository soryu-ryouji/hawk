import test from 'node:test';
import assert from 'node:assert/strict';
import { indexPosts, indexedMp4, isTweetResponse } from '../lib/x-responses.ts';
import { componentPost } from '../lib/x-post.ts';
import { playerMp4, resolveXVideo, xVideoPosterKey, xVideoSource } from '../lib/x-video.ts';

const id = '2130000000000000001';
const poster = 'https://pbs.twimg.com/amplify_video_thumb/123/img/cover.jpg';
const mp4 = 'https://video.twimg.com/amplify_video/123/vid/avc1/1920x1080/a.mp4?tag=1';
const other = mp4.replace('/123/', '/456/');
const stream = 'https://video.twimg.com/amplify_video/123/pl/index.m3u8';
const page = 'https://x.com/test/status/' + id + '/video/1';
const video = { type: 'video', media_url_https: poster, video_info: { variants: [
  { url: stream }, { url: other, bitrate: 6000 }, { url: mp4, bitrate: 1000 },
] } };
const tweet = { rest_id: id, legacy: { id_str: id, extended_entities: { media: [video] }, full_text: '不保留正文' } };
const wrapped = { __typename: 'TweetWithVisibilityResults', tweet };

test('纯图片帖从同帖外层或页面索引取完整顺序，缩略列表不会覆盖整组', () => {
  const photos = ['First', 'Second', 'Third', 'Last'].map((name) => ({
    type: 'photo', media_url_https: 'https://pbs.twimg.com/media/' + name + '.jpg',
  }));
  const entry = (media) => ({ rest_id: id, legacy: { extended_entities: { media } } });
  const node = { __reactFiber$mock: { memoizedProps: { tweet: {
    id_str: id, entities: { media: [{ type: 'photo', media_url_https: 'https://pbs.twimg.com/media/Third?format=webp&name=small' }] },
  } } } };
  const expected = photos.map((item) => item.media_url_https);
  node.__reactFiber$mock.return = { memoizedProps: { tweet: entry(photos) } };
  assert.deepEqual(componentPost(node).items.map((item) => item.url), expected);
  delete node.__reactFiber$mock.return;
  const posts = new Map();
  for (const media of [photos, photos.slice(0, 2), photos.slice(0, 1)]) indexPosts(posts, { data: entry(media) });
  assert.deepEqual(componentPost(node, posts).items.map((item) => item.url), expected);
  assert.deepEqual(componentPost({}, posts, id).items.map((item) => item.url), expected);
  const unrelated = { ...photos[0], media_url_https: 'https://pbs.twimg.com/media/Unrelated.jpg' };
  node.__reactFiber$mock.memoizedProps.tweet.entities.media = [unrelated];
  assert.deepEqual(componentPost(node, posts).items, [{ url: unrelated.media_url_https }]);
});

test('轮播列表可来自 mediaItems 或 media_entities2，包含其他帖子链接的列表不会被合并', () => {
  const photos = Array.from({ length: 120 }, (_, i) => ({
    type: 'photo', media_url_https: 'https://pbs.twimg.com/media/Slide' + i + '.jpg',
    expanded_url: 'https://x.com/artist/status/' + id + '/photo/' + (i + 1),
  }));
  const preview = { id_str: id, extended_entities: { media: photos.slice(0, 20) } };
  const carousel = { rest_id: id, media_entities2: photos };
  const expected = photos.map((photo) => ({ url: photo.media_url_https }));
  for (const props of [
    { tweet: { ...carousel, legacy: preview } },
    { tweet: preview, mediaItems: photos },
    { mediaItems: photos },
  ]) assert.deepEqual(componentPost({ __reactFiber$test: { memoizedProps: props } }, undefined, id)?.items, expected);
  const posts = new Map();
  indexPosts(posts, { data: { tweet_results: { result: carousel } } });
  assert.deepEqual(posts.get(id)?.items, expected);
  const mixed = [...photos, { ...photos[0], expanded_url: 'https://x.com/artist/status/123/photo/1' }];
  const element = { __reactFiber$test: { memoizedProps: { mediaItems: mixed } } };
  assert.equal(componentPost(element, undefined, id), undefined);
});

test('同帖视频短列表不覆盖完整混排，也不丢失已匹配到的 MP4', () => {
  const posts = new Map();
  const photo = { type: 'photo', media_url_https: 'https://pbs.twimg.com/media/Photo.jpg' };
  const hls = { ...video, video_info: { variants: [{ url: stream }] } };
  for (const media of [[photo, hls], [video], [photo, hls]]) {
    indexPosts(posts, { data: { rest_id: id, legacy: { extended_entities: { media } } } });
  }
  assert.deepEqual(posts.get(id).items, [{ url: photo.media_url_https }, { url: mp4, poster }]);
});

test('只检查 X 的帖子/时间线响应，排除私信、设置、外站与伪造 URL', () => {
  for (const url of [
    'https://x.com/i/api/graphql/test-id/TweetDetail?features=1',
    'https://api.x.com/graphql/test_id/TweetResultByRestId',
    'https://twitter.com/i/api/graphql/a/HomeLatestTimeline',
  ]) assert.ok(isTweetResponse(url));
  for (const url of [
    'https://x.com/i/api/graphql/a/DMConversationTimeline',
    'https://x.com/i/api/graphql/a/Settings?name=TweetDetail',
    'https://x.com.evil.test/i/api/graphql/a/TweetDetail',
    'https://x.com:8080/i/api/graphql/a/TweetDetail',
    'https://example.org/?url=https://x.com/i/api/graphql/a/TweetDetail',
    'https://x.com/i/api/graphql/a/TweetDetail/fake', '',
  ]) assert.equal(isTweetResponse(url), false);
});

test('从可见性包装提取视频，引用帖独立，不保留原帖和正文，未经匹配不返回其他帖', () => {
  const posts = new Map();
  const quote = { rest_id: '777', legacy: { extended_entities: { media: [
    { ...video, media_url_https: poster.replace('/123/', '/456/'), video_info: { variants: [{ url: other }] } },
  ] } } };
  indexPosts(posts, { data: { tweetResult: { result: {
    ...wrapped, tweet: { ...tweet, quoted_status_result: { result: quote } },
  } } } });
  assert.equal(posts.size, 2);
  assert.equal(indexedMp4(posts, 'amplify_video:123'), mp4);
  assert.equal(indexedMp4(posts, 'amplify_video:000'), undefined);
  assert.equal(indexedMp4(posts, ''), undefined);
  assert.deepEqual(posts.get(id), { id, link: undefined, items: [{ url: mp4, poster }] });
  assert.equal(componentPost({}, posts, id).items[0].url, mp4);
  const nested = { __reactFiber$mock: { memoizedProps: { tweet: { id_str: '777' } } } };
  assert.equal(componentPost(nested, posts, id).id, '777');
  assert.equal(componentPost({}, posts, '111'), undefined);
});

test('忽略错帖、异常数据和无关响应，页面索引有界', () => {
  const posts = new Map();
  const cyclic = {};
  cyclic.ref = cyclic;
  indexPosts(posts, { data: cyclic });
  for (const response of [null, {}, { data: { ...tweet, rest_id: '222' } }, { data: { rest_id: '222', legacy: {} } }]) {
    indexPosts(posts, response);
  }
  assert.equal(posts.size, 0);
  for (let n = 0; n < 150; n++) {
    indexPosts(posts, { data: { rest_id: String(n), legacy: { extended_entities: { media: [video] } } } });
  }
  assert.equal(posts.size, 128);
  assert.ok(!posts.has('0') && posts.has('149'));
});

test('占位封面不屏蔽直链，同一帖内不完整的缩略图数据不遮住外层视频规格', () => {
  const element = Object.assign(new EventTarget(), { poster: 'blob:https://x.com/placeholder', src: mp4 });
  assert.equal(xVideoSource(element), mp4);
  element.__reactFiber$mock = {
    memoizedProps: { tweet: { id_str: id, entities: { media: [{ type: 'video', media_url_https: poster }] } } },
    return: { memoizedProps: { tweet: wrapped } },
  };
  assert.equal(componentPost(element).items[0].url, mp4);
  assert.equal(playerMp4(element, xVideoPosterKey(poster)), mp4);
  element.__reactFiber$mock.return.memoizedProps = { source: { variants: [{ url: mp4 }] } };
  assert.equal(playerMp4(element, xVideoPosterKey(poster)), mp4);
  assert.equal(playerMp4(element, ''), undefined);
});

test('已知播放列表和没有媒体地址分别提示，不会将播放列表送入下载', async () => {
  const source = { ...video, video_info: { variants: [{ url: stream }] } };
  const element = { __reactFiber$mock: { memoizedProps: { tweet: { id_str: id, mediaDetails: [source] } } } };
  assert.equal(componentPost(element).items[0].url, stream);
  await assert.rejects(resolveXVideo(page, poster, stream), /HLS/);
  await assert.rejects(resolveXVideo(page, poster, 'blob:https://x.com/player'), /刷新原帖/);
});
