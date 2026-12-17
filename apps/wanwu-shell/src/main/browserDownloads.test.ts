import assert from "node:assert/strict";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  allocateUniqueDownloadPath,
  buildDownloadFileName,
  extensionFromMime,
  formatBytes,
  inferDownloadFileName,
  isAttachmentTriggerText,
  isInsideDownloadsDir,
  listDownloadedFilesOnDisk,
} from "./browserDownloads.ts";

const fixed = new Date(2026, 11, 16, 15, 4, 9);
assert.equal(buildDownloadFileName("报错截图.png", "image/png", fixed), "20261216-150409-报错截图.png");
assert.equal(buildDownloadFileName("../../evil:file?.txt", "text/plain", fixed), "20261216-150409-evil_file_.txt");
assert.equal(
  buildDownloadFileName("download", "image/jpeg; charset=binary", fixed),
  "20261216-150409-download.jpg",
);
assert.equal(buildDownloadFileName("", "application/pdf", fixed), "20261216-150409-attachment.pdf");
assert.equal(extensionFromMime("application/zip"), ".zip");

const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), "wanwu-dl-"));
try {
  const fixed2 = new Date(2026, 11, 16, 15, 5, 0);
  const p1 = allocateUniqueDownloadPath(dir, "image.png", "image/png", fixed2);
  fsSync.writeFileSync(p1, "one");
  const p2 = allocateUniqueDownloadPath(dir, "image.png", "image/png", fixed2);
  assert.notEqual(p2, p1);
  assert.equal(path.basename(p2), "20261216-150500-image-2.png");
  assert.equal(isInsideDownloadsDir(p1, { WANWU_BROWSER_DOWNLOAD_DIR: dir }), true);
  assert.equal(isInsideDownloadsDir(path.join(dir, "..", "other.png"), { WANWU_BROWSER_DOWNLOAD_DIR: dir }), false);
} finally {
  fsSync.rmSync(dir, { recursive: true, force: true });
}

const listDir = fsSync.mkdtempSync(path.join(os.tmpdir(), "wanwu-dl-list-"));
try {
  const oldFile = path.join(listDir, "old.log");
  const newFile = path.join(listDir, "new.png");
  const partial = path.join(listDir, "pending.png.crdownload");
  fsSync.writeFileSync(oldFile, "old");
  fsSync.utimesSync(oldFile, new Date(1000), new Date(1000));
  fsSync.writeFileSync(newFile, "new");
  fsSync.writeFileSync(partial, "tmp");

  const list = await listDownloadedFilesOnDisk(listDir, 10);
  assert.deepEqual(
    list.map((e) => e.fileName),
    ["new.png", "old.log"],
  );
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(isAttachmentTriggerText("获取附件"), true);
  assert.equal(isAttachmentTriggerText("TOOLKIT"), true);
  assert.equal(isAttachmentTriggerText("保存草稿"), false);

  assert.equal(
    inferDownloadFileName(
      "%E6%8A%A5%E9%94%99%E6%88%AA%E5%9B%BE.png",
      "https://blob.core.chinacloudapi.cn/a/b",
      "image/png",
    ),
    "报错截图.png",
  );
  assert.equal(
    inferDownloadFileName(
      "download.aspx",
      "https://storage.blob.core.chinacloudapi.cn/case/blob?rscd=attachment%3Bfilename*%3DUTF-8%27%27%E7%BD%91%E7%BB%9C%E6%8A%93%E5%8C%85.har",
      "application/octet-stream",
    ),
    "网络抓包.har",
  );
  assert.equal(
    inferDownloadFileName(
      "getfile",
      "https://portal.corp.com/api/getfile?filename=vpn-trace.log&token=xyz",
      "text/plain",
    ),
    "vpn-trace.log",
  );
  assert.equal(
    inferDownloadFileName(
      "download",
      "https://xxx.blob.core.chinacloudapi.cn/attach/20261215/error-screen.png?sv=2024&sig=abc",
      "image/png",
    ),
    "error-screen.png",
  );
} finally {
  fsSync.rmSync(listDir, { recursive: true, force: true });
}

console.log("browserDownloads tests passed");
