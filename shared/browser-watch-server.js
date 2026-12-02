import { createHash, createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { basename, dirname, extname, isAbsolute, posix as posixPath, relative, resolve, win32 as win32Path } from "node:path";
import { fileURLToPath } from "node:url";
import { sendBrowserFile } from "./browser-file-response.js";
import { buildHtmlPagePreview, createHtmlPageServer, isHtmlPagePath } from "./html-page-preview.js";
import { readLinkedDocument } from "./read-linked-document.js";
import { buildImagePagePreview, IMAGE_CONTENT_TYPES as RESOURCE_CONTENT_TYPES } from "./image-page-preview.js";
import { addBrowserWatchLocalPathControls } from "./local-path-controls.js";
import { buildLocalPathPage } from "./local-path-page.js";
import { performNativePathAction } from "./native-path-action.js";
import { buildTurnDetailsPage, buildLivePage, buildReplSessionPage, buildReplSessionsPage, liveCardVersion, liveStatusHtml, renderLiveCard, replEntryCards, replSessionStatusHtml, replWindowNoticesHtml } from "./turn-details-page.js";
import { isReplResultLabel, replSendCalls } from "./repl-calls.js";
import { createReplHighlighter } from "./repl-highlight.js";
import { replFileContentType, replFileVersion, resolveReplFiles } from "./repl-files.js";
import { buildWatchRecoveryPage } from "./watch-recovery-page.js";
import { previewAppearanceStyle, applyPreviewAppearance } from "./agent-page-style.js";

// Keep SSE for pages served by older versions; new pages use finite polls.
const EVENTS_PATH = "/__pi_markdown_preview_events__";
const STATE_PATH = "/__pi_markdown_preview_state__";
const POLL_INTERVAL_MS = 200;
const VIEWER_TTL_MS = 5_000;
const SHARE_PATH = "/__pi_markdown_preview_share__";
const RESOURCE_PREFIX = "/__pi_markdown_preview_resource__/";
const ABSOLUTE_IMAGE_PREFIX = "/__pi_markdown_preview_absolute_image__/";
const DOCUMENT_PREFIX = "/__pi_markdown_preview_document__/";
const NATIVE_ACTION_PREFIX = "/__pi_markdown_preview_native_action__/";
const TURN_PREFIX = "/__pi_markdown_preview_turn__/";
const LIVE_PREFIX = "/__pi_markdown_preview_live__/";
const REPL_PREFIX = "/__pi_markdown_preview_repl__/";
const PDF_PREFIX = "/__pi_markdown_preview_pdf__/";
const BASE_TAG_PATTERN = /<base\s+href=(?:"[^"]*"|'[^']*')\s*\/?>/i;
const READING_POSITION_SOURCE = readFileSync(new URL("../client/watch-reading-position.js", import.meta.url), "utf8").replace(/<\/script/gi, "<\\/script");
const WORKING_STATE_SOURCE = readFileSync(new URL("../client/working-view-state.js", import.meta.url), "utf8").replace(/<\/script/gi, "<\\/script");
const WORKING_IMAGES_SOURCE = readFileSync(new URL("../client/working-images.js", import.meta.url), "utf8").replace(/<\/script/gi, "<\\/script");
const LIVE_VIEW_SOURCE = readFileSync(new URL("../client/live-view.js", import.meta.url), "utf8").replace(/<\/script/gi, "<\\/script");
const REPL_VIEW_SOURCE = readFileSync(new URL("../client/repl-view.js", import.meta.url), "utf8").replace(/<\/script/gi, "<\\/script");
const FOLLOW_ACTIVITY_SOURCE = readFileSync(new URL("../client/follow-activity.js", import.meta.url), "utf8").replace(/<\/script/gi, "<\\/script");
const PREVIEW_EXPORT_SOURCE = readFileSync(new URL("../client/preview-export.js", import.meta.url), "utf8").replace(/<\/script/gi, "<\\/script");
const PAGE_WIDTH_SOURCE = readFileSync(new URL("../client/page-width.js", import.meta.url), "utf8").replace(/<\/script/gi, "<\\/script");
const WATCH_CONTROLS_STYLE = readFileSync(new URL("../client/watch-controls.css", import.meta.url), "utf8");
const DEFAULT_HISTORY_LIMIT = 20;
const DEFAULT_HISTORY_BYTE_LIMIT = 32 * 1024 * 1024;

function escapeBrowserWatchHtmlText(value) {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");
}

function escapeBrowserWatchHtmlAttribute(value) {
	return escapeBrowserWatchHtmlText(value)
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

// Generic key names, as "Alt + ← / →". The page redraws them on a Mac as
// one key cap per shortcut ("⌥← / ⌥→"), the way macOS menus show them.
const SHORTCUT_KEY_NAMES = { Control: "Ctrl", ArrowLeft: "←", ArrowRight: "→", Escape: "Esc" };
const shortcutKeys = (modifiers, keys) => {
	const kbd = key => `<kbd>${escapeBrowserWatchHtmlText(SHORTCUT_KEY_NAMES[key] ?? key)}</kbd>`;
	return `<span class="pi-preview-keys" data-modifiers="${modifiers.join(" ")}" data-keys="${escapeBrowserWatchHtmlAttribute(keys.join(" "))}">${[...modifiers.map(kbd), keys.map(kbd).join(" / ")].join(" + ")}</span>`;
};
/** The list behind "?": modifiers, the keys that share them, and what they do. */
function shortcutsList({ viewSwitch, followActivity, repl = false, replLink = false }) {
	const rows = [
		...(repl ? [[["Alt"], ["ArrowLeft"], "Up: REPL sessions, then Preview"]] : [
			[["Alt"], ["ArrowLeft", "ArrowRight"], "Previous / next"],
			[["Alt", "Shift"], ["ArrowLeft", "ArrowRight"], "Oldest / latest in this view"],
		]),
		[["Control", "Alt"], ["L"], "Latest in Preview, from any view"],
		...(viewSwitch ? [[["Control", "Alt"], replLink ? ["P", "W", "R"] : ["P", "W"], replLink ? "Preview / Working / REPL" : "Preview / Working"]] : []),
		...(followActivity ? [[["Control", "Alt"], ["A"], "Follow activity on / off"]] : []),
		[[], ["Escape"], "Close a panel"],
		[[], ["?"], "Show / hide this list"],
	];
	return `<dl>${rows.map(([modifiers, keys, action]) => `<dt>${shortcutKeys(modifiers, keys)}</dt><dd>${escapeBrowserWatchHtmlText(action)}</dd>`).join("")}</dl>`;
}

function decodeHtmlImageSource(source) {
	return source.replace(/&(amp|quot|apos|#39|#x27);/gi, (entity, name) => {
		switch (String(name).toLowerCase()) {
			case "amp": return "&";
			case "quot": return '"';
			case "apos":
			case "#39":
			case "#x27": return "'";
			default: return entity;
		}
	});
}

/**
 * Resolve an image src attribute to a local absolute path without touching the
 * filesystem. Network, data, relative, and UNC URLs are deliberately ignored.
 *
 * @param {string} source
 * @param {NodeJS.Platform} [platform]
 */
export function getBrowserWatchAbsoluteImagePath(source, platform = process.platform) {
	const decodedSource = decodeHtmlImageSource(source.trim());
	if (!decodedSource || decodedSource.includes("\0")) return undefined;

	if (/^file:/i.test(decodedSource)) {
		try {
			const fileUrl = new URL(decodedSource);
			if (fileUrl.protocol !== "file:" || (fileUrl.hostname && fileUrl.hostname !== "localhost")) return undefined;
			fileUrl.search = "";
			fileUrl.hash = "";
			if (platform !== "win32") {
				const filePath = fileURLToPath(fileUrl);
				return filePath.includes("\0") ? undefined : filePath;
			}
			let windowsPath = decodeURIComponent(fileUrl.pathname).replace(/^\/([a-zA-Z]:[\\/])/, "$1").replace(/\//g, "\\");
			if (windowsPath.includes("\0") || windowsPath.startsWith("\\\\") || !/^[a-zA-Z]:[\\/]/.test(windowsPath)) return undefined;
			return win32Path.normalize(windowsPath);
		} catch {
			return undefined;
		}
	}

	if (decodedSource.startsWith("//") || decodedSource.startsWith("\\\\")) return undefined;
	const windowsDrivePath = /^[a-zA-Z]:[\\/]/.test(decodedSource);
	if (!windowsDrivePath && /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(decodedSource)) return undefined;

	let pathSource = decodedSource.split(/[?#]/, 1)[0];
	try {
		pathSource = decodeURIComponent(pathSource);
	} catch {
		return undefined;
	}
	if (pathSource.includes("\0")) return undefined;
	if (platform === "win32") {
		pathSource = pathSource.replace(/^\/([a-zA-Z]:[\\/])/, "$1").replace(/\//g, "\\");
		if (pathSource.startsWith("\\\\") || !/^[a-zA-Z]:[\\/]/.test(pathSource)) return undefined;
		return win32Path.normalize(pathSource);
	}
	return posixPath.isAbsolute(pathSource) ? posixPath.normalize(pathSource) : undefined;
}

/**
 * Rewrite only explicitly referenced absolute local images to authenticated
 * server routes. Other sources are left byte-for-byte unchanged.
 *
 * @param {string} html
 * @param {(absolutePath: string, contentType: string) => string} routeForImage
 * @param {NodeJS.Platform} [platform]
 */
export function rewriteBrowserWatchAbsoluteImageSources(html, routeForImage, platform = process.platform) {
	return html.replace(/(<img\b[^>]*?\s+src\s*=\s*)(["'])([^"']*)\2/gi, (match, prefix, quote, source) => {
		const absolutePath = getBrowserWatchAbsoluteImagePath(source, platform);
		if (!absolutePath) return match;
		const contentType = RESOURCE_CONTENT_TYPES.get(extname(absolutePath).toLowerCase());
		if (!contentType) return match;
		return `${prefix}${quote}${routeForImage(absolutePath, contentType)}${quote}`;
	});
}

/**
 * Resolve an explicitly referenced local media source against the preview's
 * resource directory. Unlike the general resource route, this may resolve a
 * parent-relative path because only its opaque HMAC route is exposed.
 *
 * @param {string} source
 * @param {string} resourceRoot
 * @param {NodeJS.Platform} [platform]
 */
export function getBrowserWatchLocalMediaPath(source, resourceRoot, platform = process.platform) {
	const absolutePath = getBrowserWatchAbsoluteImagePath(source, platform);
	if (absolutePath) return absolutePath;

	const decodedSource = decodeHtmlImageSource(source.trim());
	if (!decodedSource || decodedSource.includes("\0") || decodedSource.startsWith("//") || decodedSource.startsWith("\\\\")) return undefined;
	if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(decodedSource)) return undefined;

	let pathSource = decodedSource.split(/[?#]/, 1)[0];
	try {
		pathSource = decodeURIComponent(pathSource);
	} catch {
		return undefined;
	}
	if (!pathSource || pathSource.includes("\0") || pathSource.startsWith("//") || pathSource.startsWith("\\\\")) return undefined;
	if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(pathSource) && !/^[a-zA-Z]:[\\/]/.test(pathSource)) return undefined;

	const pathApi = platform === "win32" ? win32Path : posixPath;
	if (!pathApi.isAbsolute(resourceRoot)) return undefined;
	if (platform === "win32") {
		pathSource = pathSource.replace(/\//g, "\\");
		if (pathSource.startsWith("\\\\")) return undefined;
	}
	return pathApi.normalize(pathApi.resolve(resourceRoot, pathSource));
}

/**
 * Rewrite exact local image and Pandoc PDF-embed references to opaque,
 * authenticated routes. Network/data sources and unsupported media types are
 * left unchanged.
 *
 * @param {string} html
 * @param {string} resourceRoot
 * @param {(absolutePath: string, contentType: string) => string} routeForMedia
 * @param {NodeJS.Platform} [platform]
 */
export function rewriteBrowserWatchLocalMediaSources(html, resourceRoot, routeForMedia, platform = process.platform) {
	return html.replace(/(<(img|embed)\b[^>]*?\s+src\s*=\s*)(["'])([^"']*)\3/gi, (match, prefix, tagName, quote, source) => {
		const absolutePath = getBrowserWatchLocalMediaPath(source, resourceRoot, platform);
		if (!absolutePath) return match;
		const extension = extname(absolutePath).toLowerCase();
		const contentType = String(tagName).toLowerCase() === "embed"
			? (extension === ".pdf" ? "application/pdf" : undefined)
			: RESOURCE_CONTENT_TYPES.get(extension);
		if (!contentType) return match;
		const decodedSource = decodeHtmlImageSource(String(source));
		const suffixIndex = decodedSource.search(/[?#]/);
		const suffix = suffixIndex < 0 ? "" : escapeBrowserWatchHtmlAttribute(decodedSource.slice(suffixIndex));
		return `${prefix}${quote}${routeForMedia(absolutePath, contentType)}${suffix}${quote}`;
	});
}

// Text formats accepted by the host renderer; HTML uses the isolated page shell.
const DOCUMENT_EXTENSIONS = new Set(("md markdown mdx rmd qmd tex latex txt text log csv tsv json jsonc jsonl yaml yml toml ini xml "
	+ "ts tsx mts cts js jsx mjs cjs py r jl rb rs go java kt swift c h cpp cxx cc hpp cs sh bash zsh fish ps1 sql html htm css scss sass less lua pl hs clj ex exs erl lean diff patch").split(" "));
const DOCUMENT_BASENAMES = new Set(["readme", "license", "licence", "makefile", "dockerfile"]);

/** @param {string} path */
export function isBrowserWatchDocumentPath(path) {
	return DOCUMENT_EXTENSIONS.has(extname(path).slice(1).toLowerCase()) || DOCUMENT_BASENAMES.has(basename(path).toLowerCase());
}

/**
 * Rewrite authored local path links, including unsupported files and folders.
 * Pure anchors, network URLs and internal routes stay unchanged. No filesystem
 * access occurs until a click; unsupported paths get a path page, not file bytes.
 *
 * @param {string} html
 * @param {string} resourceRoot
 * @param {(absolutePath: string) => string} routeForDocument
 * @param {NodeJS.Platform} [platform]
 */
export function rewriteBrowserWatchLocalDocumentLinks(html, resourceRoot, routeForDocument, platform = process.platform) {
	// Skip raw text/comments and consume every tag's quoted attributes as whole
	// values: title="see <a href='private.md'>" is text, not an authored link.
	const tags = /<(script|style|textarea|title)\b[^>]*>[\s\S]*?<\/\1\s*>|<!--[\s\S]*?-->|<[a-z][\w:-]*(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
	const attributes = /\s+([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
	return html.replace(tags, tag => {
		if (!/^<a\b/i.test(tag)) return tag;
		const href = [...tag.matchAll(attributes)].find(match => match[1].toLowerCase() === "href");
		if (!href) return tag;
		const source = href[2] ?? href[3] ?? href[4] ?? "";
		const decoded = decodeHtmlImageSource(source.trim());
		if (!decoded || decoded.startsWith("#") || decoded.startsWith("?") || decoded.startsWith("/__pi_markdown_preview_")) return tag;
		const path = getBrowserWatchLocalMediaPath(source, resourceRoot, platform);
		if (!path) return tag;
		const fragment = decoded.includes("#") ? decoded.slice(decoded.indexOf("#")) : "";
		const target = escapeBrowserWatchHtmlAttribute(routeForDocument(path) + fragment);
		let replacedHref = false;
		return tag.replace(attributes, (attribute, name) => {
			name = name.toLowerCase();
			if (name === "href") {
				if (replacedHref) return "";
				replacedHref = true;
				return ` href="${target}"`;
			}
			return ["target", "rel", "download"].includes(name) ? "" : attribute;
		}).replace(/>$/, ' rel="noopener noreferrer">');
	});
}

const COMMON_SECURITY_HEADERS = {
	"Cache-Control": "no-store",
	"Cross-Origin-Opener-Policy": "same-origin",
	"Cross-Origin-Resource-Policy": "same-origin",
	"Referrer-Policy": "no-referrer",
	"X-Content-Type-Options": "nosniff",
};

const NON_HTML_SECURITY_HEADERS = {
	...COMMON_SECURITY_HEADERS,
	"Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
};

// REPL pages also load same-origin images: the files an entry names, through their retained routes.
const turnSecurityHeaders = (nonce, images = "data:") => ({
	...COMMON_SECURITY_HEADERS,
	"Content-Type": "text/html; charset=utf-8",
	"Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; img-src ${images}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
});
const REPL_IMAGES = "'self' data:";

/** @param {string} scriptNonce */
function getHtmlSecurityHeaders(scriptNonce, frameOrigin) {
	return {
		...COMMON_SECURITY_HEADERS,
		"Content-Security-Policy": [
			"default-src 'none'",
			"base-uri 'self'",
			"connect-src 'self' https://cdn.jsdelivr.net https://unpkg.com",
			"font-src 'self' data: https://cdn.jsdelivr.net",
			"frame-ancestors 'none'",
			`frame-src 'self'${frameOrigin ? ` ${frameOrigin}` : ""}`,
			"img-src 'self' data: http: https:",
			"object-src 'self'",
			`script-src 'nonce-${scriptNonce}' 'strict-dynamic' 'wasm-unsafe-eval' https://cdn.jsdelivr.net`,
			"style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net",
			"worker-src 'self' blob: https://cdn.jsdelivr.net",
		].join("; "),
	};
}

/**
 * Add bounded-response navigation and completion notifications to a canonical
 * preview document.
 *
 * @param {string} html
 * @param {{ revision: number, revisions: number[], isWaiting?: boolean, sourceLabel?: string, titleSuffix?: string, wrapScope?: string, preserveReadingPosition?: boolean, identity?: string, instance?: string, reconnectAfterStop?: boolean, turnDetailsUrl?: string, view?: "preview" | "working", exportable?: boolean, pdfUrl?: string, exportName?: string }} navigation
 * @param {string} [scriptNonce]
 */
export function prepareBrowserWatchHtml(html, navigation, scriptNonce) {
	let watchedHtml = BASE_TAG_PATTERN.test(html) ? html.replace(BASE_TAG_PATTERN, "") : html;
	if (!/<link\s+[^>]*rel=(?:"icon"|'icon')[^>]*>/i.test(watchedHtml)) {
		watchedHtml = watchedHtml.replace(/<\/head>/i, '<link rel="icon" href="data:," />\n</head>');
	}

	if (navigation.wrapScope) {
		const wrapScopeMeta = `<meta name="pi-markdown-preview-wrap-scope" content="${escapeBrowserWatchHtmlAttribute(navigation.wrapScope)}" />`;
		watchedHtml = /<\/head>/i.test(watchedHtml)
			? watchedHtml.replace(/<\/head>/i, `${wrapScopeMeta}\n</head>`)
			: `${wrapScopeMeta}\n${watchedHtml}`;
	}

	const live = navigation.view === "live";
	const repl = navigation.view === "repl";
	// Live and the REPL page share Working's scripts and history links, but keep their own URLs.
	const working = navigation.view === "working" || live || repl;
	const preserveReadingPosition = !working && navigation.preserveReadingPosition === true && Boolean(navigation.wrapScope);
	const positionBase = working ? `${navigation.wrapScope}:working:${navigation.instance}` : navigation.wrapScope;
	const positionScope = preserveReadingPosition ? positionBase : `${positionBase}:revision:${navigation.revision}`;
	const counterpartScope = working ? `${navigation.wrapScope}:revision:${navigation.revision}` : `${navigation.wrapScope}:working:${navigation.instance}:revision:${navigation.revision}`;
	const revision = String(navigation.revision);
	const revisions = navigation.revisions.map(String);
	const isWaiting = navigation.isWaiting === true;
	const sourceLabel = navigation.sourceLabel?.trim();
	if (sourceLabel) {
		const escapedTitle = escapeBrowserWatchHtmlText(`${sourceLabel} — ${repl ? "REPL" : live ? "Working · live" : working ? "Working" : navigation.titleSuffix || "Markdown Preview"}`);
		watchedHtml = /<title\b[^>]*>[\s\S]*?<\/title>/i.test(watchedHtml)
			? watchedHtml.replace(/<title\b[^>]*>[\s\S]*?<\/title>/i, () => `<title>${escapedTitle}</title>`)
			: watchedHtml.replace(/<\/head>/i, () => `<title>${escapedTitle}</title>\n</head>`);
	}
	const currentIndex = Math.max(0, revisions.indexOf(revision));
	const previousRevision = revisions[currentIndex - 1];
	const nextRevision = revisions[currentIndex + 1];
	const latestRevision = revisions[revisions.length - 1] ?? revision;
	const revisionPath = target => working
		? `${TURN_PREFIX}${encodeURIComponent(target)}?identity=${encodeURIComponent(navigation.identity || "")}&instance=${encodeURIComponent(navigation.instance || "")}`
		: `/?revision=${encodeURIComponent(target)}`;
	const linkAttributes = (targetRevision) => targetRevision === undefined || repl
		? 'aria-disabled="true" tabindex="-1"'
		: `href="${escapeBrowserWatchHtmlAttribute(revisionPath(targetRevision))}" aria-disabled="false" tabindex="0"`;

	const watchStyle = `<style id="pi-markdown-preview-watch-style">${WATCH_CONTROLS_STYLE}</style>`;
	watchedHtml = /<\/head>/i.test(watchedHtml)
		? watchedHtml.replace(/<\/head>/i, `${watchStyle}\n</head>`)
		: `${watchStyle}\n${watchedHtml}`;
	// The remembered width applies before the page is laid out, so it never draws narrow first.
	if (working) watchedHtml = watchedHtml.replace(/<body\b[^>]*>/i, body => `${body}<script>${PAGE_WIDTH_SOURCE}</script>`);

	// A rendered preview can be saved as shown, as a standalone HTML file. An HTML file's
	// page is the file itself, shown isolated, so there is nothing to export. Where the
	// host can typeset the revision's source, it can also be saved as a PDF.
	const exportable = !working && !isWaiting && navigation.exportable !== false;
	const pdfUrl = exportable ? navigation.pdfUrl : undefined;
	// Downloads are named after this, else the source label.
	const exportName = navigation.exportName || sourceLabel || "";
	const sourceControl = sourceLabel
		? `<span id="pi-markdown-preview-watch-source" data-watch-control="source" title="${escapeBrowserWatchHtmlAttribute(sourceLabel)}">${escapeBrowserWatchHtmlText(sourceLabel)}</span>`
		: "";
	const watchNavigation = `<nav id="pi-markdown-preview-watch-nav" aria-label="Preview controls">
  <span id="pi-markdown-preview-watch-status" data-watch-control="status" role="status" hidden></span>
  ${navigation.turnDetailsUrl || navigation.liveUrl || navigation.replUrl ? `<span class="pi-preview-view-switch" role="group" aria-label="Response view"><a data-watch-control="preview" href="${repl ? `/?identity=${escapeBrowserWatchHtmlAttribute(navigation.identity || "")}` : `/?revision=${revision}&amp;identity=${escapeBrowserWatchHtmlAttribute(navigation.identity || "")}&amp;instance=${escapeBrowserWatchHtmlAttribute(navigation.instance || "")}`}"${!working ? ' aria-current="page"' : ''} title="Preview (Ctrl+Alt+P; the latest: Ctrl+Alt+L)" aria-keyshortcuts="Control+Alt+P">Preview</a><a data-watch-control="turn-details" ${navigation.turnDetailsUrl ? `href="${escapeBrowserWatchHtmlAttribute(navigation.turnDetailsUrl)}"` : 'aria-disabled="true" tabindex="-1"'}${working && !repl ? ' aria-current="page"' : ''} title="Working (Ctrl+Alt+W)${navigation.liveUrl && !repl ? ". With Follow activity on, Working shows the current turn live" : ""}" aria-keyshortcuts="Control+Alt+W">Working</a>${navigation.replUrl ? `<a data-watch-control="repl" href="${escapeBrowserWatchHtmlAttribute(navigation.replUrl)}"${repl ? ' aria-current="page"' : ''} title="REPL: recent recorded submissions to the shared REPL sessions (Ctrl+Alt+R)" aria-keyshortcuts="Control+Alt+R">REPL</a>` : ""}</span>` : ""}
  ${navigation.liveUrl && !repl ? `<button data-watch-control="follow-activity" type="button" aria-pressed="false" hidden data-live-state="${escapeBrowserWatchHtmlAttribute(`${navigation.liveUrl}&format=json`)}" data-view="${live ? "live" : working ? "working" : "preview"}" data-latest="${isWaiting || revision === latestRevision ? "true" : "false"}"${navigation.liveAnchor ? ` data-anchor="${escapeBrowserWatchHtmlAttribute(navigation.liveAnchor)}"` : ""} title="Follow activity: switch to Live when a turn starts and back to its response when it finishes (Ctrl+Alt+A)" aria-keyshortcuts="Control+Alt+A">Follow activity: Off</button>` : ""}
  <button id="pi-markdown-preview-watch-toggle" data-watch-control="toggle" type="button" aria-expanded="false" aria-controls="pi-markdown-preview-watch-controls" aria-label="${isWaiting ? "Preview controls, waiting for a response" : `Preview controls, revision ${currentIndex + 1} of ${revisions.length}`}" title="Show preview controls">
    <span id="pi-markdown-preview-watch-count" data-watch-control="count" aria-live="polite">${isWaiting ? "Waiting" : `${currentIndex + 1}/${revisions.length}`}</span>
    <span id="pi-markdown-preview-watch-new" data-watch-control="new" hidden>New</span>
    <span class="pi-preview-watch-chevron" aria-hidden="true">▾</span>
  </button>
  <div id="pi-markdown-preview-watch-controls" data-watch-control="controls" role="group" aria-label="Preview history and wrapping" hidden>
    ${sourceControl}
    <div class="pi-preview-watch-actions">
      <a id="pi-markdown-preview-watch-previous" data-watch-control="previous" title="Previous revision (Option/Alt+Left; add Shift for the oldest)" aria-keyshortcuts="Alt+ArrowLeft" ${linkAttributes(isWaiting ? undefined : previousRevision)}>← Previous</a>
      <a id="pi-markdown-preview-watch-next" data-watch-control="next" title="Next revision (Option/Alt+Right)" aria-keyshortcuts="Alt+ArrowRight" ${linkAttributes(isWaiting ? undefined : nextRevision)}>Next →</a>
      <a id="pi-markdown-preview-watch-latest" data-watch-control="latest" title="Latest revision (Option/Alt+Shift+Right)" aria-keyshortcuts="Alt+Shift+ArrowRight" ${linkAttributes(isWaiting || revision === latestRevision ? undefined : latestRevision)}>Latest</a>
      <button data-watch-control="wrap-code" type="button" hidden></button>
      ${exportable ? `<button data-watch-control="export-html" type="button" data-export-name="${escapeBrowserWatchHtmlAttribute(exportName)}" title="Download what's shown here as one HTML file" aria-live="polite">Export HTML</button>` : ""}
      ${pdfUrl ? `<button data-watch-control="export-pdf" type="button" data-export-name="${escapeBrowserWatchHtmlAttribute(exportName)}" data-pdf-url="${escapeBrowserWatchHtmlAttribute(pdfUrl)}" title="Download a PDF typeset from the source with Pandoc and LaTeX" aria-live="polite">Export PDF</button>` : ""}
      <button id="pi-markdown-preview-watch-shortcuts-button" data-watch-control="shortcuts" type="button" aria-haspopup="dialog" aria-expanded="false" aria-controls="pi-markdown-preview-watch-shortcuts" title="Keyboard shortcuts (?)">Keyboard shortcuts</button>
    </div>
    ${exportable ? `<p id="pi-markdown-preview-watch-export-note" data-watch-control="export-note" role="status" hidden></p>` : ""}
  </div>
  <button id="pi-markdown-preview-watch-copy-link" data-watch-control="copy-link" type="button" ${live ? 'disabled title="Copy link is not available for a live turn. Open its response from the status line once the turn completes."' : 'title="Copy an authenticated link for another browser"'} aria-live="polite">Copy link</button>
  <div id="pi-markdown-preview-watch-share-panel" data-watch-control="share-panel" role="dialog" aria-label="Transferable preview link" hidden>
    <span>Copy this link:</span>
    <input data-watch-control="share-input" aria-label="Authenticated preview link" readonly />
    <button data-watch-control="share-close" type="button">Close</button>
  </div>
  <div id="pi-markdown-preview-watch-shortcuts" data-watch-control="shortcuts-panel" role="dialog" aria-labelledby="pi-markdown-preview-watch-shortcuts-title" tabindex="-1" hidden>
    <div class="pi-preview-shortcuts-head"><span id="pi-markdown-preview-watch-shortcuts-title">Keyboard shortcuts</span><button data-watch-control="shortcuts-close" type="button">Close</button></div>
    ${shortcutsList({ viewSwitch: Boolean(navigation.turnDetailsUrl || navigation.liveUrl || navigation.replUrl), followActivity: Boolean(navigation.liveUrl) && !repl, repl, replLink: Boolean(navigation.replUrl) })}
  </div>
</nav>`;

	const watchScript = `<script>
(() => {
  if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
  if (!window.location.hash) window.scrollTo(0, 0);
  const working = ${working};
  const positionScope = ${JSON.stringify(positionScope)};
  const counterpartScope = ${JSON.stringify(counterpartScope)};
  const retainedScopes = ${JSON.stringify(revisions.map(r => `${positionBase}:revision:${r}`))};
  const live = ${live};
  const repl = ${repl};
  const replSession = ${JSON.stringify(repl && /^pi-repl-[a-z]{1,16}$/.test(navigation.replSession ?? "") ? navigation.replSession : "")};
  window.PiMarkdownPreviewWorkingState?.install(document.getElementById('preview-root'), live || repl ? null : positionScope, retainedScopes);
  window.PiMarkdownPreviewLive?.install(document.getElementById('preview-root'));
  window.PiMarkdownPreviewRepl?.install(document.getElementById('preview-root'));
  window.PiMarkdownPreviewFollowActivity?.install();
  window.PiMarkdownPreviewWorkingImages?.install(document.getElementById('preview-root'));
  window.PiMarkdownPreviewPageWidth?.install(document.getElementById('preview-root'));
  try {
    const prefix = 'pi-markdown-preview:reading-position:' + ${JSON.stringify(positionBase)} + ':revision:';
    const retained = ${JSON.stringify(revisions)}.map(String);
    for (const key of Object.keys(sessionStorage)) if (key.startsWith(prefix) && !retained.includes(key.slice(prefix.length))) sessionStorage.removeItem(key);
  } catch {}
  const readingPosition = window.PiMarkdownPreviewReadingPosition.install(document.getElementById('preview-root'), positionScope);
  const revision = ${JSON.stringify(revision)};
  let revisions = ${JSON.stringify(revisions)};
  // Stable watcher identity is distinct from the run's revision-number scope.
  // It is public, not an authentication credential or a copy of the token.
  const identity = ${JSON.stringify(String(navigation.identity ?? ""))};
  const instance = ${JSON.stringify(String(navigation.instance ?? ""))};
  const followingLatest = !working && revision === revisions[revisions.length - 1];
  const navigation = document.currentScript?.previousElementSibling;
  // Measure only the compact bar. Absolutely positioned panels never reserve
  // document space or move the bar; narrow/touch layouts still need clearance.
  const updateNavigationHeight = () => {
    if (navigation) document.documentElement.style.setProperty('--pi-preview-watch-nav-height', Math.ceil(navigation.getBoundingClientRect().height) + 'px');
  };
  const navigationResizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(updateNavigationHeight) : null;
  if (navigation) navigationResizeObserver?.observe(navigation);
  updateNavigationHeight();
  window.addEventListener('resize', updateNavigationHeight);
  window.addEventListener('load', updateNavigationHeight, { once: true });
  const previewLink = navigation?.querySelector('[data-watch-control="preview"]');
  const workingLink = navigation?.querySelector('[data-watch-control="turn-details"]');
  const replLink = navigation?.querySelector('[data-watch-control="repl"]');
  // The REPL link returns to the REPL page this tab was last on: a session (its current
  // lifetime) or the list.
  try {
    const replPageKey = 'pi-markdown-preview:repl-page:' + identity;
    if (repl) {
      if (replSession) sessionStorage.setItem(replPageKey, replSession); else sessionStorage.removeItem(replPageKey);
    } else if (replLink) {
      const session = sessionStorage.getItem(replPageKey) || '';
      if (/^pi-repl-[a-z]{1,16}$/.test(session)) { const target = new URL(replLink.href); target.pathname += session; replLink.href = target.href; }
    }
  } catch {}
  const previousLink = navigation?.querySelector('[data-watch-control="previous"]');
  const countLabel = navigation?.querySelector('[data-watch-control="count"]');
  const nextLink = navigation?.querySelector('[data-watch-control="next"]');
  const latestLink = navigation?.querySelector('[data-watch-control="latest"]');
  const copyLinkButton = navigation?.querySelector('[data-watch-control="copy-link"]');
  const sharePanel = navigation?.querySelector('[data-watch-control="share-panel"]');
  const shareInput = navigation?.querySelector('[data-watch-control="share-input"]');
  const shareCloseButton = navigation?.querySelector('[data-watch-control="share-close"]');
  const controlsToggle = navigation?.querySelector('[data-watch-control="toggle"]');
  const controlsPanel = navigation?.querySelector('[data-watch-control="controls"]');
  const newBadge = navigation?.querySelector('[data-watch-control="new"]');
  const followButton = navigation?.querySelector('[data-watch-control="follow-activity"]');
  const shortcutsButton = navigation?.querySelector('[data-watch-control="shortcuts"]');
  const shortcutsPanel = navigation?.querySelector('[data-watch-control="shortcuts-panel"]');
  const shortcutsCloseButton = navigation?.querySelector('[data-watch-control="shortcuts-close"]');
  if (/Mac|iPhone|iPad/.test(navigator.userAgentData?.platform || navigator.platform || '')) {
    const symbols = { Control: '⌃', Alt: '⌥', Shift: '⇧', ArrowLeft: '←', ArrowRight: '→', Escape: 'Esc' };
    const symbol = key => symbols[key] ?? key;
    for (const keys of shortcutsPanel?.querySelectorAll('[data-keys]') ?? []) {
      const modifiers = (keys.getAttribute('data-modifiers') || '').split(' ').filter(Boolean).map(symbol).join('');
      const caps = keys.getAttribute('data-keys').split(' ').map(key => Object.assign(document.createElement('kbd'), { textContent: modifiers + symbol(key) }));
      keys.replaceChildren(...caps.flatMap((cap, i) => i ? [' / ', cap] : [cap]));
    }
  }
  // Follow activity acts only from the latest response; tell it when that changes.
  const announceLatest = isLatest => {
    if (!followButton || followButton.getAttribute('data-latest') === String(isLatest)) return;
    followButton.setAttribute('data-latest', String(isLatest));
    document.dispatchEvent(new CustomEvent('pi-markdown-preview-latest-changed', { detail: { latest: isLatest } }));
  };
  // One-shot, tab-local handoff across this watcher's document navigations.
  // Never carry the sharing dialog or authenticated URLs into saved UI state.
  const controlsStateKey = ${navigation.wrapScope ? JSON.stringify("pi-markdown-preview:watch-controls:" + navigation.wrapScope) : "null"};
  let savedControls;
  try {
    if (controlsStateKey) {
      savedControls = JSON.parse(sessionStorage.getItem(controlsStateKey) || 'null');
      sessionStorage.removeItem(controlsStateKey);
    }
  } catch { /* Storage denial must not break navigation or the controls. */ }
  let navigating = false;
  const pointerFocusAttribute = 'data-watch-restored-pointer-focus';
  let restoredPointerFocus;
  const clearRestoredPointerFocus = () => {
    restoredPointerFocus?.removeAttribute(pointerFocusAttribute);
    restoredPointerFocus = undefined;
  };
  const saveControls = (focusControl, keyboard = false) => {
    if (!controlsStateKey) return;
    try {
      if (controlsPanel && !controlsPanel.hidden) {
        const focused = focusControl || (navigation.contains(document.activeElement) ? document.activeElement : null);
        sessionStorage.setItem(controlsStateKey, JSON.stringify({
          open: true,
          focus: focused?.getAttribute('data-watch-control'),
          focusVisible: keyboard || Boolean(focused?.matches(':focus-visible') && !focused.hasAttribute(pointerFocusAttribute)),
          scrollTop: controlsPanel.scrollTop,
        }));
      } else sessionStorage.removeItem(controlsStateKey);
    } catch {}
  };
  let interactionVersion = 0;
  const openControls = () => {
    if (!controlsPanel || !controlsToggle) return;
    controlsPanel.hidden = false;
    controlsToggle.setAttribute('aria-expanded', 'true');
    controlsToggle.title = 'Hide preview controls';
  };
  // Set once the export controls exist: closing the menu dismisses an export's note.
  let onControlsClosed = () => {};
  const closeControls = () => {
    const wasOpen = Boolean(controlsPanel && !controlsPanel.hidden);
    if (controlsPanel) controlsPanel.hidden = true;
    controlsToggle?.setAttribute('aria-expanded', 'false');
    if (controlsToggle) controlsToggle.title = 'Show preview controls';
    // Closed first, so a page this leads to doesn't reopen the menu.
    if (wasOpen) onControlsClosed();
  };
  const closeShare = () => {
    if (sharePanel) sharePanel.hidden = true;
    if (shareInput) shareInput.value = '';
  };
  // Where focus goes back to when the shortcuts list closes.
  let shortcutsOpener;
  const closeShortcuts = () => {
    if (shortcutsPanel) shortcutsPanel.hidden = true;
    shortcutsButton?.setAttribute('aria-expanded', 'false');
  };
  const dismissPanels = (returnFocus = false) => {
    const trigger = sharePanel && !sharePanel.hidden ? copyLinkButton : shortcutsPanel && !shortcutsPanel.hidden ? shortcutsOpener : controlsPanel && !controlsPanel.hidden ? controlsToggle : null;
    interactionVersion += 1;
    closeControls();
    closeShare();
    closeShortcuts();
    if (returnFocus) trigger?.focus({ preventScroll: true });
  };
  const openShortcuts = () => {
    if (!shortcutsPanel) return;
    const opener = document.activeElement;
    // Opened from the counter menu, which closes: return to its toggle instead.
    shortcutsOpener = controlsPanel?.contains(opener) ? controlsToggle : opener instanceof HTMLElement && opener !== document.body ? opener : undefined;
    dismissPanels();
    shortcutsPanel.hidden = false;
    shortcutsButton?.setAttribute('aria-expanded', 'true');
    shortcutsPanel.focus({ preventScroll: true });
  };
  shortcutsButton?.addEventListener('click', openShortcuts);
  shortcutsCloseButton?.addEventListener('click', () => dismissPanels(true));
  controlsToggle?.addEventListener('click', () => {
    const open = controlsPanel?.hidden;
    dismissPanels();
    if (open) openControls();
  });
  const onOutsidePointer = (event) => {
    if (!navigation?.contains(event.target)) dismissPanels();
  };
  const onPanelEscape = (event) => {
    const copyingFocused = copyLinkButton?.hasAttribute('aria-busy') && document.activeElement === copyLinkButton;
    if (event.key !== 'Escape' || event.defaultPrevented || (controlsPanel?.hidden && sharePanel?.hidden && (!shortcutsPanel || shortcutsPanel.hidden) && !copyingFocused)) return;
    event.preventDefault();
    dismissPanels(true);
  };
  window.addEventListener('pointerdown', onOutsidePointer);
  window.addEventListener('keydown', onPanelEscape);
  navigation?.addEventListener('focusout', () => {
    // A microtask can run before native Tab focus reaches its destination.
    // Defer one task, also allowing the synchronous copy fallback to restore focus.
    window.setTimeout(() => { if (!navigating && !navigation.contains(document.activeElement)) dismissPanels(); }, 0);
  });
  if (savedControls?.open === true) {
    openControls();
    if (savedControls.focus) {
      const control = [previousLink, nextLink, latestLink, controlsToggle].find(element =>
        element?.getAttribute('data-watch-control') === savedControls.focus && element.getAttribute('aria-disabled') !== 'true');
      // A boundary can disable the button just used; keep keyboard access via
      // the trigger instead. preventScroll leaves document restoration alone.
      const target = control || controlsToggle;
      if (target && savedControls.focusVisible === false) {
        // A new document treats programmatic focus as keyboard focus. Retain
        // the tab-order position without inventing a ring after a mouse/touch
        // click. Only this restored control is affected; real keyboard input
        // or blur immediately returns it to the browser's native styling.
        restoredPointerFocus = target;
        target.setAttribute(pointerFocusAttribute, '');
        target.addEventListener('blur', clearRestoredPointerFocus, { once: true });
        window.addEventListener('keydown', clearRestoredPointerFocus, true);
      }
      target?.focus({ preventScroll: true });
    }
    if (controlsPanel && Number.isFinite(savedControls.scrollTop)) controlsPanel.scrollTop = savedControls.scrollTop;
  }
  const revisionUrl = (value) => working
    ? ${JSON.stringify(TURN_PREFIX)} + encodeURIComponent(value) + '?identity=' + encodeURIComponent(identity) + '&instance=' + encodeURIComponent(instance)
    : '/?revision=' + encodeURIComponent(value);
  const latestUrl = () => (working ? revisionUrl(revisions[revisions.length - 1]) : '/') + window.location.hash;
  const withIdentity = (value) => {
    const target = new URL(value, window.location.href);
    if (identity) target.searchParams.set('identity', identity);
    return target.href;
  };
  const withCurrentHash = (value) => {
    const target = new URL(value, window.location.href);
    target.hash = window.location.hash;
    return target.href;
  };
  const copyWithFallback = (value) => {
    const activeElement = document.activeElement;
    const selection = window.getSelection();
    const ranges = selection ? Array.from({ length: selection.rangeCount }, (_, index) => selection.getRangeAt(index).cloneRange()) : [];
    const textarea = document.createElement('textarea');
    textarea.value = value;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    try {
      document.body.appendChild(textarea);
      textarea.select();
      return document.execCommand('copy');
    } catch { return false; }
    finally {
      textarea.remove();
      if (selection) {
        selection.removeAllRanges();
        for (const range of ranges) selection.addRange(range);
      }
      if (activeElement?.isConnected && document.activeElement !== activeElement) activeElement.focus({ preventScroll: true });
    }
  };
  const showTransferableLink = (value) => {
    if (!sharePanel || !shareInput) return;
    closeControls();
    shareInput.value = value;
    sharePanel.hidden = false;
    shareInput.focus({ preventScroll: true });
    shareInput.select();
  };
  shareCloseButton?.addEventListener('click', () => dismissPanels(true));
  let copying = false;
  let copyFeedbackTimer;
  copyLinkButton?.addEventListener('click', async () => {
    if (copying) return;
    // Copy stays on the toolbar. Close other panels without moving focus;
    // dismissal still cancels late manual-copy fallback/focus work.
    dismissPanels();
    const copyInteraction = interactionVersion;
    copying = true;
    clearTimeout(copyFeedbackTimer);
    copyLinkButton.textContent = 'Copy link';
    copyLinkButton.setAttribute('aria-disabled', 'true');
    copyLinkButton.setAttribute('aria-busy', 'true');
    try {
      const response = await fetch(withIdentity(${JSON.stringify(SHARE_PATH)} + (repl
        ? '?view=repl&instance=' + encodeURIComponent(instance) + (replSession ? '&session=' + encodeURIComponent(replSession) : '')
        : '?revision=' + encodeURIComponent(revision) + (working ? '&view=working&instance=' + encodeURIComponent(instance) : ''))));
      if (!response.ok) throw new Error('Could not create a transferable preview link');
      const transferableUrl = new URL(await response.text());
      transferableUrl.hash = window.location.hash;
      let copied = false;
      if (navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(transferableUrl.href);
          copied = true;
        } catch {}
      }
      if (!copied && copyInteraction === interactionVersion) copied = copyWithFallback(transferableUrl.href);
      if (copied) copyLinkButton.textContent = 'Copied';
      else if (copyInteraction === interactionVersion) {
        showTransferableLink(transferableUrl.href);
        copyLinkButton.textContent = 'Select link';
      } else copyLinkButton.textContent = 'Copy failed';
    } catch {
      copyLinkButton.textContent = 'Copy failed';
    } finally {
      copying = false;
      copyLinkButton.removeAttribute('aria-disabled');
      copyLinkButton.removeAttribute('aria-busy');
      copyFeedbackTimer = window.setTimeout(() => { copyLinkButton.textContent = 'Copy link'; }, 1400);
    }
  });
  // One note at a time, from the export that last had something to say: its warning or
  // why it failed. Another export finishing without one leaves it.
  const exportNote = navigation?.querySelector('[data-watch-control="export-note"]');
  let exportNoteOwner;
  const showExportNote = (owner, text = '') => {
    if (!exportNote || (!text && exportNoteOwner !== owner)) return;
    exportNoteOwner = text ? owner : undefined;
    exportNote.textContent = text;
    exportNote.hidden = !text;
  };
  // While a note is shown, the page stays so it can be read: a newer response shows as New.
  // Closing the menu dismisses it, and the page follows again, as does Follow activity. A
  // note in a closed menu is not being read, so it holds nothing.
  const holdingForNote = () => Boolean(exportNote && !exportNote.hidden && controlsPanel && !controlsPanel.hidden);
  onControlsClosed = () => {
    if (!exportNote || exportNote.hidden) return;
    showExportNote(exportNoteOwner);
    const latest = revisions[revisions.length - 1];
    if (followingLatest && !exporting && !navigating && latest !== undefined && latest !== revision) navigateTo(latestUrl(), !revisions.includes(revision));
    else document.dispatchEvent(new Event('pi-markdown-preview-exports-done'));
  };
  let exporting = 0;
  const exportFeedbackTimers = new Map();
  // While an export copies the page or waits for its PDF, following a newer response would
  // leave it; so would Follow activity, which reads this count.
  let deferredRevisionState;
  const setExporting = count => {
    exporting = count;
    window.__piMarkdownPreviewExports = count;
    if (!count) document.dispatchEvent(new Event('pi-markdown-preview-exports-done'));
  };
  const exportControl = (button, label, busyLabel, run) => {
    let busy = false;
    button?.addEventListener('click', async () => {
      if (busy) return;
      busy = true;
      setExporting(exporting + 1);
      clearTimeout(exportFeedbackTimers.get(button));
      showExportNote(button);
      button.textContent = busyLabel;
      button.setAttribute('aria-disabled', 'true');
      button.setAttribute('aria-busy', 'true');
      try {
        showExportNote(button, await run(button.getAttribute('data-export-name') || ''));
        button.textContent = 'Exported';
      } catch (error) {
        console.error('Export failed:', error);
        button.textContent = error?.name === 'StillRendering' ? 'Still rendering' : 'Export failed';
        // The host's reason, such as a missing LaTeX installation.
        if (error?.name === 'ExportRefused') showExportNote(button, error.message);
      } finally {
        busy = false;
        button.removeAttribute('aria-disabled');
        button.removeAttribute('aria-busy');
        exportFeedbackTimers.set(button, window.setTimeout(() => { button.textContent = label; }, 1400));
        // A newer response that arrived meanwhile is followed now, unless there's a note to read.
        const state = exporting === 1 ? deferredRevisionState : undefined;
        if (state) deferredRevisionState = undefined;
        setExporting(exporting - 1);
        if (state) onRevisionState(state);
      }
    });
  };
  exportControl(navigation?.querySelector('[data-watch-control="export-html"]'), 'Export HTML', 'Exporting…', async name => { await window.PiMarkdownPreviewExport.downloadHtml(name); });
  const pdfButton = navigation?.querySelector('[data-watch-control="export-pdf"]');
  exportControl(pdfButton, 'Export PDF', 'Making PDF…', name => window.PiMarkdownPreviewExport.downloadPdf(pdfButton.getAttribute('data-pdf-url') || '', name));
  const canonicalTarget = new URL(revisionUrl(revision), window.location.href);
  if (previewLink && workingLink) { canonicalTarget.searchParams.set('identity', identity); canonicalTarget.searchParams.set('instance', instance); }
  const canonicalUrl = canonicalTarget.pathname + canonicalTarget.search + window.location.hash;
  // Live and the REPL pages keep their own URLs; other views show their revision's.
  if (!live && !repl && window.location.pathname + window.location.search + window.location.hash !== canonicalUrl) {
    history.replaceState(null, '', canonicalUrl);
  }
  const setLink = (link, target) => {
    if (!link) return;
    if (target === undefined) {
      link.removeAttribute('href');
      link.setAttribute('aria-disabled', 'true');
      link.tabIndex = -1;
      return;
    }
    link.setAttribute('href', revisionUrl(target));
    link.setAttribute('aria-disabled', 'false');
    link.tabIndex = 0;
  };
  const updateNavigation = (nextRevisions, hasNewResponse) => {
    revisions = nextRevisions.map(String);
    if (repl) {
      // The REPL pages belong to no response: their count and Preview link are the latest response's.
      if (countLabel) countLabel.textContent = revisions.length + '/' + revisions.length;
      controlsToggle?.setAttribute('aria-label', 'Preview controls, revision ' + revisions.length + ' of ' + revisions.length);
      return;
    }
    const currentIndex = revisions.indexOf(revision);
    const latestRevision = revisions[revisions.length - 1];
    if (currentIndex < 0) {
      setLink(previousLink, undefined);
      setLink(nextLink, revisions[0]);
      if (countLabel) countLabel.textContent = 'Expired';
    } else {
      // The REPL pages have no response history to step through.
      setLink(previousLink, repl ? undefined : revisions[currentIndex - 1]);
      setLink(nextLink, repl ? undefined : revisions[currentIndex + 1]);
      if (countLabel) countLabel.textContent = (currentIndex + 1) + '/' + revisions.length;
    }
    const hasNewRevision = hasNewResponse && revision !== latestRevision;
    if (!live && !repl) announceLatest(revision === latestRevision);
    if (newBadge) newBadge.hidden = !hasNewRevision;
    const position = currentIndex < 0 ? 'revision no longer retained' : 'revision ' + (currentIndex + 1) + ' of ' + revisions.length;
    controlsToggle?.setAttribute('aria-label', 'Preview controls, ' + position + (hasNewRevision ? ', new revision available' : ''));
    setLink(latestLink, repl || revision === latestRevision ? undefined : latestRevision);
    if (latestLink) {
      latestLink.textContent = hasNewResponse && revision !== latestRevision ? 'Latest (new)' : 'Latest';
      latestLink.classList.toggle('pi-markdown-preview-watch-new', hasNewResponse && revision !== latestRevision);
    }
  };
  // A fixed address can return after a restart. A failed poll cannot distinguish
  // shutdown from a temporary network failure, so retry either kind of server.
  const reconnectAfterStop = ${navigation.reconnectAfterStop === true ? "true" : "false"};
  const statusLine = navigation?.querySelector('[data-watch-control="status"]');
  // Keep the known reason separate from transport state. A failed retry or an
  // unverified response does not establish that the conflict is gone.
  let identityConflict = false;
  let instanceExpired = false;
  const setStatus = (text = '') => {
    if (!statusLine) return;
    statusLine.textContent = identityConflict ? 'Disconnected · different preview' : text;
    statusLine.hidden = !statusLine.textContent;
  };
  // One short request at a time: duplicate tabs must not occupy all six
  // HTTP/1 connections with permanent streams and block document navigation.
  const viewerId = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
  const stateUrl = withIdentity(${JSON.stringify(STATE_PATH)} + '?client=' + viewerId);
  let pollRequest;
  let reconnectTimer;
  let reconnectDelay = 1000;
  const rejectIdentity = () => {
    identityConflict = true;
    setStatus();
  };
  const confirmIdentity = (state) => {
    if (!state || typeof state !== 'object') return false;
    if (identity && state.identity !== identity) {
      rejectIdentity();
      return false;
    }
    identityConflict = false;
    reconnectDelay = 1000;
    setStatus();
    return true;
  };
  const pollState = async () => {
    if (navigating || pollRequest) return;
    clearTimeout(reconnectTimer);
    const controller = new AbortController();
    pollRequest = controller;
    const timeout = window.setTimeout(() => controller.abort(), 5000);
    let verified = false;
    try {
      const response = await fetch(stateUrl, { cache: 'no-store', signal: controller.signal });
      if (navigating) return;
      if (response.status === 409) { rejectIdentity(); return; }
      if (!response.ok) throw new Error('Preview unavailable');
      const state = await response.json();
      if (navigating) return;
      if (!state || !Array.isArray(state.revisions) || state.revisions.length === 0) throw new Error('Invalid preview state');
      if (!confirmIdentity(state)) return;
      verified = true;
      onRevisionState(state);
    } catch {
      if (!navigating) setStatus(reconnectAfterStop ? 'Disconnected · retrying…' : 'Disconnected · preview unavailable');
    } finally {
      clearTimeout(timeout);
      pollRequest = undefined;
      if (!navigating) {
        const delay = verified ? (document.hidden ? 1000 : ${POLL_INTERVAL_MS}) : reconnectDelay;
        if (!verified) reconnectDelay = Math.min(reconnectDelay * 2, 5000);
        reconnectTimer = window.setTimeout(pollState, delay);
      }
    }
  };
  const stopPolling = () => {
    clearTimeout(reconnectTimer);
    pollRequest?.abort();
  };
  const onVisibilityChange = () => { if (!document.hidden) void pollState(); };
  const navigateTo = (value, replace = false, focusControl, keyboard = false) => {
    if (navigating) return false;
    // Bind the HTTP navigation too: the cookie/port can change after a valid
    // state check but before this request reaches the server.
    value = withIdentity(value);
    navigating = true;
    saveControls(focusControl, keyboard);
    readingPosition?.save();
    stopPolling();
    if (replace) window.location.replace(value);
    else window.location.assign(value);
    return true;
  };
  const navigateToLink = (link, keyboard = false) => {
    const href = link?.getAttribute('href');
    return href ? navigateTo(withCurrentHash(href), false, link, keyboard) : false;
  };
  const plainClick = event => !event.defaultPrevented && event.button === 0 && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
  const navigateView = (link, keyboard = false) => {
    if (!link?.getAttribute('href') || link.getAttribute('aria-current') === 'page' || link.getAttribute('aria-disabled') === 'true') return;
    const url = new URL(link.href);
    try {
      const saved = JSON.parse(sessionStorage.getItem('pi-markdown-preview:reading-position:' + counterpartScope) || 'null');
      if (typeof saved?.hash === 'string' && saved.hash.length <= 2048) url.hash = saved.hash;
    } catch {}
    navigateTo(url.href, false, link, keyboard);
  };
  for (const link of [previewLink, workingLink]) link?.addEventListener('click', event => {
    if (!plainClick(event)) return;
    event.preventDefault(); navigateView(link, event.detail === 0);
  });
  previousLink?.addEventListener('click', (event) => {
    if (!plainClick(event) || !previousLink.getAttribute('href')) return;
    event.preventDefault();
    navigateToLink(previousLink, event.detail === 0);
  });
  nextLink?.addEventListener('click', (event) => {
    if (!plainClick(event) || !nextLink.getAttribute('href')) return;
    event.preventDefault();
    navigateToLink(nextLink, event.detail === 0);
  });
  latestLink?.addEventListener('click', (event) => {
    if (!plainClick(event) || !latestLink.getAttribute('href')) return;
    event.preventDefault();
    navigateTo(latestUrl(), false, latestLink, event.detail === 0);
  });
  // The newest revision in Preview, from any view: one step from an earlier Working page.
  const showLatestPreview = () => {
    if (!working && (${JSON.stringify(isWaiting)} || revision === revisions[revisions.length - 1])) return;
    navigateTo(working ? '/' : latestUrl(), false, undefined, true);
  };
  window.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.isComposing || event.repeat || event.metaKey) return;
    const target = event.target;
    if (target instanceof Element && target.closest('input:not([type="checkbox"]), textarea, select, [contenteditable]:not([contenteditable="false"])')) return;
    if (event.key === '?' && !event.ctrlKey && !event.altKey) {
      // Leave other dialogs' keys alone (local path actions, an enlarged image).
      if (target instanceof Element && target.closest('[role="dialog"]:not([data-watch-control="shortcuts-panel"]), dialog')) return;
      event.preventDefault();
      if (shortcutsPanel?.hidden) openShortcuts(); else dismissPanels(true);
      return;
    }
    if (!event.altKey) return;
    if (event.ctrlKey) {
      if (event.shiftKey) return;
      const key = event.key.toLowerCase();
      if (event.code === 'KeyL' || key === 'l') { event.preventDefault(); showLatestPreview(); return; }
      if (event.code === 'KeyR' || key === 'r') {
        if (!replLink) return;
        event.preventDefault();
        if (replLink.getAttribute('aria-current') !== 'page') navigateTo(replLink.href, false, replLink, true);
        return;
      }
      const link = event.code === 'KeyP' || key === 'p' ? previewLink : event.code === 'KeyW' || key === 'w' ? workingLink : null;
      if (link) { event.preventDefault(); navigateView(link, true); }
      return;
    }
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    if (repl) {
      // The REPL pages have no response history: Option/Alt+Left goes up, from a session to the
      // sessions and from there to Preview, whatever path the tab took (Back is the browser's).
      if (event.key !== 'ArrowLeft' || event.shiftKey) return;
      event.preventDefault();
      (document.querySelector('main > nav a[href]') ?? previewLink)?.click();
      return;
    }
    event.preventDefault();
    if (instanceExpired) return;
    if (event.shiftKey) {
      // Shift jumps to the ends of the retained history.
      if (event.key === 'ArrowRight') {
        if (latestLink?.getAttribute('href')) navigateTo(latestUrl(), false, latestLink, true);
        return;
      }
      const oldest = revisions[0];
      if (oldest !== undefined && oldest !== revision && !${JSON.stringify(isWaiting)}) navigateTo(withCurrentHash(revisionUrl(oldest)), false, previousLink, true);
      return;
    }
    navigateToLink(event.key === 'ArrowLeft' ? previousLink : nextLink, true);
  });
  function onRevisionState(state) {
    if (exporting) { deferredRevisionState = state; return; }
    if (state.instance && instance && state.instance !== instance) {
      // The same watcher restarted: revision numbers belong to the old run.
      if (working) {
        instanceExpired = true;
        announceLatest(false);
        setStatus('Preview restarted · reopen Preview');
        for (const link of [previousLink, nextLink, latestLink, workingLink]) setLink(link, undefined);
        if (previewLink) previewLink.href = withIdentity('/');
      } else if (!navigating) navigateTo(latestUrl(), true);
      return;
    }
    const nextRevisions = state.revisions.map(String);
    // An unchanged poll is only a heartbeat. In particular, keep the initial
    // Waiting label until the first real response replaces that document.
    if (nextRevisions.length === revisions.length && nextRevisions.every((value, index) => value === revisions[index])) return;
    const nextLatestRevision = nextRevisions[nextRevisions.length - 1];
    if (nextLatestRevision === revision) {
      updateNavigation(nextRevisions, false);
      return;
    }
    if (followingLatest && !holdingForNote()) {
      if (!navigating) navigateTo(latestUrl(), !nextRevisions.includes(revision));
      return;
    }
    updateNavigation(nextRevisions, true);
  }
  // Leave ordinary links native (including modifier clicks and context menus).
  // Bind the return history entry before leaving for another document.
  document.addEventListener('click', event => {
    const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
    if (!link || event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || link.target === '_blank') return;
    if (!link.getAttribute('href')?.startsWith(${JSON.stringify(DOCUMENT_PREFIX)})) return;
    history.replaceState(history.state, '', withIdentity(window.location.href));
    readingPosition?.save();
  });
  if (working) requestAnimationFrame(() => { window.__mermaidDone = true; window.dispatchEvent(new Event('pi-markdown-preview-ready')); });
  void pollState();
  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('pagehide', () => {
    if (!navigating) saveControls();
    navigating = true;
    stopPolling();
    document.removeEventListener('visibilitychange', onVisibilityChange);
    // Best effort; a short server-side lease also covers crashes/suspended tabs.
    try { navigator.sendBeacon(stateUrl + '&closed=1'); } catch {}
    navigationResizeObserver?.disconnect();
    window.removeEventListener('resize', updateNavigationHeight);
    window.removeEventListener('pointerdown', onOutsidePointer);
    window.removeEventListener('keydown', onPanelEscape);
    window.removeEventListener('keydown', clearRestoredPointerFocus, true);
    clearTimeout(copyFeedbackTimer);
    for (const timer of exportFeedbackTimers.values()) clearTimeout(timer);
  }, { once: true });
  window.addEventListener('pageshow', (event) => { if (event.persisted) window.location.reload(); });
})();
</script>`;

	const readingPositionScript = `<script>${READING_POSITION_SOURCE}</script>\n${working ? `<script>${WORKING_STATE_SOURCE}</script>\n<script>${WORKING_IMAGES_SOURCE}</script>\n` : ""}${live ? `<script>${LIVE_VIEW_SOURCE}</script>\n` : ""}${repl ? `<script>${REPL_VIEW_SOURCE}</script>\n` : ""}${exportable ? `<script>${PREVIEW_EXPORT_SOURCE}</script>\n` : ""}${navigation.liveUrl ? `<script>${FOLLOW_ACTIVITY_SOURCE}</script>\n` : ""}`;
	const watchUi = `${readingPositionScript}${watchNavigation}\n${watchScript}`;
	const completeHtml = /<\/body>/i.test(watchedHtml)
		// A function, so a "$" in a label is inserted as written.
		? watchedHtml.replace(/<\/body>/i, () => `${watchUi}\n</body>`)
		: `${watchedHtml}\n${watchUi}`;
	return scriptNonce
		? completeHtml.replace(/<script(?=[\s>])/gi, `<script nonce="${scriptNonce}"`)
		: completeHtml;
}

/**
 * @param {string} rootPath
 * @param {string} requestedPath
 */
export async function resolveBrowserWatchResource(rootPath, requestedPath) {
	let decodedPath;
	try {
		decodedPath = decodeURIComponent(requestedPath);
	} catch {
		return undefined;
	}
	if (!decodedPath || decodedPath.includes("\0")) return undefined;

	const root = await realpath(rootPath).catch(() => undefined);
	if (!root) return undefined;
	const candidate = await realpath(resolve(root, decodedPath.replace(/^[/\\]+/, ""))).catch(() => undefined);
	if (!candidate) return undefined;

	const relativePath = relative(root, candidate);
	if (relativePath === ".." || relativePath.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(relativePath)) {
		return undefined;
	}

	const fileStat = await stat(candidate).catch(() => undefined);
	if (!fileStat?.isFile()) return undefined;
	return candidate;
}

/**
 * Start the local-only server used by response and file browser watch modes.
 *
 * @param {string} initialHtml
 * @param {string} resourceRoot
 * Optional `port` and `token` let a caller restart a watch at the same address:
 * open pages then reconnect by themselves instead of going stale. `port`
 * failing to bind rejects (e.g. EADDRINUSE) so the caller can fall back to 0.
 *
 * `renderLocalDocument` opts into linked previews/path pages and explicit native
 * file actions. The host must return trusted renderer HTML, bound its reads, and
 * respect cancellation. `nativePathAction` can supply a host/test desktop opener.
 * `initialTurnDetails` and updateDocument's `turnDetails` opt in per response.
 * These lazy, read-only callbacks must bound reads and respect cancellation;
 * they are never called for root HTML, polling, HEAD, or unretained revisions.
 * `live` opts into Live: `current(signal)` returns the latest turn's anchor and
 * `snapshot(anchor, signal)` that turn's bounded window (see
 * createLiveTurnProjector). Both are host-owned and lease-renewing; neither is
 * called for HEAD. A host following as many sessions as it allows throws an
 * error with `code: "LIVE_BUSY"`. `live.close()`, if present, is called when the server closes. `initialResponseKey`/updateDocument's `responseKey` let a
 * completed live turn link to its exact retained response.
 * `renderPdf` offers Export PDF for each revision given a source (`initialPdfSource`,
 * updateDocument's `pdfSource`), which the history keeps and counts against its byte
 * limit. Called only when the page asks (never for HEAD, unretained revisions or once
 * closing), it typesets the source, which may be untrusted, and returns the finished
 * file's path with any warnings to show; it must respect cancellation. Its error
 * messages are shown to the user. `exportName` names downloads (default: `sourceLabel`).
 * @param {{ historyByteLimit?: number, historyLimit?: number, initialDocumentIsHistory?: boolean, sourceLabel?: string, preserveReadingPosition?: boolean, htmlFile?: string, port?: number, token?: string, titleSuffix?: string, expiredHint?: string, renderLocalDocument?: (path: string, signal: AbortSignal, sourceRevision?: number) => Promise<string>, nativePathAction?: (action: "open" | "reveal", path: string, kind: "file" | "directory") => Promise<void>, initialTurnDetails?: (signal: AbortSignal) => Promise<object>, initialResponseKey?: string, renderPdf?: (source: { text: string, isLatex?: boolean }, signal: AbortSignal) => Promise<{ path: string, warnings?: string[] }>, initialPdfSource?: { text: string, isLatex?: boolean }, exportName?: string, live?: { current: (signal?: AbortSignal) => Promise<string | undefined>, snapshot: (anchor: string, signal?: AbortSignal) => Promise<any>, close?: () => void } }} [options]
 */
export async function createBrowserWatchServer(initialHtml, resourceRoot, options = {}) {
	const fixedPort = options.port ?? 0;
	if (!Number.isInteger(fixedPort) || fixedPort < 0 || fixedPort > 65535) {
		throw new Error("Browser preview watch port must be an integer from 0 to 65535.");
	}
	if (options.token !== undefined && (typeof options.token !== "string" || !/^[A-Za-z0-9_-]{32,256}$/.test(options.token))) {
		throw new Error("Browser preview watch token must be 32-256 URL-safe characters.");
	}
	const token = options.token ?? randomBytes(24).toString("base64url");
	// Public identity, domain-separated from UI state and resource routes. Derive
	// it even for generated tokens, which callers may save and reuse on restart.
	// It binds reconnection to a watcher but never substitutes for cookie auth.
	const identity = createHmac("sha256", token).update("watch-identity").digest("hex");
	// Public UI-state scope, deliberately unrelated to the authentication token:
	// random, or a one-way derivation when a caller reuses a token across restarts
	// (so wrapping and reading-position state survive the restart too).
	const wrapScope = options.token === undefined
		? randomBytes(16).toString("hex")
		: createHmac("sha256", token).update("ui-state-scope").digest("hex").slice(0, 32);
	const instance = randomBytes(8).toString("hex");
	// Deliberately new on each server start, unlike remembered watch credentials.
	const nativeActionKey = randomBytes(32).toString("base64url");
	// One highlighter per watcher, so a REPL page's code is highlighted once and cached.
	const replHighlight = options.repl ? (options.replHighlight ?? createReplHighlighter()) : undefined;
	// Routes for the files REPL entries name, as for a document's absolute images: an opaque ID per
	// path, served only once a card has shown it, and only in a version a card has shown (the latest
	// REPL_FILE_VERSIONS), so a file replaced since, by anything, isn't served until a card shows it.
	// The most recent REPL_FILE_ROUTES are kept.
	const replFileRoutes = new Map();
	const REPL_FILE_ROUTES = 500, REPL_FILE_VERSIONS = 8;
	const replFiles = async view => {
		const found = await resolveReplFiles(view.entries ?? [], view.cwd);
		const shown = new Map();
		for (const [entryId, files] of found) {
			const items = files.map(file => {
				const imageId = createHmac("sha256", token).update("absolute-image\0").update(file.path).digest("hex");
				const known = replFileRoutes.get(imageId);
				const versions = [...(known?.contentType === file.contentType ? known.versions.filter(version => version !== file.version) : []), file.version].slice(-REPL_FILE_VERSIONS);
				replFileRoutes.delete(imageId);
				replFileRoutes.set(imageId, { path: file.path, contentType: file.contentType, versions });
				return { written: file.written, url: `${ABSOLUTE_IMAGE_PREFIX}${imageId}?v=${file.version}`, image: file.contentType !== "application/pdf" };
			});
			shown.set(entryId, { items, signature: createHash("sha256").update(items.map(item => item.url).join("\n")).digest("hex").slice(0, 12) });
		}
		while (replFileRoutes.size > REPL_FILE_ROUTES) replFileRoutes.delete(replFileRoutes.keys().next().value);
		return shown;
	};
	const nativePathAction = options.nativePathAction ?? performNativePathAction;
	let nativeActionBusy = false, nextNativeActionAt = 0;
	const expiredHint = typeof options.expiredHint === "string" ? options.expiredHint.trim() : "Re-run /preview-browser --watch.";
	const lexicalResourceRoot = resolve(resourceRoot);
	const resolvedResourceRoot = await realpath(lexicalResourceRoot);
	const historyLimit = options.historyLimit ?? DEFAULT_HISTORY_LIMIT;
	if (!Number.isInteger(historyLimit) || historyLimit < 1) {
		throw new Error("Browser preview watch history limit must be a positive integer.");
	}
	const historyByteLimit = options.historyByteLimit ?? DEFAULT_HISTORY_BYTE_LIMIT;
	if (!Number.isSafeInteger(historyByteLimit) || historyByteLimit < 1) {
		throw new Error("Browser preview watch history byte limit must be a positive safe integer.");
	}
	/** @type {Set<import("node:http").ServerResponse>} */
	const eventClients = new Set();
	/** @type {Map<string, number>} */
	const pollingClients = new Map();
	const prunePollingClients = () => {
		const cutoff = Date.now() - VIEWER_TTL_MS;
		for (const [id, lastSeen] of pollingClients) if (lastSeen < cutoff) pollingClients.delete(id);
	};
	const buildDocument = (documentRevision, html, root = lexicalResourceRoot, htmlFile, fromRevision = documentRevision, pagePath, nativeAction) => {
		const absoluteImages = new Map();
		const documentLinks = new Map();
		const localPaths = new Map();
		if (htmlFile) return { revision: documentRevision, html: "", authoredHtml: html, htmlFile, absoluteImages, documentLinks, byteSize: Buffer.byteLength(html) };
		let rewrittenHtml = rewriteBrowserWatchLocalMediaSources(html, root, (absolutePath, contentType) => {
			const imageId = createHmac("sha256", token)
				.update("absolute-image\0")
				.update(absolutePath)
				.digest("hex");
			absoluteImages.set(imageId, { path: absolutePath, contentType });
			return `${ABSOLUTE_IMAGE_PREFIX}${imageId}`;
		});
		if (options.renderLocalDocument) rewrittenHtml = rewriteBrowserWatchLocalDocumentLinks(rewrittenHtml, root, path => {
			const id = createHmac("sha256", token).update("local-document\0").update(path).digest("hex");
			documentLinks.set(id, path);
			const extension = extname(path).toLowerCase();
			const filename = extension === ".pdf" || RESOURCE_CONTENT_TYPES.has(extension) ? `/${encodeURIComponent(basename(path))}` : "";
			const route = `${DOCUMENT_PREFIX}${id}${filename}`;
			localPaths.set(route, path);
			return `${route}?identity=${identity}&from=${fromRevision}`;
		});
		rewrittenHtml = addBrowserWatchLocalPathControls(rewrittenHtml, localPaths, pagePath, nativeAction);
		return {
			revision: documentRevision,
			html: rewrittenHtml,
			absoluteImages,
			documentLinks,
			byteSize: Buffer.byteLength(rewrittenHtml, "utf8"),
		};
	};
	// A revision's PDF source is kept with it, and counted with it against the history's byte limit.
	// A copy: what is kept is what was counted.
	const withPdfSource = (document, pdfSource) => options.renderPdf && pdfSource && !document.htmlFile
		? { ...document, pdfSource: { text: String(pdfSource.text), isLatex: pdfSource.isLatex === true }, byteSize: document.byteSize + Buffer.byteLength(String(pdfSource.text), "utf8") }
		: document;
	let documents = [{ ...withPdfSource(buildDocument(1, initialHtml, lexicalResourceRoot, options.htmlFile), options.initialPdfSource), turnDetails: options.initialTurnDetails, responseKey: options.initialResponseKey }];
	// The first revision's values belong to it alone: the history lets them go with it.
	options = { ...options, initialPdfSource: undefined, initialTurnDetails: undefined };
	/** Per-document lazy reads: bounded concurrency, no persisted trace cache. */
	const pendingTurns = new Map();
	/** Per-document PDFs being made, likewise; a second request for one waits for the first. */
	const pendingPdfs = new Map();
	/** Recently opened document snapshots retain their exact media/link routes. */
	const linkedDocuments = new Map();
	/** @type {Map<string, { promise: Promise<ReturnType<typeof buildDocument>>, controller: AbortController }>} */
	const pendingDocuments = new Map();
	const retainedDocuments = () => [...documents, ...linkedDocuments.values()];
	let historyBytes = documents[0].byteSize;
	// Response keys whose rendered documents history has dropped (bounded): Live can say
	// those answers are no longer kept, rather than infer it.
	const retiredKeys = new Set();
	const retire = document => {
		if (!document?.responseKey) return;
		retiredKeys.delete(document.responseKey);
		retiredKeys.add(document.responseKey);
		while (retiredKeys.size > 256) retiredKeys.delete(retiredKeys.values().next().value);
	};
	const pruneHistory = () => {
		while (documents.length > historyLimit) retire(documents.shift());
		historyBytes = documents.reduce((total, document) => total + document.byteSize, 0);
		while (documents.length > 1 && historyBytes > historyByteLimit) {
			historyBytes -= documents[0].byteSize;
			retire(documents.shift());
		}
		for (const [document, pending] of [...pendingTurns, ...pendingPdfs]) if (!documents.includes(document)) pending.controller.abort();
	};
	let revision = 1;
	let hasHistoryDocument = options.initialDocumentIsHistory !== false;
	let port = 0;
	let closed = false;
	let cookieName = "";
	let htmlPageServerPromise;
	const htmlPage = async (path, source) => {
		if (closed) throw new Error("Preview closed.");
		const viewer = await (htmlPageServerPromise ??= createHtmlPageServer(`http://127.0.0.1:${port}`));
		if (closed) { await viewer.close(); throw new Error("Preview closed."); }
		const url = await viewer.register(path, source);
		if (closed) throw new Error("Preview closed.");
		return { html: buildHtmlPagePreview(url, basename(path), source), frameOrigin: viewer.origin };
	};

	const getRevisionState = () => ({
		identity,
		instance,
		revision: documents[documents.length - 1].revision,
		revisions: documents.map((document) => document.revision),
	});

	/** @param {import("node:http").ServerResponse} client */
	const sendRevisionState = (client) => {
		client.write(`event: reload\ndata: ${JSON.stringify(getRevisionState())}\n\n`);
	};

	/** @param {import("node:http").IncomingMessage} req */
	const hasWatchCookie = (req) => {
		const expected = `${cookieName}=${token}`;
		return (req.headers.cookie ?? "").split(";").some((part) => part.trim() === expected);
	};

	/** @param {import("node:http").ServerResponse} res @param {number} status @param {string} message */
	const respondText = (res, status, message) => {
		res.writeHead(status, {
			...NON_HTML_SECURITY_HEADERS,
			"Content-Type": "text/plain; charset=utf-8",
		});
		res.end(message);
	};

	// Only call after authentication and watcher identity checks. Preserve the
	// error status and exact-instance boundary; recovery requires a real click.
	/** @param {import("node:http").ServerResponse} res @param {number} status @param {object} value */
	const respondJson = (res, status, value) => {
		res.writeHead(status, { ...NON_HTML_SECURITY_HEADERS, "Content-Type": "application/json; charset=utf-8" });
		res.end(JSON.stringify(value));
	};

	const respondRecovery = (req, res, status, title, message, document, bootstrap = false, retry = false) => {
		const actions = [];
		if (retry && document) actions.push({ name: "retry", label: "Try again", href: `${TURN_PREFIX}${document.revision}?identity=${identity}&instance=${instance}` });
		if (document) actions.push({ name: "preview", label: "View this response", href: `/?revision=${document.revision}&identity=${identity}&instance=${instance}` });
		actions.push({ name: "current-preview", label: "Open current preview", href: `/?identity=${identity}` });
		const html = buildWatchRecoveryPage(title, message, actions, document?.html);
		res.writeHead(status, {
			...COMMON_SECURITY_HEADERS,
			"Content-Type": "text/html; charset=utf-8",
			"Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
			...(bootstrap ? { "Set-Cookie": `${cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/` } : {}),
		});
		res.end(req.method === "HEAD" ? undefined : html);
	};

	/** @param {import("node:http").IncomingMessage} req @param {import("node:http").ServerResponse} res */
	const handleRequest = async (req, res) => {
		const requestUrl = new URL(req.url ?? "/", "http://127.0.0.1");
		// Legacy callers may omit this public selector. Generated pages bind
		// events, navigation and sharing to their original watcher identity.
		const requestedIdentity = requestUrl.searchParams.get("identity");
		const identityMatches = requestedIdentity === null || requestedIdentity === identity;
		const method = req.method ?? "GET";
		const releasingViewer = requestUrl.pathname === STATE_PATH && method === "POST" && requestUrl.searchParams.get("closed") === "1";
		const nativeRequest = requestUrl.pathname.startsWith(NATIVE_ACTION_PREFIX);
		if (method !== "GET" && method !== "HEAD" && !releasingViewer && !(nativeRequest && method === "POST")) {
			respondText(res, 405, "Method not allowed");
			return;
		}

		if (requestUrl.pathname === "/") {
			const queryToken = requestUrl.searchParams.get("token") ?? "";
			if (queryToken !== token && !hasWatchCookie(req)) {
				respondText(res, 403, `Invalid or expired preview watch token.${expiredHint ? ` ${expiredHint}` : ""}`);
				return;
			}
			if (!identityMatches) {
				respondText(res, 409, "A different preview watcher owns this address.");
				return;
			}

			const requestedInstance = requestUrl.searchParams.get("instance");
			if (requestedInstance !== null && requestedInstance !== instance) {
				respondRecovery(req, res, 409, "Preview link expired", "This response belongs to an earlier preview run. Open the current preview to reconnect.", undefined, queryToken === token); return;
			}
			if (requestUrl.searchParams.get("view") === "repl") {
				// A copied REPL link: the session's current view (or the list), not any response.
				const session = requestUrl.searchParams.get("session") ?? "";
				if (!options.repl || requestedInstance !== instance || (session && !/^pi-repl-[a-z]{1,16}$/.test(session))) {
					respondRecovery(req, res, 404, "REPL page unavailable", "This preview has no REPL page at that address.", undefined, queryToken === token); return;
				}
				res.writeHead(302, { ...NON_HTML_SECURITY_HEADERS,
					Location: `${REPL_PREFIX}${session}?identity=${identity}&instance=${instance}`,
					...(queryToken === token ? { "Set-Cookie": `${cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/` } : {}),
				}); res.end(); return;
			}
			const requestedRevisionRaw = requestUrl.searchParams.get("revision");
			const requestedRevision = requestedRevisionRaw === null ? undefined : Number(requestedRevisionRaw);
			if (requestedInstance !== null && !documents.some(d => d.revision === requestedRevision)) {
				respondRecovery(req, res, 404, "Response no longer retained", "This exact response is no longer available in the retained history. You can open the current preview instead.", undefined, queryToken === token); return;
			}
			if (requestUrl.searchParams.get("view") === "working") {
				if (requestedInstance !== instance || !documents.some(d => d.revision === requestedRevision && d.turnDetails)) {
					const document = requestedInstance === instance ? documents.find(d => d.revision === requestedRevision) : undefined;
					respondRecovery(req, res, 404, "Working unavailable", "Working is not available for this response.", document, queryToken === token); return;
				}
				res.writeHead(302, { ...NON_HTML_SECURITY_HEADERS,
					Location: `${TURN_PREFIX}${requestedRevision}?identity=${identity}&instance=${instance}`,
					...(queryToken === token ? { "Set-Cookie": `${cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/` } : {}),
				}); res.end(); return;
			}
			let documentIndex = documents.length - 1;
			if (Number.isInteger(requestedRevision)) {
				const exactIndex = documents.findIndex((document) => document.revision === requestedRevision);
				const nearestIndex = documents.findIndex((document) => document.revision >= requestedRevision);
				documentIndex = exactIndex >= 0 ? exactIndex : nearestIndex >= 0 ? nearestIndex : documents.length - 1;
			}
			const selectedDocument = documents[documentIndex];
			const scriptNonce = randomBytes(18).toString("base64url");
			const page = selectedDocument.htmlFile ? await htmlPage(selectedDocument.htmlFile, selectedDocument.authoredHtml) : selectedDocument;
			if (closed || res.destroyed) return;
			const html = prepareBrowserWatchHtml(page.html, {
				revision: selectedDocument.revision,
				revisions: documents.map((document) => document.revision),
				isWaiting: !hasHistoryDocument,
				turnDetailsUrl: selectedDocument.turnDetails ? `${TURN_PREFIX}${selectedDocument.revision}?identity=${identity}&instance=${instance}` : undefined,
				liveUrl: options.live ? `${LIVE_PREFIX}?identity=${identity}&instance=${instance}` : undefined,
				replUrl: options.repl ? `${REPL_PREFIX}?identity=${identity}&instance=${instance}` : undefined,
				sourceLabel: options.sourceLabel,
				titleSuffix: options.titleSuffix,
				exportable: !selectedDocument.htmlFile,
				pdfUrl: selectedDocument.pdfSource ? `${PDF_PREFIX}${selectedDocument.revision}?identity=${identity}&instance=${instance}` : undefined,
				exportName: options.exportName,
				wrapScope,
				preserveReadingPosition: options.preserveReadingPosition,
				reconnectAfterStop: fixedPort !== 0,
				identity,
				instance,
			}, scriptNonce);
			res.writeHead(200, {
				...getHtmlSecurityHeaders(scriptNonce, page.frameOrigin),
				"Content-Type": "text/html; charset=utf-8",
				...(queryToken === token
					? { "Set-Cookie": `${cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/` }
					: {}),
			});
			res.end(method === "HEAD" ? undefined : html);
			return;
		}

		if (!hasWatchCookie(req)) {
			respondText(res, 403, "Invalid or expired preview watch token.");
			return;
		}
		// A second tab can replace the port-scoped cookie. Its authorization
		// must not retarget an existing page or count it as a different watcher.
		if ((requestUrl.pathname === SHARE_PATH || requestUrl.pathname === EVENTS_PATH || requestUrl.pathname === STATE_PATH || requestUrl.pathname.startsWith(DOCUMENT_PREFIX) || nativeRequest) && !identityMatches) {
			if (requestUrl.pathname === EVENTS_PATH && method === "GET") {
				// EventSource hides HTTP error status/body from the page. Send a
				// terminal rejection event instead, with no document state and no
				// registration in eventClients/clientCount. Cookie auth still ran.
				res.writeHead(200, { ...NON_HTML_SECURITY_HEADERS, "Content-Type": "text/event-stream; charset=utf-8" });
				res.end("event: identity-mismatch\ndata: {}\n\n");
			} else respondText(res, 409, "A different preview watcher owns this address.");
			return;
		}

		if (requestUrl.pathname.startsWith(TURN_PREFIX)) {
			if (requestedIdentity !== identity) {
				respondText(res, 409, "This turn link belongs to a different preview."); return;
			}
			if (requestUrl.searchParams.get("instance") !== instance) {
				respondRecovery(req, res, 409, "Working link expired", "This turn belongs to an earlier preview run. Open the current preview to reconnect."); return;
			}
			const rawRevision = requestUrl.pathname.slice(TURN_PREFIX.length);
			const document = /^\d+$/.test(rawRevision) ? documents.find(d => String(d.revision) === rawRevision) : undefined;
			if (!document?.turnDetails) {
				respondRecovery(req, res, 404, document ? "Working unavailable" : "Response no longer retained", document
					? "Working is not available for this response. You can still view this exact response in Preview."
					: "This exact response is no longer available in the retained history. You can open the current preview instead.", document); return;
			}
			const scriptNonce = randomBytes(18).toString("base64url");
			if (method === "HEAD") { res.writeHead(200, turnSecurityHeaders(scriptNonce)); res.end(); return; }
			let pending = pendingTurns.get(document);
			if (!pending) {
				if (pendingTurns.size >= 2) { respondRecovery(req, res, 503, "Working is busy", "Other turn details are loading. Please try again shortly.", document, false, true); return; }
				const controller = new AbortController();
				pending = { controller, promise: Promise.resolve().then(() => document.turnDetails(controller.signal)) };
				pendingTurns.set(document, pending);
				pending.promise.finally(() => pendingTurns.delete(document)).catch(() => {});
			}
			try {
				const details = await pending.promise;
				if (closed || res.destroyed) return;
				if (!documents.includes(document)) { respondRecovery(req, res, 404, "Response no longer retained", "This exact response is no longer available in the retained history. You can open the current preview instead."); return; }
				const page = buildTurnDetailsPage(details, "", options.sourceLabel, previewAppearanceStyle(document.html));
				const html = prepareBrowserWatchHtml(page, {
					view: "working", revision: document.revision, revisions: documents.map(d => d.revision),
					turnDetailsUrl: `${TURN_PREFIX}${document.revision}?identity=${identity}&instance=${instance}`,
					liveUrl: options.live ? `${LIVE_PREFIX}?identity=${identity}&instance=${instance}` : undefined,
					replUrl: options.repl ? `${REPL_PREFIX}?identity=${identity}&instance=${instance}` : undefined,
					sourceLabel: options.sourceLabel, wrapScope, identity, instance, reconnectAfterStop: fixedPort !== 0,
				}, scriptNonce);
				res.writeHead(200, turnSecurityHeaders(scriptNonce));
				res.end(html);
			} catch {
				if (!closed && !res.destroyed) {
					const retained = documents.includes(document);
					respondRecovery(req, res, retained ? 503 : 404, retained ? "Working unavailable" : "Response no longer retained",
						retained ? "Recorded turn details could not be read. You can try again or view this response in Preview." : "This exact response is no longer available in the retained history.", retained ? document : undefined, false, retained);
				}
			}
			return;
		}

		if (requestUrl.pathname.startsWith(PDF_PREFIX)) {
			// Plain-text answers: the page fetches this and shows a refusal's text as the reason.
			if (requestedIdentity !== identity) { respondText(res, 409, "This page belongs to a different preview. Reload it, then export again."); return; }
			if (requestUrl.searchParams.get("instance") !== instance) { respondText(res, 409, "The preview has restarted since this page was opened. Reload it, then export again."); return; }
			const rawRevision = requestUrl.pathname.slice(PDF_PREFIX.length);
			const document = /^\d+$/.test(rawRevision) ? documents.find(d => String(d.revision) === rawRevision) : undefined;
			const gone = "This revision is no longer kept by the preview, so it can't be exported.";
			if (!document?.pdfSource) { respondText(res, 404, document ? "PDF export isn't available for this page." : gone); return; }
			if (method === "HEAD") { res.writeHead(200, { ...NON_HTML_SECURITY_HEADERS, "Content-Type": "application/pdf" }); res.end(); return; }
			// Closing aborts the runs it finds; none starts after.
			if (closed) { respondText(res, 503, "The preview is stopping."); return; }
			let pending = pendingPdfs.get(document);
			if (!pending) {
				if (pendingPdfs.size >= 2) { respondText(res, 503, "Other PDFs are still being made. Try again shortly."); return; }
				const controller = new AbortController();
				pending = { controller, promise: Promise.resolve().then(() => options.renderPdf(document.pdfSource, controller.signal)) };
				pendingPdfs.set(document, pending);
				pending.promise.finally(() => pendingPdfs.delete(document)).catch(() => {});
			}
			try {
				const made = await pending.promise;
				if (closed || res.destroyed) return;
				if (!documents.includes(document)) { respondText(res, 404, gone); return; }
				// Header values are ASCII: the page decodes this.
				const warnings = (made.warnings ?? []).join(" ").slice(0, 2000);
				const sent = await sendBrowserFile(req, res, made.path, "application/pdf", { ...NON_HTML_SECURITY_HEADERS, ...(warnings ? { "X-Preview-Warning": encodeURIComponent(warnings) } : {}) },
					() => !closed && !res.destroyed && documents.includes(document));
				if (sent === false && !closed && !res.destroyed) respondText(res, 404, gone);
			} catch (error) {
				if (closed || res.headersSent || res.destroyed) return;
				const message = error instanceof Error ? error.message : String(error);
				respondText(res, documents.includes(document) ? 500 : 404, documents.includes(document) ? `The PDF could not be made: ${message}`.slice(0, 4000) : gone);
			}
			return;
		}

		if (requestUrl.pathname.startsWith(REPL_PREFIX)) {
			if (!options.repl) { respondText(res, 404, "The REPL page is not enabled for this preview."); return; }
			if (requestedIdentity !== identity) { respondText(res, 409, "This REPL link belongs to a different preview."); return; }
			if (requestUrl.searchParams.get("instance") !== instance) {
				respondRecovery(req, res, 409, "REPL link expired", "This REPL view belongs to an earlier preview run. Open the current preview to reconnect."); return;
			}
			const rest = requestUrl.pathname.slice(REPL_PREFIX.length);
			// A session name pins its current lifetime; the pinned view lives at pin/<id>.
			const match = /^(?:(pi-repl-[a-z]{1,16})|pin\/([A-Za-z0-9_-]{12})(\/updates)?)$/.exec(rest);
			if (rest !== "" && !match) { respondText(res, 404, "Unknown REPL view."); return; }
			const scriptNonce = randomBytes(18).toString("base64url");
			// HEAD never inspects tmux or reads a record.
			if (method === "HEAD") { res.writeHead(200, match?.[3] ? { ...NON_HTML_SECURITY_HEADERS, "Content-Type": "application/json; charset=utf-8" } : turnSecurityHeaders(scriptNonce, REPL_IMAGES)); res.end(); return; }
			const query = `identity=${identity}&instance=${instance}`;
			const sessionsHref = `${REPL_PREFIX}?${query}`;
			const latest = documents[documents.length - 1];
			const latestWorking = documents.findLast(d => d.turnDetails);
			const appearanceStyle = previewAppearanceStyle(latest.html);
			// Highlighting a disconnected request's code is skipped if it hasn't started.
			const controller = new AbortController();
			res.once("close", () => controller.abort());
			// Element IDs in highlighted code are the entry's: a fixed-width hash, so that one entry's
			// line IDs (Pandoc adds "-1", "-2", …) can't be another entry's.
			const highlight = async view => view.entries?.length ? replHighlight(view.entries.map(entry => ({ key: entry.id, code: entry.code, id: `repl-entry-${createHash("sha256").update(entry.id).digest("hex").slice(0, 16)}` })), view.runtime, { signal: controller.signal }).catch(() => new Map()) : new Map();
			const respondPage = (html, replSession) => {
				res.writeHead(200, turnSecurityHeaders(scriptNonce, REPL_IMAGES));
				res.end(prepareBrowserWatchHtml(html, {
					view: "repl", replSession, revision: latest.revision, revisions: documents.map(d => d.revision),
					turnDetailsUrl: latestWorking ? `${TURN_PREFIX}${latestWorking.revision}?${query}` : undefined,
					liveUrl: options.live ? `${LIVE_PREFIX}?${query}` : undefined,
					replUrl: sessionsHref,
					sourceLabel: options.sourceLabel, wrapScope, identity, instance, reconnectAfterStop: fixedPort !== 0,
				}, scriptNonce));
			};
			try {
				if (rest === "") {
					const list = await options.repl.list();
					if (closed || res.destroyed) return;
					const missing = requestUrl.searchParams.get("missing");
					respondPage(buildReplSessionsPage(list, { label: options.sourceLabel, appearanceStyle, sessionHref: name => `${REPL_PREFIX}${name}?${query}`, missing }));
					return;
				}
				if (match[1]) {
					const pinned = await options.repl.pinSession(match[1]);
					if (closed || res.destroyed) return;
					if (pinned.pinId) { res.writeHead(302, { ...NON_HTML_SECURITY_HEADERS, Location: `${REPL_PREFIX}pin/${pinned.pinId}?${query}` }); res.end(); return; }
					if (pinned.error === "unchecked") respondRecovery(req, res, 503, "Couldn't check the session", `tmux didn't say whether ${match[1]} is running${pinned.reason ? ` (${pinned.reason})` : ""}. Try again shortly.`);
					// Such as the session a tab was last on, since ended: the list says so.
					else if (pinned.error === "absent") { res.writeHead(302, { ...NON_HTML_SECURITY_HEADERS, Location: `${REPL_PREFIX}?${query}&missing=${match[1]}` }); res.end(); }
					else respondRecovery(req, res, 404, "Session not running", `${match[1]} isn't running now. Open the REPL sessions to see which are.`);
					return;
				}
				const view = await options.repl.view(match[2], requestUrl.searchParams.get("version") ?? "");
				if (closed || res.destroyed) return;
				if (view.gone) {
					if (match[3]) respondJson(res, 404, { gone: true });
					else respondRecovery(req, res, 404, "REPL view expired", "This view of a REPL session is no longer kept. Open the REPL sessions to follow it again.");
					return;
				}
				const highlighted = view.unchanged ? new Map() : await highlight(view);
				const files = view.unchanged ? new Map() : await replFiles(view);
				if (closed || res.destroyed) return;
				if (match[3]) {
					// The window's notices go with its cards; an unchanged update leaves the page's as they are.
					const shown = view.unchanged ? undefined : replEntryCards(view, highlighted, undefined, files);
					respondJson(res, 200, {
						version: view.version, unchanged: view.unchanged === true, resync: view.resync === true, ended: view.ended === true,
						statusHtml: replSessionStatusHtml(view, { sessionsHref }),
						...(shown ? { ids: shown.cards.map(card => card.id), cards: shown.cards, noticesHtml: replWindowNoticesHtml({ ...view, notShown: shown.notShown }) } : {}),
					});
					return;
				}
				respondPage(buildReplSessionPage(view, { label: options.sourceLabel, appearanceStyle, updatesHref: `${REPL_PREFIX}pin/${match[2]}/updates?${query}`, sessionsHref, highlighted, files }), view.sessionName);
			} catch {
				if (!closed && !res.destroyed) {
					if (match?.[3]) respondJson(res, 503, { error: "unavailable" });
					else respondRecovery(req, res, 503, "REPL page unavailable", "The shared REPL sessions couldn't be read. Try again shortly.");
				}
			}
			return;
		}

		if (requestUrl.pathname.startsWith(LIVE_PREFIX)) {
			if (!options.live) { respondText(res, 404, "Live is not enabled for this preview."); return; }
			if (requestedIdentity !== identity) { respondText(res, 409, "This live link belongs to a different preview."); return; }
			if (requestUrl.searchParams.get("instance") !== instance) {
				respondRecovery(req, res, 409, "Live link expired", "This live view belongs to an earlier preview run. Open the current preview to reconnect."); return;
			}
			const rest = requestUrl.pathname.slice(LIVE_PREFIX.length);
			const match = /^([A-Za-z0-9_-]{1,128})(\/updates)?$/.exec(rest);
			if (rest !== "" && !match) { respondText(res, 404, "Unknown live view."); return; }
			const scriptNonce = randomBytes(18).toString("base64url");
			// HEAD never starts a lease or reads recorded activity.
			if (method === "HEAD") { res.writeHead(200, match?.[2] ? { ...NON_HTML_SECURITY_HEADERS, "Content-Type": "application/json; charset=utf-8" } : turnSecurityHeaders(scriptNonce)); res.end(); return; }
			const query = `identity=${identity}&instance=${instance}`;
			const controller = new AbortController();
			res.once("close", () => controller.abort());
			// Status: only what the record says; completion links to the exact retained response.
			const linksFor = snapshot => {
				const document = snapshot.finalKey ? documents.find(d => d.responseKey === snapshot.finalKey) : undefined;
				const latest = documents.at(-1);
				// Expired only if this preview rendered the answer and history has since dropped
				// it. A newer turn alone proves nothing: the render can still be running, or the
				// answer can predate this preview. Then say only that it is not here now.
				const missing = Boolean(snapshot.finalKey && !document);
				const expired = missing && retiredKeys.has(snapshot.finalKey);
				const absent = missing && !expired && Boolean(snapshot.newerAnchor);
				return {
					status: snapshot.status,
					unavailable: snapshot.answerUnavailable === true,
					expired,
					absent,
					notices: Array.isArray(snapshot.notices) ? snapshot.notices : [],
					completedHref: document ? `/?revision=${document.revision}&${query}` : undefined,
					workingHref: document?.turnDetails ? `${TURN_PREFIX}${document.revision}?${query}` : undefined,
					// Completed without a final answer: no response will follow, so return to the latest one.
					previewHref: snapshot.status === "completed" && (!snapshot.finalKey || expired || absent) && latest ? `/?revision=${latest.revision}&${query}` : undefined,
					newerHref: snapshot.newerAnchor ? `${LIVE_PREFIX}${encodeURIComponent(snapshot.newerAnchor)}?${query}` : undefined,
					newerAnchor: snapshot.newerAnchor,
				};
			};
			const statusFor = snapshot => liveStatusHtml(linksFor(snapshot));
			try {
				if (rest === "") {
					const anchor = await options.live.current(controller.signal);
					if (closed || res.destroyed) return;
					const validAnchor = typeof anchor === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(anchor);
					// Follow activity asks for the current turn's state as JSON instead of a redirect.
					if (requestUrl.searchParams.get("format") === "json") {
						const current = validAnchor ? await options.live.snapshot(anchor, controller.signal) : undefined;
						if (closed || res.destroyed) return;
						respondJson(res, 200, current ? { anchor, status: current.status, liveHref: `${LIVE_PREFIX}${anchor}?${query}` } : { anchor: null });
						return;
					}
					if (!validAnchor) {
						respondRecovery(req, res, 404, "No turn recorded yet", "Live shows a turn once its first prompt is recorded in this session. Try again after sending a prompt."); return;
					}
					res.writeHead(302, { ...NON_HTML_SECURITY_HEADERS, Location: `${LIVE_PREFIX}${anchor}?${query}` }); res.end(); return;
				}
				const snapshot = await options.live.snapshot(match[1], controller.signal);
				if (closed || res.destroyed) return;
				if (match[2]) {
					if (!snapshot) { respondJson(res, 404, { gone: true }); return; }
					const [generation, sequenceText] = (requestUrl.searchParams.get("cursor") ?? "").split(":");
					const since = Number(sequenceText);
					const resync = generation !== snapshot.generation || !Number.isInteger(since) || since > snapshot.sequence;
					const links = linksFor(snapshot);
					const base = { cursor: `${snapshot.generation}:${snapshot.sequence}`, statusHtml: liveStatusHtml(links), status: links.status, completedHref: links.completedHref, previewHref: links.previewHref, newerHref: links.newerHref, newerAnchor: links.newerAnchor, updatedAt: snapshot.updatedAt, loaded: snapshot.loaded === true, omitted: snapshot.omitted };
					if (!resync && since === snapshot.sequence) { respondJson(res, 200, { ...base, unchanged: true }); return; }
					const calls = replSendCalls(snapshot.events, snapshot.omitted + 1);
					// A REPL result's card also shows part of its call, so it is sent again when its
					// call changed (revised or arrived) or is no longer in the window (evicted or
					// reverted). Such results are few; the page skips any whose version is unchanged.
					const toolCalls = new Map(snapshot.events.flatMap(event => event.kind === "tool" && typeof event.callId === "string" ? [[event.callId, event]] : []));
					const dependsOnCall = event => {
						if (event.kind !== "result" || typeof event.callId !== "string") return false;
						const call = toolCalls.get(event.callId);
						return call ? call.changed > since : isReplResultLabel(event.label);
					};
					const upserts = snapshot.events.flatMap((event, i) => resync || event.changed > since || dependsOnCall(event)
						? [{ id: event.id, version: liveCardVersion(event, calls), html: renderLiveCard(event, snapshot.omitted + i + 1, snapshot.sourceAgent === "claude", snapshot.events[i + 1], calls) }] : []);
					respondJson(res, 200, { ...base, resync, ids: snapshot.events.map(event => event.id), upserts });
					return;
				}
				if (!snapshot) {
					respondRecovery(req, res, 404, "Turn no longer retained", "Live working keeps only the latest turns of a session. Open the current preview; with Follow activity on, Working shows the current turn."); return;
				}
				const latest = documents[documents.length - 1];
				const latestWorking = documents.findLast(d => d.turnDetails);
				const page = buildLivePage(snapshot, { label: options.sourceLabel, appearanceStyle: previewAppearanceStyle(latest.html), statusHtml: statusFor(snapshot) });
				const html = prepareBrowserWatchHtml(page, {
					view: "live", liveAnchor: match[1], revision: latest.revision, revisions: documents.map(d => d.revision),
					turnDetailsUrl: latestWorking ? `${TURN_PREFIX}${latestWorking.revision}?${query}` : undefined,
					liveUrl: `${LIVE_PREFIX}?${query}`,
					replUrl: options.repl ? `${REPL_PREFIX}?${query}` : undefined,
					sourceLabel: options.sourceLabel, wrapScope, identity, instance, reconnectAfterStop: fixedPort !== 0,
				}, scriptNonce);
				res.writeHead(200, turnSecurityHeaders(scriptNonce));
				res.end(html);
			} catch (error) {
				if (!closed && !res.destroyed) {
					// The host bounds how many sessions it follows at once.
					const busy = error?.code === "LIVE_BUSY";
					if (match?.[2] || requestUrl.searchParams.get("format") === "json") respondJson(res, 503, { error: busy ? "busy" : "unavailable" });
					else if (busy) respondRecovery(req, res, 503, "Live Working is busy", "Live Working follows a few sessions at a time. Close another live Working page, or wait 30 seconds after closing one, then try again.");
					else respondRecovery(req, res, 503, "Live unavailable", "Recorded activity could not be read. Try again shortly.");
				}
			}
			return;
		}

		if (nativeRequest) {
			if (method !== "POST") { respondText(res, 405, "Native actions require an explicit POST request."); return; }
			req.resume(); // No request body or caller-supplied filesystem path is used.
			const origin = `http://127.0.0.1:${port}`;
			if (requestedIdentity !== identity || requestUrl.searchParams.get("instance") !== instance
				|| req.headers.host !== `127.0.0.1:${port}` || req.headers.origin !== origin
				|| req.headers["x-preview-action"] !== nativeActionKey
				|| (req.headers["sec-fetch-site"] && req.headers["sec-fetch-site"] !== "same-origin")
				|| (req.headers["sec-fetch-dest"] && req.headers["sec-fetch-dest"] !== "empty")) {
				respondText(res, 403, "Open file actions from a current, authenticated preview page."); return;
			}
			const id = requestUrl.pathname.slice(NATIVE_ACTION_PREFIX.length);
			const path = /^[a-f\d]{64}$/.test(id) && options.renderLocalDocument
				? retainedDocuments().map(doc => doc.documentLinks.get(id)).find(Boolean) : undefined;
			if (!path) { respondText(res, 404, "Path link is not available in retained previews."); return; }
			const action = requestUrl.searchParams.get("action");
			if (action !== "open" && action !== "reveal") { respondText(res, 400, "Unknown native file action."); return; }
			if (nativeActionBusy || Date.now() < nextNativeActionAt) { respondText(res, 429, "A file action was just requested. Please wait before trying again."); return; }
			nativeActionBusy = true;
			nextNativeActionAt = Date.now() + 600;
			try {
				const info = await stat(await realpath(path));
				if (!info.isFile() && !info.isDirectory()) { respondText(res, 415, "Only regular files and folders support native actions."); return; }
				if (closed || req.aborted || res.destroyed) return;
				if (!retainedDocuments().some(doc => doc.documentLinks.get(id) === path)) { respondText(res, 404, "Path link has expired."); return; }
				await nativePathAction(action, path, info.isDirectory() ? "directory" : "file");
				if (!closed && !res.destroyed) { res.writeHead(204, NON_HTML_SECURITY_HEADERS); res.end(); }
			} catch (error) {
				if (closed || res.destroyed) return;
				const status = ["ENOENT", "ENOTDIR"].includes(error?.code) ? 404 : ["EACCES", "EPERM"].includes(error?.code) ? 403
					: [501, 502, 504].includes(error?.statusCode) ? error.statusCode : 500;
				respondText(res, status, status === 404 ? "The linked path no longer exists." : status === 403 ? "The linked path is not accessible."
					: [501, 502, 504].includes(status) ? error.message : "Could not request the native file action.");
			} finally { nativeActionBusy = false; }
			return;
		}

		if (requestUrl.pathname === STATE_PATH) {
			prunePollingClients();
			const client = requestUrl.searchParams.get("client") ?? "";
			if (client && !/^[a-f\d]{32}$/.test(client)) {
				respondText(res, 400, "Invalid viewer id.");
				return;
			}
			if (releasingViewer) {
				req.resume(); // Discard any beacon body without retaining it.
				pollingClients.delete(client);
				res.writeHead(204, NON_HTML_SECURITY_HEADERS);
				res.end();
				return;
			}
			if (client && method === "GET") pollingClients.set(client, Date.now());
			res.writeHead(200, { ...NON_HTML_SECURITY_HEADERS, "Content-Type": "application/json; charset=utf-8" });
			res.end(method === "HEAD" ? undefined : JSON.stringify(getRevisionState()));
			return;
		}

		if (requestUrl.pathname === SHARE_PATH) {
			if (requestUrl.searchParams.get("view") === "repl") {
				const session = requestUrl.searchParams.get("session") ?? "";
				if (!options.repl || requestUrl.searchParams.get("instance") !== instance || (session && !/^pi-repl-[a-z]{1,16}$/.test(session))) {
					respondText(res, 404, "The REPL page is not available here."); return;
				}
				const transferableUrl = new URL(`http://127.0.0.1:${port}/`);
				transferableUrl.searchParams.set("token", token);
				transferableUrl.searchParams.set("view", "repl");
				if (session) transferableUrl.searchParams.set("session", session);
				transferableUrl.searchParams.set("instance", instance);
				transferableUrl.searchParams.set("identity", identity);
				res.writeHead(200, { ...NON_HTML_SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
				res.end(method === "HEAD" ? undefined : transferableUrl.href);
				return;
			}
			const requestedRevision = Number(requestUrl.searchParams.get("revision"));
			const working = requestUrl.searchParams.get("view") === "working";
			if (working && (requestUrl.searchParams.get("instance") !== instance || !documents.some(d => d.revision === requestedRevision && d.turnDetails))) {
				respondText(res, 404, "Working is not available for this response."); return;
			}
			const selectedRevision = Number.isInteger(requestedRevision)
				&& documents.some((document) => document.revision === requestedRevision)
				? requestedRevision
				: documents[documents.length - 1].revision;
			const transferableUrl = new URL(`http://127.0.0.1:${port}/`);
			transferableUrl.searchParams.set("token", token);
			transferableUrl.searchParams.set("revision", String(selectedRevision));
			if (working) {
				transferableUrl.searchParams.set("view", "working");
				transferableUrl.searchParams.set("instance", instance);
				transferableUrl.searchParams.set("identity", identity);
			}
			res.writeHead(200, {
				...NON_HTML_SECURITY_HEADERS,
				"Content-Type": "text/plain; charset=utf-8",
			});
			res.end(method === "HEAD" ? undefined : transferableUrl.href);
			return;
		}

		if (requestUrl.pathname === EVENTS_PATH) {
			if (method === "HEAD") {
				res.writeHead(405, NON_HTML_SECURITY_HEADERS);
				res.end();
				return;
			}
			res.writeHead(200, {
				...NON_HTML_SECURITY_HEADERS,
				"Content-Type": "text/event-stream; charset=utf-8",
				Connection: "keep-alive",
			});
			res.write(": connected\n\n");
			// Reconnect promptly after a restart on the same port.
			res.write("retry: 1500\n\n");
			// A verified handshake clears stale status even when this run and its
			// revisions are unchanged, so there would otherwise be no reload event.
			res.write(`event: connected\ndata: ${JSON.stringify({ identity })}\n\n`);
			eventClients.add(res);
			const removeClient = () => eventClients.delete(res);
			req.once("close", removeClient);
			res.once("close", removeClient);

			const clientLatestRevision = Number(requestUrl.searchParams.get("latest"));
			if (!Number.isInteger(clientLatestRevision) || clientLatestRevision !== documents[documents.length - 1].revision
				|| requestUrl.searchParams.get("instance") !== instance) {
				sendRevisionState(res);
			}
			return;
		}

		if (requestUrl.pathname.startsWith(DOCUMENT_PREFIX)) {
			const route = /^([a-f\d]{64})(?:\/([^/]+))?$/.exec(requestUrl.pathname.slice(DOCUMENT_PREFIX.length));
			const id = route?.[1];
			const path = route ? retainedDocuments().map(doc => doc.documentLinks.get(id)).find(Boolean) : undefined;
			let routeName;
			try { routeName = route?.[2] ? decodeURIComponent(route[2]) : undefined; } catch {}
			if (!path || !options.renderLocalDocument || (route?.[2] && routeName !== basename(path))) {
				respondText(res, 404, "Document link is not available in retained previews.");
				return;
			}
			try {
				const canonicalPath = await realpath(path);
				const extension = extname(canonicalPath).toLowerCase();
				const pdf = extension === ".pdf";
				const image = RESOURCE_CONTENT_TYPES.has(extension);
				const info = await stat(canonicalPath);
				const previewable = info.isFile() && (isBrowserWatchDocumentPath(canonicalPath) || pdf || image);
				const pathPage = requestUrl.searchParams.get("view") === "path" || !previewable;
				if (!info.isFile() && !info.isDirectory()) {
					respondText(res, 415, "Only regular files and folders can be linked.");
					return;
				}
				if (closed || req.aborted || res.destroyed) return;
				if (pdf && !pathPage) { await sendBrowserFile(req, res, canonicalPath, "application/pdf", NON_HTML_SECURITY_HEADERS); return; }
				if (method === "HEAD") {
					res.writeHead(200, { ...NON_HTML_SECURITY_HEADERS, "Content-Type": "text/html; charset=utf-8" });
					res.end();
					return;
				}
				const from = Number(requestUrl.searchParams.get("from"));
				const fromRevision = documents.some(doc => doc.revision === from) ? from : documents.at(-1).revision;
				const retainedKey = `${id}:${pathPage ? "path" : "preview"}`;
				const pendingKey = `${retainedKey}:${fromRevision}`;
				let pending = pendingDocuments.get(pendingKey);
				if (!pending) {
					if (pendingDocuments.size >= 4) {
						respondText(res, 503, "Several documents are rendering. Please try again shortly.");
						return;
					}
					const controller = new AbortController();
					const render = options.renderLocalDocument;
					const promise = (async () => {
						const kind = info.isDirectory() ? "directory" : "file";
						const page = pathPage
							? { html: buildLocalPathPage(path, kind), frameOrigin: undefined }
							: image
							? { html: buildImagePagePreview(canonicalPath), frameOrigin: undefined }
							: isHtmlPagePath(canonicalPath)
								? await htmlPage(canonicalPath, await readLinkedDocument(canonicalPath, controller.signal))
								: { html: await render(canonicalPath, controller.signal, fromRevision), frameOrigin: undefined };
						if (pathPage || image || isHtmlPagePath(canonicalPath)) {
							page.html = applyPreviewAppearance(page.html, documents.find(doc => doc.revision === fromRevision)?.html);
						}
						controller.signal.throwIfAborted();
						const nativeAction = pathPage ? { url: `${NATIVE_ACTION_PREFIX}${id}?identity=${identity}&instance=${instance}`, key: nativeActionKey, kind, previewable } : undefined;
						const document = { ...buildDocument(0, page.html, dirname(canonicalPath), undefined, fromRevision, path, nativeAction), frameOrigin: page.frameOrigin };
						linkedDocuments.delete(retainedKey);
						linkedDocuments.set(retainedKey, document);
						let bytes = [...linkedDocuments.values()].reduce((sum, doc) => sum + doc.byteSize, 0);
						while (linkedDocuments.size > historyLimit || (linkedDocuments.size > 1 && bytes > historyByteLimit)) {
							const oldest = linkedDocuments.keys().next().value;
							bytes -= linkedDocuments.get(oldest).byteSize;
							linkedDocuments.delete(oldest);
						}
						return document;
					})();
					pending = { promise, controller };
					pendingDocuments.set(pendingKey, pending);
					promise.then(() => pendingDocuments.delete(pendingKey), () => pendingDocuments.delete(pendingKey));
				}
				const document = await pending.promise;
				if (closed || req.aborted || res.destroyed) return;
				const nonce = randomBytes(18).toString("base64url");
				const title = escapeBrowserWatchHtmlText(`${basename(canonicalPath)} — ${options.titleSuffix || "Markdown Preview"}`);
				const returnUrl = `/?revision=${fromRevision}&identity=${identity}`;
				// Option/Alt+Left goes back a page, as Back does, when the page before this one in the
				// tab is from this preview's origin: the Navigation API lists only same-origin entries
				// (their URLs stay hidden under no-referrer). Otherwise, as in a new tab or without
				// that API, it follows the link to the source response.
				const back = `<nav class="pi-preview-document-nav" aria-label="Document navigation"><a href="${escapeBrowserWatchHtmlAttribute(returnUrl)}" title="Return to the response this was opened from (Option/Alt+Left goes back a page)">← Return to preview</a></nav><script>history.scrollRestoration='auto';addEventListener('keydown',e=>{if(e.defaultPrevented||e.isComposing||e.repeat||!e.altKey||e.ctrlKey||e.metaKey||e.shiftKey||e.key!=='ArrowLeft')return;const t=e.target;if(t instanceof Element&&t.closest('input,textarea,select,[contenteditable]:not([contenteditable="false"])'))return;e.preventDefault();const i=window.navigation?.currentEntry?.index;if(i>0){history.back();return;}document.querySelector('.pi-preview-document-nav a[href]')?.click();});</script>`;
				const html = document.html.replace(/<body([^>]*)>/i, match => match + back).replace(BASE_TAG_PATTERN, "")
					.replace(/<title\b[^>]*>[\s\S]*?<\/title>/i, () => `<title>${title}</title>`)
					.replace(/<script(?=[\s>])/gi, `<script nonce="${nonce}"`);
				res.writeHead(200, { ...getHtmlSecurityHeaders(nonce, document.frameOrigin), "Content-Type": "text/html; charset=utf-8" });
				res.end(html);
			} catch (error) {
				if (closed || req.aborted || res.destroyed) return;
				const status = ["ENOENT", "ENOTDIR"].includes(error?.code) ? 404 : ["EACCES", "EPERM"].includes(error?.code) ? 403
					: [413, 415].includes(error?.statusCode) ? error.statusCode : 500;
				respondText(res, status, status === 404 ? "Linked document was not found." : status === 403 ? "Linked document is not readable."
					: status === 413 || status === 415 ? error.message : "Could not render the linked document.");
			}
			return;
		}

		let resourcePath;
		let contentType;
		let replRoute;
		if (requestUrl.pathname.startsWith(ABSOLUTE_IMAGE_PREFIX)) {
			const imageId = requestUrl.pathname.slice(ABSOLUTE_IMAGE_PREFIX.length);
			let allowedImage;
			if (/^[a-f\d]{64}$/.test(imageId)) {
				const retained = retainedDocuments();
				for (let index = retained.length - 1; index >= 0; index--) {
					allowedImage = retained[index].absoluteImages.get(imageId);
					if (allowedImage) break;
				}
				if (!allowedImage) allowedImage = replRoute = replFileRoutes.get(imageId);
			}
			resourcePath = allowedImage ? await realpath(allowedImage.path).catch(() => undefined) : undefined;
			contentType = allowedImage?.contentType;
		} else {
			const requestedResourcePath = requestUrl.pathname.startsWith(RESOURCE_PREFIX)
				? requestUrl.pathname.slice(RESOURCE_PREFIX.length)
				: requestUrl.pathname.slice(1);
			resourcePath = await resolveBrowserWatchResource(resolvedResourceRoot, requestedResourcePath);
			contentType = resourcePath ? RESOURCE_CONTENT_TYPES.get(extname(resourcePath).toLowerCase()) : undefined;
		}
		if (!resourcePath) {
			respondText(res, 404, "Preview resource not found.");
			return;
		}
		if (!contentType) {
			respondText(res, 415, "Unsupported preview resource type.");
			return;
		}
		const resourceStat = await stat(resourcePath).catch(() => undefined);
		if (!resourceStat?.isFile()) {
			respondText(res, 404, "Preview resource not found.");
			return;
		}
		// A REPL file only as a card showed it: the same kind of file, in a version shown.
		if (replRoute && (replFileContentType(resourcePath) !== contentType || !replRoute.versions.includes(replFileVersion(resourceStat)))) {
			respondText(res, 404, "This file is no longer the file that was shown.");
			return;
		}
		if (req.aborted || res.destroyed || res.writableEnded) return;
		// Preserve useful filenames for Save image as / native media viewers,
		// while sharing bounded, abortable byte-range streaming with PDF links.
		await sendBrowserFile(req, res, resourcePath, contentType, {
			...COMMON_SECURITY_HEADERS,
			"Content-Security-Policy": "default-src 'none'; sandbox",
		});
	};

	const server = createServer((req, res) => {
		void handleRequest(req, res).catch((error) => {
			if (res.headersSent) {
				res.destroy(error instanceof Error ? error : undefined);
				return;
			}
			respondText(res, 500, "Preview watch server error.");
		});
	});

	await new Promise((resolvePromise, rejectPromise) => {
		const onError = (error) => {
			server.off("listening", onListening);
			rejectPromise(error);
		};
		const onListening = () => {
			server.off("error", onError);
			resolvePromise();
		};
		server.once("error", onError);
		server.once("listening", onListening);
		server.listen(fixedPort, "127.0.0.1");
	});

	const address = server.address();
	if (!address || typeof address === "string") {
		server.close();
		throw new Error("Failed to determine browser preview watch port.");
	}
	port = address.port;
	cookieName = `pi_markdown_preview_watch_${port}`;

	return {
		get url() {
			return `http://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`;
		},
		get revision() {
			return documents[documents.length - 1].revision;
		},
		get revisions() {
			return documents.map((document) => document.revision);
		},
		get historySize() {
			return documents.length;
		},
		get historyBytes() {
			return historyBytes;
		},
		/**
		 * Recently polling pages plus legacy SSE connections, not a durable count
		 * of open tabs. Polling leases expire after 5 s without a request; heavily
		 * throttled/suspended tabs may disappear until they check in again.
		 */
		get clientCount() {
			for (const client of eventClients) if (client.writableEnded || client.destroyed) eventClients.delete(client);
			prunePollingClients();
			return eventClients.size + pollingClients.size;
		},
		/** @param {string} html @param {{ appendToHistory?: boolean, turnDetails?: (signal: AbortSignal) => Promise<object>, responseKey?: string, pdfSource?: { text: string, isLatex?: boolean } }} [update] */
		updateDocument(html, { appendToHistory = true, turnDetails, responseKey, pdfSource } = {}) {
			if (closed) return documents[documents.length - 1].revision;
			revision += 1;
			const nextDocument = { ...withPdfSource(buildDocument(revision, html, lexicalResourceRoot, options.htmlFile), pdfSource), turnDetails, responseKey };
			if (appendToHistory && hasHistoryDocument) {
				documents.push(nextDocument);
			} else {
				documents[documents.length - 1] = nextDocument;
			}
			if (appendToHistory) hasHistoryDocument = true;
			pruneHistory();
			for (const client of eventClients) {
				if (client.writableEnded || client.destroyed) {
					eventClients.delete(client);
					continue;
				}
				sendRevisionState(client);
			}
			return revision;
		},
		async close() {
			if (closed) return;
			closed = true;
			const pending = [...pendingDocuments.values(), ...pendingTurns.values(), ...pendingPdfs.values()];
			for (const document of pending) document.controller.abort();
			linkedDocuments.clear();
			// Stopping the preview releases its live projection now, not at lease expiry.
			try { options.live?.close?.(); } catch { /* Closing must still finish. */ }
			try { options.repl?.close?.(); } catch { /* Closing must still finish. */ }
			if (htmlPageServerPromise) await (await htmlPageServerPromise.catch(() => undefined))?.close();
			for (const client of eventClients) {
				if (!client.writableEnded && !client.destroyed) {
					client.write("event: stopped\ndata: stopped\n\n");
					client.end();
				}
			}
			eventClients.clear();
			pollingClients.clear();
			await new Promise((resolvePromise) => {
				// Bun's close() discards its native server handle, making a later
				// closeAllConnections() a no-op. Force-close first there (which also
				// stops Bun's listener). Node must stop accepting before force-close.
				if (process.versions.bun) server.closeAllConnections?.();
				server.close(() => resolvePromise());
				server.closeAllConnections?.();
			});
			await Promise.allSettled(pending.map(document => document.promise));
		},
	};
}
