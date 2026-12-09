import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import yaml from "js-yaml";

const outputDir = resolve(process.argv[2] || "release");

function readFeed(arch) {
  const filePath = join(
    outputDir,
    `latest-mac-${arch}.yml`
  );

  if (!existsSync(filePath)) {
    throw new Error(`找不到更新清单：${filePath}`);
  }

  const feed = yaml.load(
    readFileSync(filePath, "utf8")
  );

  if (!feed || typeof feed !== "object") {
    throw new Error(`更新清单格式错误：${filePath}`);
  }

  if (!feed.version) {
    throw new Error(`更新清单缺少 version：${filePath}`);
  }

  if (!Array.isArray(feed.files) || feed.files.length === 0) {
    throw new Error(`更新清单缺少 files：${filePath}`);
  }

  const expected = `-mac-${arch}.`;

  if (!feed.files.some(file =>
    typeof file.url === "string" &&
    file.url.includes(expected)
  )) {
    throw new Error(
      `${arch} 更新清单中没有找到对应架构的安装文件`
    );
  }

  console.log(
    `[mac-feed] ${arch}: ${feed.files.length} files`
  );

  return feed;
}

// 读取两个架构的更新清单
const x64 = readFeed("x64");
const arm64 = readFeed("arm64");

// 确保两个构建属于相同版本
if (x64.version !== arm64.version) {
  throw new Error(
    `版本不一致：x64=${x64.version}, arm64=${arm64.version}`
  );
}

// 合并两个架构的文件信息
const mergedFiles = [
  ...x64.files,
  ...arm64.files
];

// 生成统一更新清单
const merged = {
  ...x64,
  files: mergedFiles
};

// files 数组已经包含两个架构的完整校验信息，
// 删除只适用于单个默认安装包的旧字段。
delete merged.path;
delete merged.sha512;

// 写入 electron-updater 使用的标准文件名
const outputPath = join(outputDir, "latest-mac.yml");

writeFileSync(
  outputPath,
  yaml.dump(merged, {
    lineWidth: -1,
    noRefs: true
  }),
  "utf8"
);

console.log(
  `[mac-feed] 合并成功：${mergedFiles.length} files`
);

console.log(`[mac-feed] 输出：${outputPath}`);
