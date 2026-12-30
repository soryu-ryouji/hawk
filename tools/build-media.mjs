// node tools/build-media.mjs <hawk-media(.exe) 的输出路径> [amd64|arm64]
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const output = process.argv[2];
if (!output) throw new Error("请指定 hawk-media(.exe) 的输出路径");
const toolsDir = fileURLToPath(new URL(".", import.meta.url));
fs.mkdirSync(path.dirname(output), { recursive: true });

if (process.platform === "darwin") {
  const goarch =
    process.argv[3] ?? (process.arch === "arm64" ? "arm64" : "amd64");
  const arch = { amd64: "x86_64", arm64: "arm64" }[goarch];
  if (!arch) throw new Error(`不支持的 macOS 架构 ${goarch}`);
  execFileSync(
    "xcrun",
    [
      "--sdk",
      "macosx",
      "swiftc",
      path.join(toolsDir, "media-macos.swift"),
      "-O",
      "-parse-as-library",
      "-target",
      `${arch}-apple-macos13.0`,
      "-framework",
      "AVFoundation",
      "-framework",
      "CoreGraphics",
      "-framework",
      "CoreMedia",
      "-framework",
      "CoreVideo",
      "-o",
      output,
    ],
    { stdio: "inherit" },
  );
} else if (process.platform === "win32") {
  const vswhere = path.join(
    process.env["ProgramFiles(x86)"],
    "Microsoft Visual Studio",
    "Installer",
    "vswhere.exe",
  );
  const component = "Microsoft.VisualStudio.Component.VC.Tools.x86.x64";
  const query = [
    "-utf8",
    "-latest",
    "-products",
    "*",
    "-requires",
    component,
    "-find",
    "VC\\Auxiliary\\Build\\vcvars64.bat",
  ];
  const vcvars =
    fs.existsSync(vswhere) &&
    execFileSync(vswhere, query, { encoding: "utf8" }).trim();
  if (!vcvars)
    throw new Error("请安装 Visual Studio 的 C++ 桌面开发工具和 Windows SDK");

  // 中间文件留在项目内，编译成功后只发布 exe。
  const workRoot = path.join(toolsDir, ".tmp");
  fs.mkdirSync(workRoot, { recursive: true });
  const work = fs.mkdtempSync(path.join(workRoot, "hawk-media-"));
  try {
    const compile =
      'cl /nologo /utf-8 /O1 /MT /std:c++17 /EHsc /W4 /Fe:hawk-media.exe "%HAWK_MEDIA_SOURCE%"';
    const libs = "mfplat.lib mfreadwrite.lib mfuuid.lib ole32.lib propsys.lib";
    execFileSync(
      "cmd.exe",
      ["/d", "/s", "/c", `"call "${vcvars}" >nul && ${compile} /link ${libs}"`],
      {
        cwd: work,
        env: {
          ...process.env,
          HAWK_MEDIA_SOURCE: path.join(toolsDir, "media-windows.cpp"),
        },
        windowsVerbatimArguments: true,
        stdio: "inherit",
      },
    );
    fs.copyFileSync(path.join(work, "hawk-media.exe"), output);
  } finally {
    // Windows 可能短暂占用刚生成的 exe。清理失败不应覆盖编译或复制结果。
    try {
      await fs.promises.rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (error) {
      console.warn("[build-media] 临时目录清理失败：", error.message);
    }
  }
} else {
  throw new Error("hawk-media 仅支持在 Windows 或 macOS 上构建");
}
