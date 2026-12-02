import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, link, lstat, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, parse, resolve } from "node:path";
import remarkParse from "remark-parse";
import remarkMath from "remark-math";
import { remarkFormattingPlugins } from "../lib/markdown-formatting.mjs";
import { unified } from "unified";

const maxImageBytes = 12 * 1024 * 1024;
const markdownParser = unified().use(remarkParse).use(remarkFormattingPlugins).use(remarkMath);

/** @typedef {import("node:http").IncomingMessage} Request */
/** @typedef {{path: string, publicFile: string, draftFile?: string, created: boolean}} PostImage */

/** @param {Request} request */
async function readImageBody(request) {
  const declaredSize = Number(request.headers["content-length"] || 0);
  if (declaredSize > maxImageBytes) throw new Error("图片不能超过 12 MB");

  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxImageBytes) throw new Error("图片不能超过 12 MB");
    chunks.push(chunk);
  }
  if (!size) throw new Error("没有收到图片内容");
  return Buffer.concat(chunks);
}

/** @param {Buffer} buffer */
function detectImageType(buffer) {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return { extension: "png", mediaType: "image/png" };
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { extension: "jpg", mediaType: "image/jpeg" };
  }
  const signature = buffer.subarray(0, 12).toString("ascii");
  if (signature.startsWith("GIF87a") || signature.startsWith("GIF89a")) {
    return { extension: "gif", mediaType: "image/gif" };
  }
  if (signature.startsWith("RIFF") && signature.slice(8, 12) === "WEBP") {
    return { extension: "webp", mediaType: "image/webp" };
  }
  if (buffer.length >= 12 && buffer.subarray(4, 8).toString("ascii") === "ftyp") {
    const brand = buffer.subarray(8, 12).toString("ascii");
    if (brand === "avif" || brand === "avis") {
      return { extension: "avif", mediaType: "image/avif" };
    }
  }
  throw new Error("只支持 PNG、JPEG、GIF、WebP 或 AVIF 图片");
}

/** @param {unknown} filename */
function safeImageStem(filename) {
  let decodedName = "";
  try {
    decodedName = decodeURIComponent(String(filename || ""));
  } catch {
    throw new Error("图片文件名无法识别");
  }
  return parse(decodedName)
    .name
    .normalize("NFKC")
    .trim()
    .replace(/[\s_]+/g, "-")
    .replace(/[^\p{L}\p{N}-]+/gu, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48) || "image";
}

/** Portable Markdown URLs are also relative to content/drafts on disk.
 * @param {string} url */
function postImagePath(url) {
  const path = url.split(/[?#]/, 1)[0].replace(/^\.?\//, "");
  if (!path.startsWith("images/posts/")) return undefined;
  const parts = decodeURIComponent(path).split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || /[\\\u0000-\u001f]/u.test(part))) {
    throw new Error("文章图片路径无效");
  }
  return parts.join("/");
}

/** Reject symlink components, including an image tree linked outside the project.
 * @param {string} projectRoot @param {string} path */
async function imageFile(projectRoot, path) {
  let current = projectRoot;
  const parts = path.split("/");
  for (const [index, part] of parts.entries()) {
    current = resolve(current, part);
    const entry = await lstat(current).catch((error) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!entry) return undefined;
    if (index === parts.length - 1 ? !entry.isFile() : !entry.isDirectory()) {
      throw new Error(`图片路径必须使用普通文件和目录：${path}`);
    }
  }
  return current;
}

/** @param {Request} request @param {string} projectRoot */
export async function saveDraftImage(request, projectRoot) {
  if (!request.headers["x-file-name"]) throw new Error("缺少图片文件名请求头");
  const body = await readImageBody(request);
  const type = detectImageType(body);
  const stem = safeImageStem(request.headers["x-file-name"]);
  const digest = createHash("sha256").update(body).digest("hex").slice(0, 12);
  const now = new Date();
  const year = String(now.getFullYear());
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const filename = `${stem}-${digest}.${type.extension}`;
  const path = `images/posts/${year}/${month}/${filename}`;
  const draftPath = `content/drafts/${path}`;
  const existing = await imageFile(projectRoot, draftPath) || await imageFile(projectRoot, `public/${path}`);
  if (existing) {
    if (!(await readFile(existing)).equals(body)) throw new Error(`图片文件名冲突：${path}`);
  } else {
    const destination = resolve(projectRoot, draftPath);
    await mkdir(dirname(destination), { recursive: true });
    const temporary = `${destination}.${randomUUID()}.tmp`;
    await writeFile(temporary, body, { flag: "wx" });
    try {
      await link(temporary, destination).catch(async (error) => {
        if (error.code !== "EEXIST" || !(await readFile(destination)).equals(body)) throw error;
      });
    } finally {
      await unlink(temporary);
    }
  }
  return { path, filename, mediaType: type.mediaType };
}

/** @param {string} projectRoot @param {string} url */
export async function readDraftImage(projectRoot, url) {
  const path = postImagePath(url);
  if (!path) return undefined;
  const draftFile = await imageFile(projectRoot, `content/drafts/${path}`);
  if (!draftFile) return undefined;
  const body = await readFile(draftFile);
  return { body, mediaType: detectImageType(body).mediaType };
}

/** Resolve real Markdown destinations, ignoring code examples, remote URLs and unused definitions.
 * @param {string} markdown */
export function postImagePaths(markdown) {
  /** @type {Set<string>} */
  const urls = new Set();
  /** @type {Set<string>} */
  const references = new Set();
  /** @type {Map<string, string>} */
  const definitions = new Map();
  /** @param {import("mdast").Nodes} node */
  function visit(node) {
    if (node.type === "image" || node.type === "link") urls.add(node.url);
    if (node.type === "imageReference" || node.type === "linkReference") references.add(node.identifier);
    if (node.type === "definition" && !definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
    if ("children" in node) node.children.forEach(visit);
  }
  visit(markdownParser.parse(markdown));
  for (const reference of references) {
    const url = definitions.get(reference);
    if (url) urls.add(url);
  }
  return new Set([...urls].map(postImagePath).filter((path) => path !== undefined));
}

/** @param {string} projectRoot @param {string} markdown @returns {Promise<PostImage[]>} */
export async function collectPostImages(projectRoot, markdown) {
  const images = [];
  for (const path of postImagePaths(markdown)) {
    const draftFile = await imageFile(projectRoot, `content/drafts/${path}`);
    const publicFile = await imageFile(projectRoot, `public/${path}`);
    if (!draftFile && !publicFile) throw new Error(`找不到正文引用的图片：${path}`);
    if (draftFile) {
      const body = await readFile(draftFile);
      detectImageType(body);
    }
    images.push({ path, publicFile: publicFile || resolve(projectRoot, "public", path), draftFile, created: false });
  }
  return images;
}

/** @param {PostImage[]} images */
export async function preparePostImages(images) {
  for (const image of images) {
    if (!image.draftFile) continue;
    await mkdir(dirname(image.publicFile), { recursive: true });
    try {
      await copyFile(image.draftFile, image.publicFile, constants.COPYFILE_EXCL);
      image.created = true;
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== "EEXIST") throw error;
      if (!(await readFile(image.publicFile)).equals(await readFile(image.draftFile))) {
        throw new Error(`正式目录存在同名但内容不同的图片：${image.path}`);
      }
    }
  }
}

/** @param {PostImage[]} images */
export async function rollbackPostImages(images) {
  for (const image of images) {
    if (image.created) await unlink(image.publicFile);
  }
}

/** @param {PostImage[]} images @param {string[]} remainingDrafts */
export async function removePublishedDraftImages(images, remainingDrafts) {
  const retained = new Set(remainingDrafts.flatMap((markdown) => [...postImagePaths(markdown)]));
  for (const image of images) {
    if (image.draftFile && !retained.has(image.path) &&
        (await readFile(image.draftFile)).equals(await readFile(image.publicFile))) {
      await unlink(image.draftFile);
    }
  }
}
