// FFmpeg 只负责制作测试视频，不是构建或运行时依赖。Windows/macOS 验证 daemon 仅靠同目录的 hawk-media 完成派生。
// 用法：node tools/video-smoke.mjs [--keep]
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { probeFreePort } from "../hawk-app/scripts/test-web-server.mjs";

const tmpRoot = path.join(import.meta.dirname, ".tmp");
const token = "video-smoke-admin-token";

// 浏览器预览回归也使用同一套工具定位与隔离规则。
export function videoTestTools(defaultBin) {
  const windows = process.platform === "win32";
  const nativeMedia = windows || process.platform === "darwin";
  const ext = windows ? ".exe" : "";
  const tools =
    process.env.HAWK_MEDIA_TOOLS_DIR ||
    path.join(tmpRoot, "ffmpeg-9.1", "ffmpeg-9.1-essentials_build", "bin");
  const ffmpeg = path.resolve(tools, "ffmpeg" + ext);
  assert(
    fs.existsSync(ffmpeg),
    `缺少 ${ffmpeg}，请运行 tools/fetch-ffmpeg.ps1 或设置 HAWK_MEDIA_TOOLS_DIR`,
  );
  const daemon = path.resolve(
    process.env.HAWK_DAEMON_EXE || path.join(defaultBin, "hawk-daemon" + ext),
  );
  assert(
    fs.existsSync(daemon),
    `缺少 ${daemon}，请先构建 daemon 或设置 HAWK_DAEMON_EXE`,
  );
  const daemonEnv = { HAWK_DAEMON_EXE: daemon };
  const bin = path.dirname(daemon);
  if (nativeMedia) {
    const helper = path.join(bin, "hawk-media" + ext);
    assert(fs.existsSync(helper), `缺少 ${helper}`);
  }
  for (const name of ["ffmpeg" + ext, "ffprobe" + ext]) {
    assert(!fs.existsSync(path.join(bin, name)), `daemon 目录中仍有 ${name}`);
  }
  const missing = path.join(bin, "no-media-tools");
  assert(!fs.existsSync(missing));
  daemonEnv.PATH = missing;
  daemonEnv.HAWK_FFMPEG = "";
  daemonEnv.HAWK_FFPROBE = "";
  function generate(...args) {
    execFileSync(ffmpeg, ["-nostdin", "-v", "error", "-y", ...args], {
      windowsHide: true,
      timeout: 30000,
    });
  }
  return { daemonEnv, generate, nativeMedia };
}

async function request(base, method, route, body, headers = {}) {
  const response = await fetch(base + route, {
    signal: AbortSignal.timeout(5000),
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let envelope;
  try {
    envelope = text ? JSON.parse(text) : null;
  } catch {
    envelope = null;
  }
  return { response, envelope, text };
}

const videos = [
  { file: "sample.mp4", width: 640, height: 360, ms: 2000, audio: true },
  { file: "portrait.mp4", width: 360, height: 640, ms: 2000 },
  { file: "short.mp4", width: 320, height: 180, ms: 200 },
  { file: "定位 测试.mp4", width: 320, height: 240, ms: 2000, seek: true },
  { file: "large.mp4", width: 1920, height: 1080, ms: 1500 },
  {
    file: "rotated.mp4",
    width: 360,
    height: 640,
    ms: 2000,
    audio: true,
    rotated: true,
  },
];

function makeLibrary(library, generate) {
  for (const { file, width, height, ms, audio, rotated, seek } of videos) {
    const output = path.join(library, file);
    if (seek) {
      // 第一个关键帧为红色。定位到一秒时应是蓝色。
      generate(
        "-f",
        "lavfi",
        "-i",
        "color=red:size=320x240:rate=5,drawbox=color=blue:t=fill:enable='gte(t,0.6)'",
        "-t",
        "2",
        "-c:v",
        "libx264",
        "-g",
        "60",
        "-sc_threshold",
        "0",
        output,
      );
      continue;
    }
    if (rotated) {
      // 复制视频流，只写旋转矩阵，验证读取者会按显示方向取帧。
      generate(
        "-display_rotation:v:0",
        "90",
        "-i",
        path.join(library, "sample.mp4"),
        "-c",
        "copy",
        output,
      );
      continue;
    }
    const source = audio
      ? `color=red:size=${width}x${height}:rate=30,drawbox=x=iw/2:y=0:w=iw/2:h=ih:color=blue:t=fill`
      : `testsrc2=size=${width}x${height}:rate=30`;
    generate(
      "-f",
      "lavfi",
      "-i",
      source,
      ...(audio
        ? [
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=1000:sample_rate=44100",
            "-c:a",
            "aac",
          ]
        : ["-an"]),
      "-t",
      String(ms / 1000),
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      output,
    );
  }
  fs.writeFileSync(path.join(library, "future.glb"), "glTF-smoke");
  // 扫描器会跳过最近一秒仍可能在写入的文件。
  const mtime = new Date(Date.now() - 5000);
  for (const name of fs.readdirSync(library))
    fs.utimesSync(path.join(library, name), mtime, mtime);
}

async function waitForMedia(base, child, nativeMedia) {
  let pending;
  for (let i = 0; i < 100; i++) {
    assert(
      child.exitCode === null && child.signalCode === null,
      `daemon 意外退出 ${child.exitCode ?? child.signalCode}`,
    );
    const { response, envelope } = await request(
      base,
      "POST",
      "/api/v1/item/list",
      { limit: 100 },
    );
    assert(
      response.ok && envelope?.status === "success",
      `item/list 失败：${response.status}`,
    );
    const items = new Map(
      envelope.data.items.map((entry) => [entry.path, entry]),
    );
    pending = [];
    for (const { file } of videos) {
      const entry = items.get(file);
      if (entry) {
        assert.equal(entry.resource_kind, "video", file);
        assert.notEqual(entry.media?.status, "failed", `${file} 视频派生失败`);
        if (!nativeMedia)
          assert.equal(
            entry.media?.status,
            "pending",
            `${file} 应保持待派生状态`,
          );
      }
      if (!entry || (nativeMedia && entry.media?.status !== "ready"))
        pending.push(file);
    }
    if (!pending.length && items.has("future.glb")) {
      assert.equal(items.get("future.glb").resource_kind, "model");
      return items;
    }
    await sleep(200);
  }
  throw new Error(
    `扫描或视频派生超时，未就绪的文件：${pending.join(", ") || "future.glb"}`,
  );
}

async function checkVideo(base, item, expected, sharp) {
  const { file, width, height, ms, audio, rotated } = expected;
  assert(
    Math.abs(item.media.duration_ms - ms) <= 100,
    `${file} 时长错误：${item.media.duration_ms}`,
  );
  assert.equal(item.media.video_codec, "h264", file);
  assert.equal(item.media.has_audio, !!audio, file);
  assert.equal(item.media.audio_codec, audio ? "aac" : "", file);
  assert.deepEqual(
    [item.width, item.height],
    [width, height],
    `${file} 显示尺寸错误`,
  );
  for (const size of [512, 1024]) {
    const thumb = await fetch(
      `${base}/api/v1/item/thumbnail?id=${encodeURIComponent(item.id)}&size=${size}`,
      {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(5000),
      },
    );
    assert.equal(thumb.status, 200, `${file} 缺少 ${size} 海报`);
    assert.equal(thumb.headers.get("content-type"), "image/webp");
    const { data, info } = await sharp(Buffer.from(await thumb.arrayBuffer()))
      .raw()
      .toBuffer({ resolveWithObject: true });
    const scale = Math.min(1, size / Math.max(width, height));
    assert.deepEqual(
      [info.width, info.height],
      [Math.round(width * scale), Math.round(height * scale)],
      `${file} 海报尺寸错误`,
    );
    if (expected.seek)
      assert(data[2] > 180 && data[0] < 80, "应抽取一秒处的画面");
    if (rotated) {
      // 原视频左红右蓝，逆时针 90 度后上蓝下红。只对比宽高无法区分正反。
      const top = Math.floor(info.height / 4) * info.width * info.channels;
      const bottom =
        Math.floor((info.height * 3) / 4) * info.width * info.channels;
      assert(
        data[top + 2] > 180 && data[bottom] > 180,
        `${file} 海报旋转方向错误`,
      );
    }
  }
  console.log(
    `✓ ${file} ${width}×${height}，${item.media.duration_ms} ms，${item.media.audio_codec || "无音轨"}，两档海报`,
  );
}

async function checkPlayback(base, item, sample) {
  const filePath = `/api/v1/item/file?id=${encodeURIComponent(item.id)}&path=${encodeURIComponent(item.path)}`;
  const head = await fetch(base + filePath, {
    method: "HEAD",
    headers: { authorization: `Bearer ${token}` },
  });
  assert(
    head.status === 200 &&
      head.headers.get("content-type")?.startsWith("video/mp4"),
    "HEAD/MIME 错误",
  );
  assert(head.headers.get("accept-ranges") === "bytes", "缺少 Accept-Ranges");
  const range = await fetch(base + filePath, {
    headers: { authorization: `Bearer ${token}`, range: "bytes=100-199" },
  });
  const bytes = Buffer.from(await range.arrayBuffer());
  const original = fs.readFileSync(sample).subarray(100, 200);
  assert(range.status === 206 && bytes.equals(original), "Range 字节不一致");
  assert(
    range.headers.get("content-range") ===
      `bytes 100-199/${fs.statSync(sample).size}`,
    "Content-Range 错误",
  );

  const playback = await request(base, "POST", "/api/v1/item/playback", {
    id: item.id,
    path: item.path,
  });
  assert(
    playback.response.ok && playback.envelope?.data?.url,
    `playback 创建失败：${playback.text}`,
  );
  const playbackURL = new URL(playback.envelope.data.url, `${base}/api/v1/`);
  assert(
    !playbackURL.searchParams.has("token") &&
      playbackURL.searchParams.has("playback"),
    "播放 URL 凭证形式错误",
  );
  const played = await fetch(playbackURL, { headers: { range: "bytes=0-99" } });
  assert(played.status === 206, `播放会话 Range 失败：${played.status}`);
  const ticket = playbackURL.searchParams.get("playback");
  const released = await request(
    base,
    "DELETE",
    `/api/v1/item/playback/${encodeURIComponent(ticket)}`,
  );
  assert(released.response.ok, `播放会话释放失败：${released.text}`);
  const revoked = await fetch(playbackURL);
  assert(revoked.status === 401, `释放后的播放会话仍可用：${revoked.status}`);
  console.log("✓ HEAD、Range、playback 创建和释放");
}

if (import.meta.main) {
  const { daemonEnv, generate, nativeMedia } = videoTestTools(
    path.resolve(import.meta.dirname, "../hawk-daemon"),
  );
  const sharp = createRequire(
    new URL("../hawk-app/package.json", import.meta.url),
  )("sharp");
  fs.mkdirSync(tmpRoot, { recursive: true });
  const work = fs.mkdtempSync(path.join(tmpRoot, "video-smoke-"));
  if (path.dirname(work) !== tmpRoot) throw new Error("invalid smoke workdir");
  const library = path.join(work, "library");
  const log = path.join(work, "daemon.log");
  let child;
  try {
    fs.mkdirSync(library);
    makeLibrary(library, generate);
    const port = await probeFreePort();
    const base = `http://127.0.0.1:${port}`;
    const env = { ...process.env, HAWK_ADMIN_TOKEN: token };
    // Windows 可能将 PATH 保存为 Path，避免子进程收到重复的环境项。
    if (process.platform === "win32") delete env.Path;
    const fd = fs.openSync(log, "w");
    try {
      child = spawn(
        daemonEnv.HAWK_DAEMON_EXE,
        [
          "local",
          library,
          "--port",
          String(port),
          "--identity-dir",
          path.join(work, "identity"),
          "--cache-parent",
          path.join(work, "cache"),
        ],
        {
          env: { ...env, ...daemonEnv },
          windowsHide: true,
          stdio: ["ignore", fd, fd],
        },
      );
    } finally {
      fs.closeSync(fd);
    }
    await once(child, "spawn");
    for (let i = 0; ; i++) {
      assert(
        child.exitCode === null && child.signalCode === null,
        `daemon 启动失败 ${child.exitCode ?? child.signalCode}`,
      );
      assert(i < 100, "daemon 启动超时");
      const { envelope } = await request(
        base,
        "GET",
        "/api/v1/app/startup",
      ).catch((err) => {
        if (err.cause?.code !== "ECONNREFUSED") throw err;
        return {};
      });
      if (envelope?.data?.status === "ready") break;
      if (envelope?.data?.status === "error")
        throw new Error(envelope.data.message);
      await sleep(200);
    }
    const items = await waitForMedia(base, child, nativeMedia);
    if (nativeMedia) {
      for (const expected of videos)
        await checkVideo(base, items.get(expected.file), expected, sharp);
    } else {
      console.log("✓ Linux 不运行视频派生工具，素材保持待派生状态");
    }
    await checkPlayback(
      base,
      items.get("sample.mp4"),
      path.join(library, "sample.mp4"),
    );
  } catch (error) {
    console.error(error);
    if (fs.existsSync(log))
      console.error(fs.readFileSync(log, "utf8").slice(-12000));
    process.exitCode = 1;
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const closed = once(child, "close");
      child.kill();
      await closed;
    }
    if (!process.argv.includes("--keep") && !process.exitCode)
      fs.rmSync(work, { recursive: true, force: true });
    else console.log(`冒烟产物：${work}`);
  }
}
