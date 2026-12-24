import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import { parseFrontMatter } from "../lib/front-matter.mjs";
import { remarkFormattingPlugins } from "../lib/markdown-formatting.mjs";
import { parseMarkdownTitle } from "../lib/markdown-title.mjs";
import createLocalLlmPlugin from "../build/local-llm-plugin.mjs";
import createLocalPostsPlugin from "../build/local-posts-plugin.mjs";
import { generatePosts } from "../scripts/generate-posts.mjs";

// Structural checks span the same UI responsibilities after component extraction.
async function readUiSource() {
  const directories = [new URL("../app/", import.meta.url), new URL("../lib/", import.meta.url)];
  const sources = [];
  for (const directory of directories) {
    for (const file of await readdir(directory, { recursive: true })) {
      if (!/\.tsx?$/.test(file) || file.includes("generated-post")) continue;
      sources.push(await readFile(new URL(file, directory), "utf8"));
    }
  }
  return sources.join("\n");
}

async function render() {
  const repository = process.env.GITHUB_REPOSITORY?.split("/")[1] ?? "";
  const basePath = process.env.GITHUB_ACTIONS && repository && !repository.endsWith(".github.io")
    ? `/${repository}`
    : "";

  // Vinext now prerenders through the actual Worker build, which imports
  // cloudflare:workers and cannot run in Node's ESM loader. Check that real
  // server-rendered artifact without mocking the runtime or opening a port.
  return readFile(new URL(`../dist/client${basePath}/index.html`, import.meta.url), "utf8");
}

function normalizeSlug(value) {
  return String(value ?? "")
    .normalize("NFKC")
    .trim()
    .toLocaleLowerCase("en-US")
    .replace(/[\s_]+/g, "-")
    .replace(/[^\p{L}\p{N}-]+/gu, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-|-$/g, "");
}

async function createLocalApiFixture(testContext, options = {}) {
  const projectRoot = await mkdtemp(resolve(tmpdir(), "watice-local-content-"));
  testContext.after(() => rm(projectRoot, { recursive: true, force: true }));

  const postsDirectory = resolve(projectRoot, "content", "posts");
  const scriptsDirectory = resolve(projectRoot, "scripts");
  await mkdir(postsDirectory, { recursive: true });
  await mkdir(scriptsDirectory, { recursive: true });
  await writeFile(resolve(postsDirectory, "fixture.md"), `---
slug: "fixture"
date: "2026-08-06"
category: "评论"
aiParticipation: 1
excerpt: ""
---

# Fixture

Fixture body.
`, "utf8");
  await writeFile(resolve(scriptsDirectory, "generate-posts.mjs"), `import { readFile, writeFile } from "node:fs/promises";
const marker = new URL("../generated.marker", import.meta.url);
let count = 0;
try { count = Number(await readFile(marker, "utf8")); } catch {}
await writeFile(marker, String(count + 1), "utf8");
`, "utf8");

  let middleware;
  createLocalPostsPlugin(projectRoot, options).configureServer({
    middlewares: {
      use(handler) {
        middleware = handler;
      },
    },
  });
  assert.equal(typeof middleware, "function");
  return { middleware, projectRoot };
}

async function requestLocalGenerate(middleware, { host = "localhost:3000", method = "POST", origin = "http://localhost:3000" } = {}) {
  let body = "";
  const response = {
    statusCode: 200,
    setHeader() {},
    end(chunk = "") {
      body += chunk;
    },
  };
  await middleware({ headers: { host, origin }, method, url: "/api/local-content-generate" }, response, () => {});
  return { body: JSON.parse(body), status: response.statusCode };
}

async function requestLocalPosts(middleware, { host = "localhost:3000", origin = "http://localhost:3000" } = {}) {
  let body = "";
  const response = {
    statusCode: 200,
    setHeader() {},
    end(chunk = "") {
      body += chunk;
    },
  };
  await middleware({ headers: { host, origin }, method: "GET", url: "/api/local-post" }, response, () => {});
  return { body: JSON.parse(body), status: response.statusCode };
}

async function requestLocalJson(
  middleware,
  url,
  { method = "GET", input, host = "localhost:3000", origin = "http://localhost:3000", contentType = "application/json" } = {},
) {
  let body = "";
  const response = {
    statusCode: 200,
    setHeader() {},
    end(chunk = "") {
      body += chunk;
    },
  };
  const request = input === undefined
    ? Readable.from([])
    : Readable.from([Buffer.from(JSON.stringify(input))]);
  Object.assign(request, {
    headers: { host, origin, ...(input === undefined || contentType === null ? {} : { "content-type": contentType }) },
    method,
    url,
  });
  await middleware(request, response, () => {});
  return { body: JSON.parse(body), status: response.statusCode };
}

async function createLocalLlmFixture(testContext) {
  const projectRoot = await mkdtemp(resolve(tmpdir(), "watice-local-llm-"));
  testContext.after(() => rm(projectRoot, { recursive: true, force: true }));
  await mkdir(resolve(projectRoot, ".local"), { recursive: true });
  await writeFile(resolve(projectRoot, ".local", "llm-config.json"), JSON.stringify({
    provider: "local_test",
    providers: {
      local_test: {
        display_name: "本机测试模型",
        model: "test-model",
        base_url: "http://127.0.0.1:11434/v1",
        api_key_required: false,
      },
    },
    max_output_tokens: 180,
  }), "utf8");

  const upstreamRequests = [];
  const fetchImpl = async (_url, options) => {
    const payload = JSON.parse(options.body);
    upstreamRequests.push(payload);
    const content = payload.messages[0].content.includes("校对编辑")
      ? "- 原文“这个问题值得商确”：建议改为“这个问题值得商榷”；原因：错别字。"
      : "本文梳理本地写作工具如何帮助作者保持清晰表达，并讨论其适用边界。";
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }));
  };

  let middleware;
  createLocalLlmPlugin(projectRoot, { fetchImpl }).configureServer({
    middlewares: {
      use(handler) {
        middleware = handler;
      },
    },
  });
  assert.equal(typeof middleware, "function");
  return { middleware, upstreamRequests };
}

async function requestLocalAi(
  middleware,
  input,
  { host = "localhost:3000", origin = "http://localhost:3000", contentType = "application/json" } = {},
) {
  let body = "";
  const response = {
    statusCode: 200,
    setHeader() {},
    end(chunk = "") {
      body += chunk;
    },
  };
  const request = Readable.from([Buffer.from(JSON.stringify(input))]);
  Object.assign(request, {
    headers: { host, origin, ...(contentType === null ? {} : { "content-type": contentType }) },
    method: "POST",
    url: "/api/local-summary",
  });
  await middleware(request, response, () => {});
  return { body: JSON.parse(body), status: response.statusCode };
}

async function requestLocalImage(
  middleware,
  buffer,
  { host = "localhost:3000", origin = "http://localhost:3000", fileName = "photo.png", contentType = "image/png" } = {},
) {
  let body = "";
  const response = {
    statusCode: 200,
    setHeader() {},
    end(chunk = "") {
      body += chunk;
    },
  };
  const request = Readable.from([buffer]);
  Object.assign(request, {
    headers: {
      host,
      origin,
      "content-type": contentType,
      ...(fileName === null ? {} : { "x-file-name": fileName }),
    },
    method: "POST",
    url: "/api/local-image",
  });
  await middleware(request, response, () => {});
  return { body: JSON.parse(body), status: response.statusCode };
}

test("server-renders the finished blog", async () => {
  const html = await render();

  assert.match(html, /<title>凝泠｜watice’s blog<\/title>/);
  assert.match(html, /在噪声里/);
  assert.doesNotMatch(html, /观点可以鲜明/);
  assert.doesNotMatch(html, /凝泠札记 · 长期观察/);
  assert.match(html, /辨认真实/);
  assert.match(html, /COMMENTARY · FINANCE · TECHNOLOGY/);
  assert.match(html, /watice’s blog/);
  assert.doesNotMatch(html, /一隅|CORNER NOTES|PERSONAL WRITING/);
  assert.match(html, /最近文章/);
  assert.match(html.replaceAll("<!-- -->", ""), /\d[\d,]* 字 · \d+ 分钟/);
  assert.doesNotMatch(html, /RECENT COMMENTARY|ALL COMMENTARY|最近评论/);
  assert.match(html, /金融、科技/);
  assert.doesNotMatch(html, /写文章|编辑文章|同步文章|href="#editor"/);
  assert.doesNotMatch(html, /草稿箱|本地草稿/);
  assert.doesNotMatch(html, /AI 智能总结|api\/local-summary/);
  assert.doesNotMatch(html, /codex-preview|Your site is taking shape|react-loading-skeleton/);
});

test("hides daily reports and features the newest public article without repeating it in the recent list", async () => {
  const html = await render();
  const metadata = await readFile(new URL("../app/generated-posts.ts", import.meta.url), "utf8");
  const posts = JSON.parse(metadata.slice(metadata.indexOf("["), metadata.lastIndexOf("]") + 1));
  const dailyPosts = posts.filter((post) => post.category === "日报");
  const nonDaily = posts.filter((post) => post.category !== "日报");
  const featured = html.match(/<article class="featured-article"[\s\S]*?<\/article>/)?.[0];
  const recent = html.match(/<section class="home-recent"[\s\S]*?<\/section>/)?.[0];
  assert.ok(featured, "the latest public article is rendered in the introduction");
  assert.ok(recent, "the recent list is rendered below the introduction");
  assert.match(featured, /最新文章/);
  assert.doesNotMatch(html, /最新日报|LATEST DAILY|全部（不含日报）/);
  assert.ok(featured.includes(`href="article/${encodeURIComponent(nonDaily[0].id)}/"`));
  for (const daily of dailyPosts) {
    assert.ok(!html.includes(`href="article/${encodeURIComponent(daily.id)}/"`), `${daily.id}: daily link hidden from home`);
  }
  assert.match(html, /href="#recent"/);
  assert.match(recent, /id="recent"/);
  const href = featured.match(/href="([^"]+)"/)?.[1];
  assert.ok(href?.startsWith("article/"), "article links stay relative to the site path");
  assert.ok(!recent.includes(`href="${href}"`), "the featured article is not listed twice");
  const recentLinks = [...recent.matchAll(/<h3><a href="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(recentLinks, nonDaily.slice(1, 5).map((post) => `article/${encodeURIComponent(post.id)}/`));
  assert.ok(recent.replaceAll("<!-- -->", "").includes(`全部 ${nonDaily.length} 篇`));
  assert.doesNotMatch(html, /本地布局预览|首页布局对比|home-note/);
});

test("ships GitHub Pages and social metadata", async () => {
  const [layout, nextConfig, workflow, packageJson] = await Promise.all([
    readFile(new URL("../app/layout.tsx", import.meta.url), "utf8"),
    readFile(new URL("../next.config.ts", import.meta.url), "utf8"),
    readFile(new URL("../.github/workflows/deploy.yml", import.meta.url), "utf8"),
    readFile(new URL("../package.json", import.meta.url), "utf8"),
  ]);

  assert.match(layout, /og\.png/);
  assert.match(layout, /@fontsource-variable\/source-serif-4\/wght\.css/);
  assert.match(layout, /@fontsource-variable\/source-serif-4\/wght-italic\.css/);
  assert.match(nextConfig, /output:\s*"export"/);
  assert.match(workflow, /actions\/deploy-pages@v4/);
  assert.doesNotMatch(packageJson, /react-loading-skeleton/);
});

test("renders CJK punctuation inside emphasis next to unspaced text", () => {
  const source = [
    "前文。**恐怕还早。**于是，**「继续」**推进。",
    "下一步*可以吗？*可以。",
    "`**句号。**后面` 与 \\*\\*字面星号。\\*\\*仍保留。",
    "```md\n**句号。**后面\n```",
    "~~**可以吗？**可以~~",
    "**English.**word and **English.** Word",
  ].join("\n\n");
  const html = renderToStaticMarkup(createElement(ReactMarkdown, { remarkPlugins: remarkFormattingPlugins }, source));

  assert.match(html, /<p>前文。<strong>恐怕还早。<\/strong>于是，<strong>「继续」<\/strong>推进。<\/p>/);
  assert.match(html, /<p>下一步<em>可以吗？<\/em>可以。<\/p>/);
  assert.match(html, /<code>\*\*句号。\*\*后面<\/code> 与 \*\*字面星号。\*\*仍保留。/);
  assert.match(html, /<pre><code class="language-md">\*\*句号。\*\*后面\n<\/code><\/pre>/);
  assert.match(html, /<del><strong>可以吗？<\/strong>可以<\/del>/);
  assert.match(html, /<p>\*\*English\.\*\*word and <strong>English\.<\/strong> Word<\/p>/);
  assert.equal(parseMarkdownTitle("# **标题。**续篇\n\n正文").title, "标题。续篇");
});

test("renders GFM tables and mathematical formulas with responsive styles", async () => {
  const [page, layout, styles, packageJson] = await Promise.all([
    readUiSource(),
    readFile(new URL("../app/layout.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/globals.css", import.meta.url), "utf8"),
    readFile(new URL("../package.json", import.meta.url), "utf8"),
  ]);

  assert.match(page, /import ReactMarkdown.*from "react-markdown"/);
  assert.match(page, /import remarkMath from "remark-math"/);
  assert.match(page, /import rehypeKatex from "rehype-katex"/);
  assert.match(page, /const remarkPlugins = \[\.\.\.remarkFormattingPlugins, remarkMath\]/);
  assert.match(page, /trust: false/);
  assert.match(page, /normalizeMathDelimiters\(source\)/);
  assert.match(page, /\[A-Z\]\[A-Z0-9\]\{1,\}/);
  assert.match(page, /defaultUrlTransform\(url\)/);
  assert.doesNotMatch(page, /rehypeRaw|rehype-raw/);
  assert.match(page, /className="table-scroll"/);
  assert.match(page, /content:\s*""/);
  assert.match(page, /# 文章标题\\n\\n从这里开始写下今天的想法……/);
  assert.match(page, /placeholder="用一小段话介绍这篇文章（可选）"/);
  assert.match(page, /className="title-input"[\s\S]*?placeholder="给这篇文章一个名字"[\s\S]*?rows=\{2\}/);
  assert.match(page, /className="editor-meta-side"[\s\S]*?placeholder="评论"[\s\S]*?<AiParticipationSlider/);
  assert.match(page, /category:\s*"评论"/);
  assert.match(page, /placeholder="评论"/);
  assert.match(page, /rows=\{4\}/);
  assert.match(styles, /\.editor-meta textarea\s*\{/);
  assert.match(styles, /\.editor-meta label\s*\{[\s\S]*?min-width:\s*0/);
  assert.match(styles, /\.editor-meta \.title-input\s*\{[\s\S]*?overflow-wrap:\s*anywhere/);
  assert.match(styles, /grid-template-columns:\s*minmax\(0, 1fr\) minmax\(190px, 260px\) minmax\(200px, 260px\)/);
  assert.match(styles, /\.editor-meta-side\s*\{[\s\S]*?align-content:\s*start/);
  assert.match(styles, /resize:\s*vertical/);
  assert.match(styles, /\.prose strong\s*\{/);
  assert.match(styles, /\.prose em\s*\{/);
  assert.match(styles, /\.prose ul\s*\{[\s\S]*?list-style:\s*disc/);
  assert.match(styles, /\.prose ol\s*\{[\s\S]*?list-style:\s*decimal/);
  assert.match(styles, /\.prose li::marker\s*\{/);
  assert.match(styles, /\.prose \.table-scroll\s*\{/);
  assert.match(styles, /\.prose \.katex-display\s*\{/);
  assert.match(styles, /@media \(min-width:\s*901px\)\s*\{[\s\S]*?\.editor-workspace\s*\{[\s\S]*?height:\s*clamp\(680px, 78vh, 900px\)/);
  assert.match(styles, /\.writing-pane textarea\s*\{[\s\S]*?overflow-y:\s*auto;[\s\S]*?resize:\s*none/);
  assert.match(styles, /\.article-body > p\s*\{[\s\S]*?width:\s*100%/);
  assert.doesNotMatch(styles, /\.article-body > p\s*\{[\s\S]*?max-width:\s*700px/);
  assert.match(styles, /--serif:\s*"Source Serif 4 Variable", "Songti SC", "STSong"/);
  assert.doesNotMatch(styles, /Georgia/);
  assert.doesNotMatch(layout, /import "katex\/dist\/katex\.min\.css"/);
  assert.match(page, /import "katex\/dist\/katex\.min\.css"/);
  assert.match(packageJson, /"@fontsource-variable\/source-serif-4"/);
  assert.match(packageJson, /"react-markdown"/);
  assert.match(packageJson, /"remark-gfm"/);
  assert.match(packageJson, /"remark-math"/);
  assert.match(packageJson, /"rehype-katex"/);
});

test("supports editing and updating existing articles", async () => {
  const [page, styles] = await Promise.all([
    readUiSource(),
    readFile(new URL("../app/globals.css", import.meta.url), "utf8"),
  ]);

  assert.match(page, /articleId\?: string/);
  assert.match(page, /value\.startsWith\("editor\/"\)/);
  assert.match(page, /\{ name: "editor", id: value\.slice\(7\) \}/);
  assert.match(page, /href=\{`\.\.\/\.\.\/#editor\/\$\{encodeURIComponent\(id\)\}`\}/);
  assert.match(page, /const restoreEditorDraft = \(\) =>/);
  assert.match(page, /articles\.find\(\(candidate\) => candidate\.id === currentView\.id\)/);
  assert.match(page, /draftRef\.current\.articleId !== article\.id \|\| draftRef\.current\.draftId/);
  assert.doesNotMatch(page, /localArticles|corner-posts|corner-draft|localStorage/);
  assert.match(page, />编辑文章<\/a>/);
  assert.match(page, /className="reading-topbar"/);
  assert.equal(page.match(/<LocalArticleActions id=\{article.id\} \/>/g)?.length, 2);
  assert.doesNotMatch(page, /AI · \$\{label\}/);
  assert.match(page, /draft\.articleId \? "正式保存修改" : "正式保存并发布"/);
  assert.match(page, /onClick=\{saveMarkdownToProject\}/);
  assert.match(page, /normalizeSlug\(markdownTitle\) !== normalizeSlug\(draft\.slug\)/);
  assert.match(page, /Slug 与一级标题不同：文章列表将显示一级标题，链接将继续使用此 Slug。/);
  assert.match(page, /Markdown 缺少一级标题（# xxx）/);
  assert.match(styles, /\.editor-meta \.slug-hint,/);
});

test("keeps author controls local and hides them from public readers", async () => {
  const [page, startScript, readme] = await Promise.all([
    readUiSource(),
    readFile(new URL("../scripts/start-local-editor.command", import.meta.url), "utf8"),
    readFile(new URL("../README.md", import.meta.url), "utf8"),
  ]);

  assert.match(page, /function localEditorAvailable\(\)/);
  assert.match(page, /\["localhost", "127\.0\.0\.1", "::1", "\[::1\]"\]/);
  assert.match(page, /editorEnabled && \(/);
  assert.doesNotMatch(page, /className="sync-link"/);
  assert.match(page, /<a className="editor-link"/);
  assert.match(page, /view\.name === "editor" && editorEnabled/);
  assert.match(page, /return enabled \? <a href=/);
  assert.match(page, /lazy\(\(\) => import\("\.\/components\/local-workspace"\)\)/);
  assert.match(page, /if \(!localEditorAvailable\(\)\) \{/);
  assert.match(page, /window\.setInterval\(refreshWhenVisible, 2000\)/);
  assert.match(startScript, /PORT="\$\{PORT:-3000\}"/);
  assert.match(startScript, /BASE_URL="http:\/\/localhost:\$\{PORT\}"/);
  assert.match(startScript, /--host localhost --strictPort/);
  assert.match(readme, /npm run dev` 和 `npm run edit:local` 默认都使用 `http:\/\/localhost:3000`/);
});

test("offers public article search and category filtering", async () => {
  const [page, styles] = await Promise.all([
    readUiSource(),
    readFile(new URL("../app/globals.css", import.meta.url), "utf8"),
  ]);

  assert.match(page, /const \[searchQuery, setSearchQuery\] = useState\(""\)/);
  assert.match(page, /const \[selectedCategory, setSelectedCategory\] = useState\(""\)/);
  assert.match(page, /fetch\("\.\/search-index\.json"\)/);
  assert.match(page, /index\?\.get\(article\.id\)\?\.includes\(keyword\)/);
  assert.match(page, /aria-label="文章搜索与分类筛选"/);
  assert.match(page, /placeholder="搜索标题、摘要或正文"/);
  assert.match(page, /aria-pressed=\{selectedCategory === category\}/);
  assert.match(page, /filteredArticles\.map/);
  assert.match(page, /没有找到符合条件的文章/);
  assert.match(styles, /\.archive-tools\s*\{/);
  assert.match(styles, /\.category-options button\.active\s*\{/);
});

test("keeps recovery modal and unsaved navigation protection after view extraction", async () => {
  const [hook, dialog, home] = await Promise.all([
    readFile(new URL("../app/hooks/use-local-editor.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/components/recovery-dialog.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/page.tsx", import.meta.url), "utf8"),
  ]);
  assert.match(home, /editorEnabled && workspaceOpened/);
  assert.match(hook, /if \(!editorEnabled\) return;\s*const warnBeforeLeaving[\s\S]*?draftSignature\(draftRef.current\)[\s\S]*?"beforeunload"[\s\S]*?\}, \[editorEnabled\]\)/);
  assert.match(dialog, /dialog\?\.showModal\(\)/);
  assert.match(dialog, /previousFocus\?\.focus\(\)/);
  assert.match(dialog, /onCancel=\{\(event\) => event.preventDefault\(\)\}/);
});

test("stores numeric AI participation levels and maps them to public labels", async () => {
  const [page, styles, generator, localPostsPlugin] = await Promise.all([
    readUiSource(),
    readFile(new URL("../app/globals.css", import.meta.url), "utf8"),
    readFile(new URL("../scripts/generate-posts.mjs", import.meta.url), "utf8"),
    readFile(new URL("../build/local-posts-plugin.mjs", import.meta.url), "utf8"),
  ]);

  assert.match(page, /AI_PARTICIPATION_LABELS = \["纯人工", "AI辅助", "AI协作", "人类辅助", "纯AI"\] as const/);
  assert.match(page, /type AiParticipationLevel = 1 \| 2 \| 3 \| 4 \| 5/);
  assert.match(page, /AI_PARTICIPATION_LABELS\[value - 1\]/);
  assert.match(page, /type="range"/);
  assert.match(page, /aria-valuetext=\{label\}/);
  assert.match(page, /`aiParticipation: \$\{targetDraft\.aiParticipation\}`/);
  assert.match(page, /function AiParticipationIndicator\(\{ value, variant \}: \{ value: AiParticipationLevel; variant: "dots" \| "label" \}\)/);
  assert.match(page, /AI_PARTICIPATION_LABELS\.map\(\(dotLabel, index\) =>/);
  assert.match(page, /active && variant === "label"/);
  assert.match(page, /<AiParticipationIndicator value=\{article\.aiParticipation\} variant="dots" \/>/);
  assert.match(page, /<AiParticipationIndicator value=\{article\.aiParticipation\} variant="label" \/>/);
  assert.doesNotMatch(page, /AI ·/);
  assert.match(styles, /\.ai-slider-control input\s*\{/);
  assert.match(styles, /\.ai-slider-ticks\s*\{/);
  assert.match(styles, /\.ai-participation-indicator\s*\{/);
  assert.match(styles, /\.ai-participation-dot\.active\s*\{[\s\S]*?background: var\(--coral\)/);
  assert.match(styles, /\.ai-participation-label,[\s\S]*?color: var\(--coral-text\)/);
  assert.doesNotMatch(styles, /\.ai-slider-labels\s*\{/);
  assert.match(generator, /normalizeAiParticipation\(data\.aiParticipation, filename\)/);
  const contentUtils = await readFile(new URL("../lib/content-utils.mjs", import.meta.url), "utf8");
  assert.match(contentUtils, /Number\.isInteger\(value\)/);
  assert.match(localPostsPlugin, /normalizeAiParticipation\(data\.aiParticipation, filename\)/);
});

test("shows the project index beside the about introduction", async () => {
  const [page, styles] = await Promise.all([
    readUiSource(),
    readFile(new URL("../app/globals.css", import.meta.url), "utf8"),
  ]);

  assert.match(page, /title="关于凝泠"/);
  assert.match(page, /<p className="about-credo"><em>对信息保持敏感，对叙事保持距离，对判断保持诚实。<\/em><\/p>/);
  assert.doesNotMatch(page, /<blockquote>对信息保持敏感/);
  assert.match(page, /<p className="section-kicker">MY PROJECTS<\/p>/);
  assert.match(page, /<h2 id="project-index-title">我的项目<\/h2>/);

  const projectNames = ["循环提醒", "城市传染病指数", "LOF iNAV", "Gacha Links", "异环手账"];
  const projectUrls = [
    "https://watice555.github.io/reminder/",
    "https://watice555.github.io/meituan-infection-index/",
    "https://github.com/watice555/lof-inav",
    "https://watice555.github.io/gachalinks/",
    "https://watice555.github.io/nte-notes/",
  ];

  let previousProjectIndex = -1;
  for (const projectName of projectNames) {
    const projectIndex = page.indexOf(`name: "${projectName}"`);
    assert.ok(projectIndex > previousProjectIndex, `${projectName} 应按计划排序`);
    previousProjectIndex = projectIndex;
  }
  for (const projectUrl of projectUrls) assert.ok(page.includes(`href: "${projectUrl}"`));

  assert.match(page, /href="https:\/\/github\.com\/watice555"/);
  assert.match(page, /target="_blank"/);
  assert.match(page, /rel="noopener noreferrer"/);
  assert.match(page, /在新标签页打开/);
  assert.match(styles, /\.about-grid\s*\{[\s\S]*?grid-template-columns:\s*minmax\(0, 1\.18fr\) minmax\(370px, 0\.82fr\)/);
  assert.match(styles, /\.about-copy,[\s\S]*?\.project-index\s*\{[\s\S]*?border-top:\s*1px solid var\(--ink\)/);
  assert.match(styles, /\.project-list > a\s*\{[\s\S]*?padding:\s*15px 0/);
  assert.match(styles, /@media \(max-width:\s*680px\)\s*\{[\s\S]*?\.about-grid\s*\{[\s\S]*?grid-template-columns:\s*1fr/);
});

test("generates article titles from Markdown H1 and other metadata from Front Matter", async () => {
  const [page, packageJson, generator, generated, localPostsPlugin, filenames] = await Promise.all([
    readUiSource(),
    readFile(new URL("../package.json", import.meta.url), "utf8"),
    readFile(new URL("../scripts/generate-posts.mjs", import.meta.url), "utf8"),
    readFile(new URL("../app/generated-posts.ts", import.meta.url), "utf8"),
    readFile(new URL("../build/local-posts-plugin.mjs", import.meta.url), "utf8"),
    readdir(new URL("../content/posts/", import.meta.url)),
  ]);

  const markdownFiles = filenames.filter((filename) => filename.endsWith(".md"));
  assert.ok(markdownFiles.length >= 3);
  for (const filename of markdownFiles) {
    const source = await readFile(new URL(`../content/posts/${filename}`, import.meta.url), "utf8");
    const { data, content } = parseFrontMatter(source, filename);
    assert.ok(data.slug);
    assert.equal(data.title, undefined);
    assert.ok(parseMarkdownTitle(content).title);
    assert.match(String(data.date instanceof Date ? data.date.toISOString().slice(0, 10) : data.date), /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(Number.isInteger(data.aiParticipation));
    assert.ok(data.aiParticipation >= 1 && data.aiParticipation <= 5);
    assert.ok(content.trim());
    assert.match(generated, new RegExp(`"id": "${normalizeSlug(data.slug)}"`));
  }

  assert.match(page, /import \{ generatedPosts \} from "\.\/generated-posts"/);
  assert.doesNotMatch(page, /const starterArticles/);
  assert.match(generator, /slug .* 重复/);
  assert.match(generator, /const excerpt = String\(data\.excerpt \?\? ""\)\.trim\(\)/);
  assert.match(generator, /data\.category \?\? "评论"/);
  assert.doesNotMatch(generator, /createExcerpt|自动提取/);
  assert.match(packageJson, /"content:generate": "node scripts\/generate-posts\.mjs"/);
  assert.match(packageJson, /"prebuild:github": "npm run content:generate"/);
  assert.match(page, /`slug: \$\{JSON\.stringify\(slug\)\}`/);
  assert.match(page, /fetch\("\/api\/local-post"/);
  assert.match(page, /cache: "no-store"/);
  assert.match(page, /setProjectArticles/);
  assert.match(page, /const refreshProjectArticles = useCallback/);
  assert.match(page, /Promise\.all\(\[refreshProjectArticles\(\), refreshDraftArticles\(\)\]\)/);
  assert.match(page, /正式保存会写入 content\/posts/);
  assert.doesNotMatch(page, /localStorage|发布到本机|保存到文章目录/);
  assert.match(localPostsPlugin, /const postRoute = "\/api\/local-post"/);
  assert.match(localPostsPlugin, /const generateRoute = "\/api\/local-content-generate"/);
  assert.match(localPostsPlugin, /isAllowedHost\(request\.headers\.host\)/);
  assert.match(localPostsPlugin, /pathname === generateRoute/);
  assert.match(localPostsPlugin, /articles, count: articles\.length/);
  assert.match(localPostsPlugin, /request\.method === "GET"/);
  assert.match(localPostsPlugin, /loadPostsFromFiles\(\)/);
  assert.match(localPostsPlugin, /sourceHash !== generatedSourceHash/);
  assert.match(localPostsPlugin, /article: existingPost\.article/);
  assert.match(localPostsPlugin, /resolve\(projectRoot, "content", "posts"\)/);
  assert.match(localPostsPlugin, /await rename\(temporary, resolve\(directory, filename\)\)/);
  assert.match(localPostsPlugin, /await unlink\(destination\)/);
  assert.match(localPostsPlugin, /existingPost\.markdown/);
  assert.match(localPostsPlugin, /data\.category \?\? "评论"/);
  assert.match(localPostsPlugin, /execFileAsync\(process\.execPath/);
  assert.doesNotMatch(page, /excerpt:\s*draft\.excerpt\.trim\(\) \|\| draft\.content/);
  assert.match(page, /article\.excerpt && <p>\{article\.excerpt\}<\/p>/);
  assert.match(page, /article\.excerpt && <p className="reading-deck">/);
  assert.doesNotMatch(page, /removeLegacyAutoExcerpt|corner-excerpt-policy|local-badge/);
});

test("regenerates content only through the loopback editor API", async (testContext) => {
  const { middleware, projectRoot } = await createLocalApiFixture(testContext);
  const marker = resolve(projectRoot, "generated.marker");

  const remoteHost = await requestLocalGenerate(middleware, { host: "blog.example.com" });
  assert.equal(remoteHost.status, 403);
  await assert.rejects(access(marker));

  const remoteOrigin = await requestLocalGenerate(middleware, { origin: "https://example.com" });
  assert.equal(remoteOrigin.status, 403);
  await assert.rejects(access(marker));

  const wrongMethod = await requestLocalGenerate(middleware, { method: "GET" });
  assert.equal(wrongMethod.status, 405);
  await assert.rejects(access(marker));

  const success = await requestLocalGenerate(middleware);
  assert.equal(success.status, 200);
  assert.equal(success.body.count, 1);
  assert.equal(success.body.articles[0].id, "fixture");
  assert.equal(await readFile(marker, "utf8"), "1");
});

test("rejects dangerous front matter, cross-port origins, and non-JSON writes on local APIs", async (testContext) => {
  let publishCalls = 0;
  const { middleware, projectRoot } = await createLocalApiFixture(testContext, {
    publishPost: async () => {
      publishCalls += 1;
      return { commit: "unused", pushed: true };
    },
  });
  const safeMarkdown = `---
slug: "safe-note"
date: "2026-08-12"
category: "评论"
aiParticipation: 1
excerpt: ""
---

# 正常草稿

正常正文。
`;
  // If gray-matter ever evaluates this block, the canary file appears.
  const canaryPath = resolve(projectRoot, "pwned.txt");
  const jsMarkdown = `---js\n({ title: require("fs").writeFileSync(${JSON.stringify(canaryPath)}, "1") })\n---\n\n危险正文。\n`;

  const jsDraft = await requestLocalJson(middleware, "/api/local-draft", {
    method: "POST",
    input: { slug: "evil-note", markdown: jsMarkdown, overwrite: false },
  });
  assert.equal(jsDraft.status, 400);
  assert.match(jsDraft.body.error, /Front Matter/);
  await assert.rejects(access(resolve(projectRoot, "content", "drafts", "evil-note.md")));

  const jsPost = await requestLocalJson(middleware, "/api/local-post", {
    method: "POST",
    input: { slug: "evil-note", markdown: jsMarkdown, overwrite: false },
  });
  assert.equal(jsPost.status, 400);
  assert.equal(publishCalls, 0);
  await assert.rejects(access(resolve(projectRoot, "content", "posts", "evil-note.md")));
  await assert.rejects(access(canaryPath));

  const crossPort = await requestLocalJson(middleware, "/api/local-draft", {
    method: "POST",
    input: { slug: "safe-note", markdown: safeMarkdown, overwrite: false },
    origin: "http://localhost:9999",
  });
  assert.equal(crossPort.status, 403);

  const plainTextDraft = await requestLocalJson(middleware, "/api/local-draft", {
    method: "POST",
    input: { slug: "safe-note", markdown: safeMarkdown, overwrite: false },
    contentType: "text/plain",
  });
  assert.equal(plainTextDraft.status, 400);
  assert.match(plainTextDraft.body.error, /application\/json/);
  await assert.rejects(access(resolve(projectRoot, "content", "drafts", "safe-note.md")));

  const savedDraft = await requestLocalJson(middleware, "/api/local-draft", {
    method: "POST",
    input: { slug: "safe-note", markdown: safeMarkdown, overwrite: false },
  });
  assert.equal(savedDraft.status, 200);
  assert.equal(savedDraft.body.draft.title, "正常草稿");
});

test("fails content generation when a post uses a non-YAML front matter delimiter", async (testContext) => {
  const projectRoot = await mkdtemp(resolve(tmpdir(), "watice-generator-"));
  testContext.after(() => rm(projectRoot, { recursive: true, force: true }));
  const postsDirectory = resolve(projectRoot, "content", "posts");
  await mkdir(postsDirectory, { recursive: true });
  // If gray-matter ever evaluates this block, the canary file appears.
  const canaryPath = resolve(projectRoot, "pwned.txt");
  await writeFile(
    resolve(postsDirectory, "evil.md"),
    `---js\n({ title: require("fs").writeFileSync(${JSON.stringify(canaryPath)}, "1") })\n---\n\n正文。\n`,
    "utf8",
  );
  await assert.rejects(
    generatePosts(projectRoot),
    (error) => {
      assert.match(error.message, /evil\.md/);
      assert.match(error.message, /Front Matter/);
      return true;
    },
  );
  await assert.rejects(access(canaryPath));
  await assert.rejects(access(resolve(projectRoot, "app", "generated-posts.ts")));
});

test("keeps local article reads and generated content synchronized with Markdown files", async (testContext) => {
  const { middleware, projectRoot } = await createLocalApiFixture(testContext);
  const postPath = resolve(projectRoot, "content", "posts", "fixture.md");
  const marker = resolve(projectRoot, "generated.marker");

  const first = await requestLocalPosts(middleware);
  assert.equal(first.status, 200);
  assert.equal(first.body.articles[0].title, "Fixture");
  assert.equal(await readFile(marker, "utf8"), "1");

  await writeFile(postPath, `---
slug: "fixture"
date: "2026-08-06"
category: "评论"
aiParticipation: 3
excerpt: ""
---

# Updated on disk

Updated body.
`, "utf8");

  const second = await requestLocalPosts(middleware);
  assert.equal(second.status, 200);
  assert.equal(second.body.articles[0].title, "Updated on disk");
  assert.equal(second.body.articles[0].aiParticipation, 3);
  assert.equal(second.body.articles[0].content, "# Updated on disk\n\nUpdated body.");
  assert.equal(await readFile(marker, "utf8"), "2");

  await requestLocalPosts(middleware);
  assert.equal(await readFile(marker, "utf8"), "2");
});

test("stores ignored Markdown drafts without publishing them", async (testContext) => {
  let publishCalls = 0;
  const { middleware, projectRoot } = await createLocalApiFixture(testContext, {
    publishPost: async () => {
      publishCalls += 1;
      return { commit: "unused", pushed: true };
    },
  });
  const markdown = `---
slug: "unfinished-note"
date: "2026-08-12"
category: "评论"
aiParticipation: 2
excerpt: ""
---

# 还没写完

草稿正文。
`;

  const saved = await requestLocalJson(middleware, "/api/local-draft", {
    method: "POST",
    input: { slug: "unfinished-note", markdown, overwrite: false },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.filename, "unfinished-note.md");
  assert.equal(saved.body.draft.title, "还没写完");
  assert.equal(publishCalls, 0);
  assert.match(await readFile(resolve(projectRoot, "content", "drafts", "unfinished-note.md"), "utf8"), /草稿正文/);

  const listed = await requestLocalJson(middleware, "/api/local-draft");
  assert.equal(listed.status, 200);
  assert.equal(listed.body.count, 1);
  assert.equal(listed.body.drafts[0].id, "unfinished-note");
  assert.equal((await requestLocalPosts(middleware)).body.articles.length, 1);
});

test("allows incomplete drafts but rejects publishing without a real H1", async (testContext) => {
  let publishCalls = 0;
  const { middleware } = await createLocalApiFixture(testContext, {
    publishPost: async () => { publishCalls++; return { commit: "fixture", pushed: true }; },
  });
  const markdown = '---\nslug: "missing-heading"\ndate: "2026-10-14"\naiParticipation: 1\n---\n\n```md\n# 示例标题\n```\n\n正文。\n';
  const draft = await requestLocalJson(middleware, "/api/local-draft", {
    method: "POST", input: { slug: "missing-heading", markdown },
  });
  assert.equal(draft.status, 200);
  assert.equal(draft.body.draft.title, "");
  const post = await requestLocalJson(middleware, "/api/local-post", {
    method: "POST", input: { slug: "missing-heading", markdown },
  });
  assert.equal(post.status, 400);
  assert.match(post.body.error, /一级标题/);
  assert.equal(publishCalls, 0);
  const legacy = await requestLocalJson(middleware, "/api/local-draft", {
    method: "POST", input: { slug: "missing-heading", overwrite: true, markdown: markdown.replace('date:', 'title: "旧草稿标题"\ndate:') },
  });
  assert.equal(legacy.body.draft.title, "旧草稿标题");
  assert.match(legacy.body.draft.content, /^# 旧草稿标题/);
});

test("imports plain Markdown drafts read-only and saves metadata back to the original filename", async (testContext) => {
  const { middleware, projectRoot } = await createLocalApiFixture(testContext);
  const directory = resolve(projectRoot, "content", "drafts");
  await mkdir(directory, { recursive: true });
  const filename = "外部 笔记（初稿）.MD";
  const source = "\uFEFF# 外部笔记\r\n\r\n原始正文，保留标点。\r\n";
  await writeFile(resolve(directory, filename), source);
  await writeFile(resolve(directory, "invalid.md"), "---\ndate: [broken\n---\n\n# 损坏头部\n");
  const listed = await requestLocalJson(middleware, "/api/local-draft");
  assert.equal(listed.status, 200);
  assert.equal(listed.body.count, 1);
  const [draft] = listed.body.drafts;
  assert.equal(draft.id, "外部-笔记-初稿");
  assert.equal(draft.filename, filename);
  assert.equal(draft.title, "外部笔记");
  assert.equal(draft.content, source.replace(/^\uFEFF/, "").trim());
  assert.match(draft.importNotice, /未检测到 YAML 文件头/);
  assert.equal(listed.body.errors[0].filename, "invalid.md");
  assert.equal(await readFile(resolve(directory, filename), "utf8"), source);
  assert.equal((await requestLocalPosts(middleware)).body.articles.length, 1);

  const markdown = `---\nslug: ${draft.id}\ndate: "2026-10-13"\ncategory: 读书\naiParticipation: 2\nexcerpt: 导入后补充\n---\n\n${draft.content}\n`;
  const saved = await requestLocalJson(middleware, "/api/local-draft", {
    method: "POST", input: { slug: draft.id, markdown, overwrite: true },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.filename, filename);
  assert.equal(saved.body.draft.dateISO, "2026-10-13");
  assert.equal(saved.body.draft.category, "读书");
  assert.equal(saved.body.draft.aiParticipation, 2);
  assert.equal(saved.body.draft.excerpt, "导入后补充");
  assert.equal(saved.body.draft.content, draft.content);
  assert.equal(await readFile(resolve(directory, filename), "utf8"), markdown);
  await assert.rejects(access(resolve(directory, `${draft.id}.md`)));
  const reloaded = await requestLocalJson(middleware, "/api/local-draft");
  assert.equal(reloaded.body.count, 1);
  assert.equal(reloaded.body.drafts[0].importNotice, undefined);
});

test("reports invalid draft files individually and keeps imports separate from strict write validation", async (testContext) => {
  const { middleware, projectRoot } = await createLocalApiFixture(testContext);
  const directory = resolve(projectRoot, "content", "drafts");
  await mkdir(directory, { recursive: true });
  const canary = resolve(projectRoot, "executed.txt");
  const dangerous = `---js\n({ title: require("fs").writeFileSync(${JSON.stringify(canary)}, "1") })\n---\n\n# 不执行\n`;
  const sources = {
    "partial.md": "\uFEFF---\ncategory: 摘录\n---\n\n# 字段不全\n\n保留正文。",
    "untitled.md": "没有标题的未完成正文。",
    "bad-date.md": "---\ndate: 2026-02-31\naiParticipation: 99\n---\n\n# 日期错误\n\n正文。",
    "dangerous.md": dangerous,
  };
  for (const [filename, source] of Object.entries(sources)) await writeFile(resolve(directory, filename), source);
  const listed = await requestLocalJson(middleware, "/api/local-draft");
  assert.equal(listed.status, 200);
  assert.equal(listed.body.count, 3);
  const partial = listed.body.drafts.find((draft) => draft.id === "partial");
  assert.equal(partial.category, "摘录");
  assert.match(partial.importNotice, /文件头尚未补全/);
  assert.equal(listed.body.drafts.find((draft) => draft.id === "untitled").title, "");
  const invalidMetadata = listed.body.drafts.find((draft) => draft.id === "bad-date");
  assert.match(invalidMetadata.importNotice, /2026-02-31.*无效/);
  assert.match(invalidMetadata.importNotice, /AI 参与度无效/);
  assert.equal(invalidMetadata.aiParticipation, 1);
  assert.deepEqual(listed.body.errors.map((entry) => entry.filename), ["dangerous.md"]);
  await assert.rejects(access(canary));
  for (const [filename, source] of Object.entries(sources)) assert.equal(await readFile(resolve(directory, filename), "utf8"), source);
  assert.equal((await requestLocalJson(middleware, "/api/local-draft", { origin: "http://localhost:9999" })).status, 403);
  for (const route of ["/api/local-draft", "/api/local-post"]) {
    const rejected = await requestLocalJson(middleware, route, {
      method: "POST", input: { slug: "unvalidated", markdown: "# 没有文件头\n\n正文。" },
    });
    assert.equal(rejected.status, 400);
    assert.match(rejected.body.error, /Front Matter/);
    const invalidDate = await requestLocalJson(middleware, route, {
      method: "POST", input: { slug: "unvalidated", markdown: sources["bad-date.md"] },
    });
    assert.equal(invalidDate.status, 400);
    assert.match(invalidDate.body.error, /date 不是有效日期/);
  }
});

test("publishes imported drafts with safe cleanup and retains their content when a push fails", async (testContext) => {
  for (const pushed of [true, false]) {
    const { middleware, projectRoot } = await createLocalApiFixture(testContext, {
      publishPost: async () => ({ commit: "imported-commit", pushed, ...(pushed ? {} : { error: "推送失败" }) }),
    });
    const directory = resolve(projectRoot, "content", "drafts");
    await mkdir(directory, { recursive: true });
    const original = "# 外部文章\n\n导入的原始正文。\n";
    const file = resolve(directory, "Imported Note.md");
    await writeFile(file, original);
    const result = await requestLocalJson(middleware, "/api/local-post", {
      method: "POST",
      input: {
        slug: "imported-note", sourceDraftSlug: "imported-note",
        markdown: `---\nslug: imported-note\ndate: 2026-10-13\naiParticipation: 1\n---\n\n${original}`,
      },
    });
    assert.equal(result.status, pushed ? 200 : 502);
    if (pushed) {
      await assert.rejects(access(file));
    } else {
      const saved = parseFrontMatter(await readFile(file, "utf8"), "Imported Note.md");
      assert.equal(saved.data.sourceArticle, "imported-note");
      assert.equal(saved.content, original);
      const reloaded = await requestLocalJson(middleware, "/api/local-draft");
      assert.equal(reloaded.body.drafts[0].sourceArticleId, "imported-note");
    }
  }
});

test("atomically stores one editor recovery file until the user resolves it", async (testContext) => {
  const { middleware, projectRoot } = await createLocalApiFixture(testContext);
  const recoveryPath = resolve(
    projectRoot,
    "content",
    "drafts",
    ".recovery",
    "editor-autosave.json",
  );
  const recoveryDraft = {
    slug: "",
    title: "还没来得及保存",
    excerpt: "",
    category: "评论",
    aiParticipation: 2,
    content: "# 还没来得及保存\n\n这段正文必须能够恢复。",
  };

  const empty = await requestLocalJson(middleware, "/api/local-recovery");
  assert.equal(empty.status, 200);
  assert.equal(empty.body.recovery, null);

  const saved = await requestLocalJson(middleware, "/api/local-recovery", {
    method: "PUT",
    input: { draft: recoveryDraft },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.recovery.draft.title, recoveryDraft.title);
  assert.ok(Date.parse(saved.body.recovery.savedAt));
  assert.deepEqual(JSON.parse(await readFile(recoveryPath, "utf8")), saved.body.recovery);

  const listedDrafts = await requestLocalJson(middleware, "/api/local-draft");
  assert.equal(listedDrafts.body.count, 0);

  const remoteWrite = await requestLocalJson(middleware, "/api/local-recovery", {
    method: "PUT",
    input: { draft: { ...recoveryDraft, content: "不应写入" } },
    host: "blog.example.com",
  });
  assert.equal(remoteWrite.status, 403);
  assert.equal(JSON.parse(await readFile(recoveryPath, "utf8")).draft.content, recoveryDraft.content);

  const replaced = await requestLocalJson(middleware, "/api/local-recovery", {
    method: "PUT",
    input: { draft: { ...recoveryDraft, title: "", content: "十秒后的新内容。" } },
  });
  assert.equal(replaced.status, 200);
  assert.equal((await requestLocalJson(middleware, "/api/local-recovery")).body.recovery.draft.content, "十秒后的新内容。");

  const invalid = await requestLocalJson(middleware, "/api/local-recovery", {
    method: "PUT",
    input: { draft: { ...recoveryDraft, articleId: "Unsafe Slug" } },
  });
  assert.equal(invalid.status, 400);
  assert.match(invalid.body.error, /articleId 无效/);
  assert.equal(JSON.parse(await readFile(recoveryPath, "utf8")).draft.content, "十秒后的新内容。");

  const wrongMethod = await requestLocalJson(middleware, "/api/local-recovery", {
    method: "POST",
    input: { draft: recoveryDraft },
  });
  assert.equal(wrongMethod.status, 405);

  const deleted = await requestLocalJson(middleware, "/api/local-recovery", { method: "DELETE" });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.body.deleted, true);
  await assert.rejects(access(recoveryPath));
  assert.equal((await requestLocalJson(middleware, "/api/local-recovery")).body.recovery, null);
});

test("publishes a draft and only removes it after a successful push", async (testContext) => {
  const publishCalls = [];
  const { middleware, projectRoot } = await createLocalApiFixture(testContext, {
    publishPost: async (input) => {
      publishCalls.push(input);
      return { commit: "abc1234", pushed: true };
    },
  });
  const markdown = `---
slug: "ready-note"
date: "2026-08-12"
category: "科技"
aiParticipation: 3
excerpt: "摘要"
---

# 准备发布

正式正文。
`;

  await requestLocalJson(middleware, "/api/local-draft", {
    method: "POST",
    input: { slug: "ready-note", markdown, overwrite: false },
  });
  const published = await requestLocalJson(middleware, "/api/local-post", {
    method: "POST",
    input: { slug: "ready-note", markdown, overwrite: false, sourceDraftSlug: "ready-note" },
  });

  assert.equal(published.status, 200);
  assert.equal(published.body.pushed, true);
  assert.equal(published.body.commit, "abc1234");
  assert.equal(publishCalls.length, 1);
  assert.equal(publishCalls[0].filename, "ready-note.md");
  await assert.rejects(access(resolve(projectRoot, "content", "drafts", "ready-note.md")));
  assert.match(await readFile(resolve(projectRoot, "content", "posts", "ready-note.md"), "utf8"), /正式正文/);
});

test("keeps a source draft when publishing fails and rolls back pre-commit failures", async (testContext) => {
  const pushFailure = await createLocalApiFixture(testContext, {
    publishPost: async () => ({ commit: "deadbee", pushed: false, error: "网络不可用" }),
  });
  const markdown = `---
slug: "retry-note"
date: "2026-08-12"
category: "评论"
aiParticipation: 1
excerpt: ""
---

# 稍后重试

需要保留的正文。
`;
  await requestLocalJson(pushFailure.middleware, "/api/local-draft", {
    method: "POST",
    input: { slug: "retry-note", markdown, overwrite: false },
  });
  const notPushed = await requestLocalJson(pushFailure.middleware, "/api/local-post", {
    method: "POST",
    input: { slug: "retry-note", markdown, sourceDraftSlug: "retry-note" },
  });
  assert.equal(notPushed.status, 502);
  assert.equal(notPushed.body.pushed, false);
  const retryDraft = await readFile(resolve(pushFailure.projectRoot, "content", "drafts", "retry-note.md"), "utf8");
  assert.match(retryDraft, /sourceArticle: retry-note/);
  await access(resolve(pushFailure.projectRoot, "content", "posts", "retry-note.md"));

  const draftsAfterReload = await requestLocalJson(pushFailure.middleware, "/api/local-draft");
  assert.equal(draftsAfterReload.body.drafts[0].sourceArticleId, "retry-note");

  const preCommitFailure = await createLocalApiFixture(testContext, {
    publishPost: async () => {
      throw new Error("静态构建失败");
    },
  });
  const rolledBack = await requestLocalJson(preCommitFailure.middleware, "/api/local-post", {
    method: "POST",
    input: { slug: "retry-note", markdown },
  });
  assert.equal(rolledBack.status, 500);
  assert.match(rolledBack.body.error, /静态构建失败/);
  await assert.rejects(access(resolve(preCommitFailure.projectRoot, "content", "posts", "retry-note.md")));
});

test("exposes the local draft box and one-click publish workflow only in the editor", async () => {
  const [page, styles, localPostsPlugin, gitignore] = await Promise.all([
    readUiSource(),
    readFile(new URL("../app/globals.css", import.meta.url), "utf8"),
    readFile(new URL("../build/local-posts-plugin.mjs", import.meta.url), "utf8"),
    readFile(new URL("../.gitignore", import.meta.url), "utf8"),
  ]);

  assert.match(page, /fetch\("\/api\/local-draft"/);
  assert.match(page, /content\/drafts 中的本地 Markdown/);
  assert.match(page, />草稿箱<\/a>/);
  assert.match(page, /正式保存并发布/);
  assert.match(page, /sourceDraftSlug: targetDraft\.draftId/);
  assert.match(page, /fetch\("\/api\/local-recovery"/);
  assert.match(page, /window\.setInterval\(\(\) => writeRecoveryFile\(draftRef\.current\), 10_000\)/);
  assert.match(page, /存入草稿箱/);
  assert.match(page, /保存为正文/);
  assert.match(page, /丢弃临时文件/);
  assert.match(page, /确认把这份临时文件保存到草稿箱/);
  assert.match(page, /确认把这份临时文件保存为正文/);
  assert.match(page, /确认永久丢弃这份临时文件/);
  assert.match(page, /recoveryGateStatus === "ready"/);
  assert.match(styles, /\.draft-card\s*\{/);
  assert.match(styles, /\.recovery-gate\s*\{/);
  assert.match(localPostsPlugin, /const draftRoute = "\/api\/local-draft"/);
  assert.match(localPostsPlugin, /const recoveryRoute = "\/api\/local-recovery"/);
  assert.match(localPostsPlugin, /resolve\(draftsDirectory, "\.recovery"\)/);
  assert.match(localPostsPlugin, /await atomicWrite\(recoveryDirectory, recoveryFilename/);
  assert.match(localPostsPlugin, /execFileAsync\("npm", \["run", "build:github"\]/);
  assert.match(localPostsPlugin, /env: \{ \.\.\.process\.env, NODE_ENV: "production" \}/);
  assert.match(localPostsPlugin, /execFileAsync\("git", \["push", "origin", "main"\]/);
  assert.match(localPostsPlugin, /assertNoOtherPostChanges/);
  assert.match(localPostsPlugin, /core\.quotePath=false/);
  assert.match(gitignore, /^\/content\/drafts\/$/m);
});

test("keeps local AI writing tools author-oriented and suggestion-only", async (testContext) => {
  const [page, viteConfig, localLlmPlugin, gitignore] = await Promise.all([
    readUiSource(),
    readFile(new URL("../vite.config.ts", import.meta.url), "utf8"),
    readFile(new URL("../build/local-llm-plugin.mjs", import.meta.url), "utf8"),
    readFile(new URL("../.gitignore", import.meta.url), "utf8"),
  ]);

  assert.match(page, /process\.env\.NODE_ENV === "development"/);
  assert.match(page, /fetch\("\/api\/local-summary"/);
  assert.match(page, /requestLocalAi\("summary"\)/);
  assert.match(page, /requestLocalAi\("proofread"\)/);
  assert.match(page, /localAiEnabled && \(/);
  assert.match(page, /AI 检查语病与错别字/);
  assert.match(page, /setProofreadingSuggestions\(result\.suggestions\)/);
  assert.match(page, /ref=\{markdownTextareaRef\}\s*value=\{draft\.content\}\s*onChange=\{\(event\) => setDraft\(\{ \.\.\.draft, content: event\.target\.value \}\)\}/);
  assert.match(page, /检查结果仅供参考，不会自动改动正文/);
  assert.match(page, /本机文字助手服务未启动，请重启 npm run dev/);
  assert.match(viteConfig, /createLocalLlmPlugin from "\.\/build\/local-llm-plugin\.mjs"/);
  assert.match(viteConfig, /createLocalLlmPlugin\(\)/);
  assert.match(localLlmPlugin, /站在作者本人的立场/);
  assert.match(localLlmPlugin, /简介必须以“本文”开头/);
  assert.match(localLlmPlugin, /不要使用“我”“我们”“笔者”/);
  assert.match(localLlmPlugin, /不要使用“作者认为”“作者讨论”等旁观者口吻/);
  assert.match(localLlmPlugin, /绝对不要重写或修改原文/);
  assert.match(localLlmPlugin, /只给逐条建议/);
  assert.match(localLlmPlugin, /isAllowedHost\(request\.headers\.host\)/);
  assert.match(localLlmPlugin, /resolve\(projectRoot, "\.local", "llm-config\.json"\)/);
  assert.match(gitignore, /^\/\.local\/$/m);

  const { middleware, upstreamRequests } = await createLocalLlmFixture(testContext);
  const summary = await requestLocalAi(middleware, {
    task: "summary",
    title: "写作工具",
    content: "正文内容。",
  });
  assert.equal(summary.status, 200);
  assert.match(summary.body.summary, /^本文/);
  assert.equal(summary.body.provider, "本机测试模型");
  assert.equal(upstreamRequests[0].max_tokens, 180);
  assert.match(upstreamRequests[0].messages[0].content, /站在作者本人的立场/);
  assert.match(upstreamRequests[0].messages[0].content, /简介必须以“本文”开头/);

  const proofreading = await requestLocalAi(middleware, {
    task: "proofread",
    title: "写作工具",
    content: "这个问题值得商确。",
  });
  assert.equal(proofreading.status, 200);
  assert.match(proofreading.body.suggestions, /建议改为“这个问题值得商榷”/);
  assert.equal(upstreamRequests[1].max_tokens, 1200);
  assert.match(upstreamRequests[1].messages[0].content, /不要输出修改后的全文/);

  const invalidTask = await requestLocalAi(middleware, {
    task: "rewrite",
    content: "不要改写我。",
  });
  assert.equal(invalidTask.status, 400);
  assert.equal(upstreamRequests.length, 2);

  const plainText = await requestLocalAi(middleware, {
    task: "summary",
    title: "写作工具",
    content: "正文内容。",
  }, { contentType: "text/plain" });
  assert.equal(plainText.status, 400);
  assert.match(plainText.body.error, /application\/json/);
  assert.equal(upstreamRequests.length, 2);

  const crossPort = await requestLocalAi(middleware, {
    task: "summary",
    title: "写作工具",
    content: "正文内容。",
  }, { origin: "http://localhost:9999" });
  assert.equal(crossPort.status, 403);
  assert.equal(upstreamRequests.length, 2);

  const remoteHost = await requestLocalAi(middleware, {
    task: "proofread",
    content: "正文内容。",
  }, { host: "blog.example.com" });
  assert.equal(remoteHost.status, 403);
  assert.equal(upstreamRequests.length, 2);
});

test("inserts portable image URLs into the local editor", async () => {
  const [page, styles, localPostsPlugin, readme] = await Promise.all([
    readUiSource(),
    readFile(new URL("../app/globals.css", import.meta.url), "utf8"),
    readFile(new URL("../build/local-posts-plugin.mjs", import.meta.url), "utf8"),
    readFile(new URL("../README.md", import.meta.url), "utf8"),
  ]);

  assert.match(page, /fetch\("\/api\/local-image"/);
  assert.match(page, /uploadingImage \? "正在保存图片…" : "＋ 插入图片"/);
  assert.match(page, /accept="image\/png,image\/jpeg,image\/gif,image\/webp,image\/avif"/);
  assert.match(page, /insertMarkdownImage\(result\.path, alt\)/);
  assert.match(page, /markdownTextareaRef\.current\?\.setSelectionRange/);
  assert.match(styles, /\.prose img\s*\{/);
  assert.match(styles, /\.writing-toolbar\s*\{/);
  assert.match(localPostsPlugin, /const imageRoute = "\/api\/local-image"/);
  assert.match(readme, /public\/images\/posts\/年\/月\//);
});

test("saves local article images only with an explicit filename header and valid magic bytes", async (testContext) => {
  const { middleware, projectRoot } = await createLocalApiFixture(testContext);
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  const publicImagesDirectory = resolve(projectRoot, "public", "images", "posts");

  const missingHeader = await requestLocalImage(middleware, pngBytes, { fileName: null });
  assert.equal(missingHeader.status, 400);
  assert.match(missingHeader.body.error, /文件名/);
  const existingEntries = await readdir(publicImagesDirectory, { recursive: true }).catch(() => []);
  assert.equal(existingEntries.length, 0);

  const crossPort = await requestLocalImage(middleware, pngBytes, { origin: "http://localhost:9999" });
  assert.equal(crossPort.status, 403);

  const saved = await requestLocalImage(middleware, pngBytes, { fileName: encodeURIComponent("插图.png") });
  assert.equal(saved.status, 200);
  assert.match(saved.body.path, /^images\/posts\/\d{4}\/\d{2}\/[^/]+\.png$/);
  await assert.rejects(access(resolve(projectRoot, "public", saved.body.path)), { code: "ENOENT" });
  assert.deepEqual(await readFile(resolve(projectRoot, "content/drafts", saved.body.path)), pngBytes);
  const preview = { headers: {}, setHeader(key, value) { this.headers[key] = value; }, end(bytes) { this.bytes = bytes; } };
  await middleware({ headers: { host: "localhost:3000" }, method: "GET", url: encodeURI(`/${saved.body.path}`) }, preview, assert.fail);
  assert.deepEqual(preview.bytes, pngBytes);
  assert.equal(preview.headers["Content-Type"], "image/png");
  let fellThrough = false;
  await middleware({ headers: { host: "localhost:3000", origin: "http://localhost:9999" }, method: "GET", url: encodeURI(`/${saved.body.path}`) },
    { end: assert.fail }, () => { fellThrough = true; });
  assert.equal(fellThrough, true);

  const rejectedBytes = await requestLocalImage(middleware, Buffer.from("not an image", "utf8"), {
    fileName: "fake.png",
  });
  assert.equal(rejectedBytes.status, 400);
  assert.match(rejectedBytes.body.error, /只支持/);
});

test("publishes only referenced draft images with the article in one Git commit and retries a failed push", async (t) => {
  const { projectRoot, middleware } = await createLocalApiFixture(t);
  const remote = await mkdtemp(resolve(tmpdir(), "blog-origin-"));
  t.after(() => rm(remote, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: projectRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q", "-b", "main");
  git("init", "-q", "--bare", "-b", "main", remote);
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "commit.gpgsign", "false");
  await mkdir(resolve(projectRoot, "app"));
  await mkdir(resolve(projectRoot, "public"));
  await writeFile(resolve(projectRoot, ".gitignore"), "/content/drafts/\n/generated.marker\n");
  await writeFile(resolve(projectRoot, "package.json"), JSON.stringify({ scripts: { "build:github": "node --version" } }));
  for (const file of ["generated-posts.ts", "generated-post-content.ts"]) await writeFile(resolve(projectRoot, "app", file), "");
  git("add", ".");
  git("commit", "-qm", "fixture");

  const png = Buffer.from("89504e470d0a1a0a", "hex");
  const addImage = async (name) => (await requestLocalImage(middleware, png, { fileName: encodeURIComponent(name) })).body.path;
  const selected = await addImage("插图.png");
  const other = await addImage("草稿二.png");
  assert.equal(git("status", "--porcelain"), "");
  const markdown = `---\nslug: image-note\ndate: "2026-12-01"\naiParticipation: 1\n---\n# 图文\n\n![图][asset]\n\n[asset]: ${encodeURI(selected)}\n\n举例：\n\n\`\`\`md\n![](${other})\n\`\`\`\n\n![外站](https://example.invalid/${other})\n`;
  const input = { slug: "image-note", markdown, sourceDraftSlug: "image-note" };
  await requestLocalJson(middleware, "/api/local-draft", { method: "POST", input });
  const first = await requestLocalJson(middleware, "/api/local-post", { method: "POST", input });
  assert.equal(first.status, 502, JSON.stringify(first.body));
  assert.deepEqual(execFileSync("git", ["show", `HEAD:public/${selected}`], { cwd: projectRoot }), png);
  assert.equal(git("show", "HEAD:content/posts/image-note.md"), markdown);
  assert.deepEqual(git("-c", "core.quotePath=false", "diff", "--name-only", "HEAD^", "HEAD").trim().split("\n").sort(),
    ["content/posts/image-note.md", `public/${selected}`].sort());
  assert.deepEqual(await readFile(resolve(projectRoot, "content/drafts", selected)), png);
  const commit = git("rev-parse", "HEAD");

  git("remote", "add", "origin", remote);
  const retry = await requestLocalJson(middleware, "/api/local-post", { method: "POST", input: { ...input, overwrite: true } });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(git("--git-dir", remote, "rev-parse", "main"), commit);
  assert.equal(git("rev-parse", "HEAD"), commit);
  await assert.rejects(access(resolve(projectRoot, "content/drafts", selected)), { code: "ENOENT" });
  await assert.rejects(access(resolve(projectRoot, "public", other)), { code: "ENOENT" });
  assert.deepEqual(await readFile(resolve(projectRoot, "content/drafts", other)), png);
  assert.equal(git("status", "--porcelain"), "");
});

test("failed publication restores newly copied images and preserves pre-existing public files", async (t) => {
  const { projectRoot, middleware } = await createLocalApiFixture(t, {
    publishPost: async () => { throw new Error("构建失败"); },
  });
  const png = Buffer.from("89504e470d0a1a0a", "hex");
  const upload = async (name) => (await requestLocalImage(middleware, png, { fileName: name })).body.path;
  const first = await upload("one.png");
  const second = await upload("two.png");
  const existing = resolve(projectRoot, "public", second);
  await mkdir(resolve(existing, ".."), { recursive: true });
  const publish = (refs) => requestLocalJson(middleware, "/api/local-post", {
    method: "POST", input: { slug: "note", markdown: `---\ndate: "2026-12-01"\naiParticipation: 1\n---\n# Note\n\n${refs.map((ref) => `![](${ref})`).join("\n")}` },
  });
  await writeFile(existing, png);
  assert.equal((await publish([first, second])).status, 500);
  await assert.rejects(access(resolve(projectRoot, "public", first)), { code: "ENOENT" });
  assert.deepEqual(await readFile(existing), png);
  await writeFile(existing, "existing contents");
  assert.match((await publish([first, second])).body.error, /同名/);
  assert.equal(await readFile(existing, "utf8"), "existing contents");
  await assert.rejects(access(resolve(projectRoot, "public", first)), { code: "ENOENT" });
  assert.match((await publish([first, "images/posts/missing.png"])).body.error, /找不到/);
  for (const path of [first, second]) assert.deepEqual(await readFile(resolve(projectRoot, "content/drafts", path)), png);
});

test("keeps a shared local image until the last draft using it is published", async (t) => {
  const { projectRoot, middleware } = await createLocalApiFixture(t, {
    publishPost: async () => ({ commit: "fixture", pushed: true }),
  });
  const png = Buffer.from("89504e470d0a1a0a", "hex");
  const image = (await requestLocalImage(middleware, png)).body.path;
  const articles = ["one", "two"].map((slug) => ({
    slug, sourceDraftSlug: slug,
    markdown: `---\ndate: "2026-12-01"\naiParticipation: 1\n---\n# ${slug}\n\n![图](${image})`,
  }));
  for (const input of articles) {
    assert.equal((await requestLocalJson(middleware, "/api/local-draft", { method: "POST", input })).status, 200);
  }
  for (const [i, input] of articles.entries()) {
    assert.equal((await requestLocalJson(middleware, "/api/local-post", { method: "POST", input })).status, 200);
    const draftCopy = resolve(projectRoot, "content/drafts", image);
    if (i === 0) assert.deepEqual(await readFile(draftCopy), png);
    else await assert.rejects(access(draftCopy), { code: "ENOENT" });
    assert.deepEqual(await readFile(resolve(projectRoot, "public", image)), png);
  }
});
