import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createBrowserWatchServer, prepareBrowserWatchHtml } from "../shared/browser-watch-server.js";
import { createLiveTurnProjector } from "../shared/turn-details.js";

const shell = "<!doctype html><html><head></head><body><article id=\"preview-root\"><p>Response</p></article></body></html>";
const shown = text => shell.replace("Response", text);
const pdfBytes = "%PDF-1.4\n%%EOF\n";
const offersPdf = html => /<button data-watch-control="export-pdf"/.test(html);
const pdfUrlOf = html => html.match(/data-pdf-url="([^"]*)"/)?.[1].replace(/&amp;/g, "&");
const login = async url => { const response = await fetch(url); return { html: await response.text(), headers: { cookie: response.headers.get("set-cookie").split(";")[0] } }; };
const gate = () => { let open; const opened = new Promise(resolve => { open = resolve; }); return { opened, open }; };
const MERMAID = "Mermaid CLI (mmdc) not found; Mermaid blocks are kept as code in PDF. Install @mermaid-js/mermaid-cli or set MERMAID_CLI_PATH.";
const NO_LATEX = "xelatex was not found. Install TeX Live.";

/**
 * A host renderer driven by the source's text: "warn" adds a warning, "fail" fails, and a
 * source naming a gate waits for it. Each call's source is recorded.
 */
const fakeRenderer = (made, gates = {}) => {
	const sources = [];
	const renderPdf = async (source, signal) => {
		sources.push(source);
		const waiting = Object.keys(gates).find(name => source.text.includes(name));
		if (waiting) await Promise.race([gates[waiting].opened, new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))]);
		signal.throwIfAborted();
		if (source.text.includes("fail")) throw new Error(NO_LATEX);
		return { path: made, warnings: source.text.includes("warn") ? [MERMAID] : [] };
	};
	return { sources, renderPdf };
};

test("Export PDF: offered on a rendered preview whose host can typeset it, named for downloads", () => {
	const url = "/__pi_markdown_preview_pdf__/2?identity=i&instance=n";
	const preview = prepareBrowserWatchHtml(shell, { revision: 2, revisions: [1, 2], sourceLabel: "notes.md", pdfUrl: url });
	assert.match(preview, /data-watch-control="export-pdf" type="button" data-export-name="notes\.md" data-pdf-url="\/__pi_markdown_preview_pdf__\/2\?identity=i&amp;instance=n"/);
	assert.match(preview, /data-watch-control="export-note" role="status" hidden/);
	// Names are inserted as written, "$" and all.
	const named = prepareBrowserWatchHtml(shell, { revision: 2, revisions: [1, 2], sourceLabel: "Budget $$ $& notes", exportName: "Fixing <the> build $$ $&", pdfUrl: url });
	assert.ok(named.includes('data-watch-control="export-html" type="button" data-export-name="Fixing &lt;the&gt; build $$ $&amp;"'));
	assert.ok(named.includes('data-watch-control="export-pdf" type="button" data-export-name="Fixing &lt;the&gt; build $$ $&amp;"'));
	assert.match(named, /<title>Budget \$\$ \$&amp; notes/);
	assert.equal(offersPdf(prepareBrowserWatchHtml(shell, { revision: 2, revisions: [1, 2] })), false, "No host PDF, no button.");
	for (const [name, navigation] of [
		["waiting", { revision: 1, revisions: [1], isWaiting: true }],
		["Working", { revision: 1, revisions: [1], view: "working", turnDetailsUrl: "/turn", identity: "i", instance: "n" }],
		["not exportable", { revision: 1, revisions: [1], exportable: false }],
	]) assert.equal(offersPdf(prepareBrowserWatchHtml(shell, { ...navigation, pdfUrl: url })), false, name);
});

test("Export PDF: the host typesets the revision's own source only when asked, once at a time, and its reasons reach the page", async t => {
	const root = await mkdtemp(join(tmpdir(), "preview-export-pdf-"));
	const servers = [];
	t.after(async () => { for (const server of servers) await server.close(); await rm(root, { recursive: true, force: true }); });
	const made = join(root, "made.pdf");
	await writeFile(made, pdfBytes);
	const release = gate();
	const host = fakeRenderer(made, { first: release });
	const initialSource = { text: "first warn" };
	const server = await createBrowserWatchServer(shown("One"), root, { sourceLabel: "notes.md", renderPdf: host.renderPdf, initialPdfSource: initialSource });
	servers.push(server);
	// What the server keeps is what it was given, whatever the caller does with its object after.
	initialSource.text = "changed later";
	const { html, headers } = await login(server.url);
	assert.equal(offersPdf(html), true);
	const url = new URL(pdfUrlOf(html), server.url);
	assert.match(url.pathname, /^\/__pi_markdown_preview_pdf__\/1$/);

	assert.equal((await fetch(url)).status, 403, "Only the preview's own browser.");
	assert.equal((await fetch(url, { method: "HEAD", headers })).status, 200);
	assert.equal(host.sources.length, 0, "Nothing is typeset until the page asks; HEAD doesn't.");

	// Two requests for the same revision share one run; one giving up doesn't stop it for the other.
	const leaving = new AbortController();
	const left = fetch(url, { headers, signal: leaving.signal }).catch(() => "left");
	const staying = fetch(url, { headers });
	await new Promise(resolve => setTimeout(resolve, 100));
	leaving.abort();
	assert.equal(await left, "left");
	release.open();
	const response = await staying;
	assert.equal(response.status, 200);
	assert.equal(response.headers.get("content-type"), "application/pdf");
	assert.equal(response.headers.get("cache-control"), "no-store");
	assert.equal(decodeURIComponent(response.headers.get("x-preview-warning")), MERMAID);
	assert.equal(await response.text(), pdfBytes);
	// The server keeps its own copy of each source.
	assert.deepEqual(host.sources, [{ text: "first warn", isLatex: false }]);

	const other = new URL(url);
	other.searchParams.set("instance", "0000000000000000");
	assert.match(await (await fetch(other, { headers })).text(), /restarted/);
	other.searchParams.set("identity", "x");
	assert.equal((await fetch(other, { headers })).status, 409);
	assert.equal((await fetch(new URL("/__pi_markdown_preview_pdf__/9?" + url.searchParams, server.url), { headers })).status, 404);

	// Each revision is typeset from its own source; one without a source offers no PDF.
	const pdf = revision => fetch(new URL(`/__pi_markdown_preview_pdf__/${revision}?${url.searchParams}`, server.url), { headers });
	server.updateDocument(shown("Two"), { appendToHistory: true });
	assert.equal(offersPdf(await (await fetch(new URL("/?revision=2", server.url), { headers })).text()), false);
	assert.match(await (await pdf(2)).text(), /isn't available/);
	server.updateDocument(shown("Three"), { appendToHistory: true, pdfSource: { text: "third", isLatex: true } });
	server.updateDocument(shown("Three, revised"), { appendToHistory: false, pdfSource: { text: "third revised fail" } });
	assert.equal((await pdf(3)).status, 404, "A revision replaced in place is gone.");
	const failed = await pdf(4);
	assert.equal(failed.status, 500);
	assert.equal(await failed.text(), `The PDF could not be made: ${NO_LATEX}`);
	assert.equal((await pdf(1)).status, 200);
	assert.deepEqual(host.sources.slice(1), [{ text: "third revised fail", isLatex: false }, { text: "first warn", isLatex: false }]);

	// A watched HTML file is shown as itself: no PDF either.
	const htmlFile = join(root, "page.html");
	await writeFile(htmlFile, "<!doctype html><p>Page</p>");
	const htmlServer = await createBrowserWatchServer("<!doctype html><p>Page</p>", root, { htmlFile, renderPdf: host.renderPdf, initialPdfSource: { text: "page" } });
	servers.push(htmlServer);
	assert.equal(offersPdf((await login(htmlServer.url)).html), false);
});

test("Export PDF: sources count against the history's size, and runs are bounded and stop with their revision or the preview", async t => {
	const root = await mkdtemp(join(tmpdir(), "preview-export-pdf-bounds-"));
	let server, sized;
	t.after(async () => { await sized?.close(); await server?.close(); await rm(root, { recursive: true, force: true }); });

	// A large source behind a small page still fills the history.
	sized = await createBrowserWatchServer(shown("One"), root, { historyByteLimit: 64 * 1024, renderPdf: async () => ({ path: "" }), initialPdfSource: { text: "x".repeat(40 * 1024) } });
	sized.updateDocument(shown("Two"), { appendToHistory: true, pdfSource: { text: "y".repeat(40 * 1024) } });
	const sizedLogin = await login(sized.url);
	assert.match(sizedLogin.html, /data-watch-control="count"[^>]*>1\/1</, "The first revision's source made room for the second.");

	const signals = [];
	const waitForAbort = async (_source, signal) => {
		signals.push(signal);
		await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
	};
	server = await createBrowserWatchServer(shown("One"), root, { historyLimit: 3, renderPdf: waitForAbort, initialPdfSource: { text: "1" } });
	server.updateDocument(shown("Two"), { appendToHistory: true, pdfSource: { text: "2" } });
	server.updateDocument(shown("Three"), { appendToHistory: true, pdfSource: { text: "3" } });
	const { html, headers } = await login(server.url);
	const query = new URL(pdfUrlOf(html), server.url).searchParams;
	const pdf = revision => fetch(new URL(`/__pi_markdown_preview_pdf__/${revision}?${query}`, server.url), { headers });
	const first = pdf(1), second = pdf(2);
	while (signals.length < 2) await new Promise(resolve => setTimeout(resolve, 20));
	const busy = await pdf(3);
	assert.equal(busy.status, 503);
	assert.match(await busy.text(), /Try again shortly/);

	// Revision 1 leaves the history: its run stops and the page hears it's gone.
	server.updateDocument(shown("Four"), { appendToHistory: true });
	assert.equal(signals[0].aborted, true);
	const dropped = await first;
	assert.equal(dropped.status, 404);
	assert.match(await dropped.text(), /no longer kept/);

	// Closing stops what's running, and nothing starts once it has begun.
	const closing = server.close();
	assert.equal(signals[1].aborted, true);
	await closing;
	await second.catch(() => {});
	server = undefined;
});

const browserPath = process.env.PUPPETEER_EXECUTABLE_PATH;
const launch = async root => {
	const { default: puppeteer } = await import("puppeteer-core");
	return puppeteer.launch({ executablePath: browserPath, headless: true, userDataDir: join(root, "browser") });
};
const pageHelpers = page => ({
	stubDownloads: () => page.evaluate(() => {
		window.__downloads = [];
		HTMLAnchorElement.prototype.click = function () { if (this.download) window.__downloads.push({ name: this.download, href: this.href }); };
	}),
	openMenu: async () => { if (await page.$eval('[data-watch-control="controls"]', panel => panel.hidden)) await page.click('[data-watch-control="toggle"]'); },
	note: () => page.$eval('[data-watch-control="export-note"]', element => element.hidden ? "" : element.textContent),
	label: control => page.$eval(`[data-watch-control="${control}"]`, button => button.textContent),
	settled: control => page.waitForFunction(name => /Exported|failed/.test(document.querySelector(`[data-watch-control="${name}"]`).textContent), {}, control),
});

test("Export PDF: the menu saves the PDF named after the source and keeps the host's note readable", {
	skip: !browserPath && "set PUPPETEER_EXECUTABLE_PATH to a dedicated test browser", timeout: 60_000,
}, async t => {
	const root = await mkdtemp(join(tmpdir(), "preview-export-pdf-page-"));
	let browser, server;
	t.after(async () => { await browser?.close(); await server?.close(); await rm(root, { recursive: true, force: true }); });
	const made = join(root, "made.pdf");
	await writeFile(made, pdfBytes);
	const slow = gate(), later = gate();
	const host = fakeRenderer(made, { slow, later });
	server = await createBrowserWatchServer(shell, root, { sourceLabel: "report.md", renderPdf: host.renderPdf, initialPdfSource: { text: "warn" } });
	browser = await launch(root);
	const page = await browser.newPage();
	const errors = [];
	page.on("pageerror", error => errors.push(String(error)));
	await page.goto(server.url, { waitUntil: "domcontentloaded" });
	const { stubDownloads, openMenu, note, label, settled } = pageHelpers(page);
	await stubDownloads();
	await openMenu();
	await page.click('[data-watch-control="export-pdf"]');
	await settled("export-pdf");
	assert.equal(await label("export-pdf"), "Exported");
	const downloads = await page.evaluate(() => window.__downloads);
	assert.equal(downloads.length, 1);
	assert.equal(downloads[0].name, "report.pdf");
	assert.match(downloads[0].href, /^blob:/);
	assert.equal(await note(), MERMAID, "The host's warning is shown.");
	// Another export with nothing to say leaves it.
	await page.evaluate(() => { window.__mermaidDone = true; });
	await page.click('[data-watch-control="export-html"]');
	await settled("export-html");
	assert.equal(await note(), MERMAID);

	// While a note is shown, a newer response shows as New instead of replacing the page.
	await page.evaluate(() => { window.__stayed = true; });
	server.updateDocument(shown("Newer"), { appendToHistory: true, pdfSource: { text: "slow" } });
	await page.waitForFunction(() => !document.querySelector('[data-watch-control="new"]').hidden);
	assert.equal(await page.evaluate(() => window.__stayed), true);
	await Promise.all([page.waitForNavigation(), page.click('[data-watch-control="latest"]')]);

	// A newer response arriving while the PDF is made is followed once it's saved.
	await stubDownloads();
	await page.evaluate(() => { window.__stayed = true; });
	await openMenu();
	await page.click('[data-watch-control="export-pdf"]');
	assert.equal(await label("export-pdf"), "Making PDF…");
	server.updateDocument(shown("Failing"), { appendToHistory: true, pdfSource: { text: "fail" } });
	await new Promise(resolve => setTimeout(resolve, 1500));
	assert.equal(await page.evaluate(() => window.__stayed), true, "Still making the PDF, the page stays.");
	await Promise.all([page.waitForNavigation(), Promise.resolve(slow.open())]);
	assert.match(await page.$eval("#preview-root", root => root.textContent), /Failing/);

	// The host's reason for not making one is shown, and kept while a newer response arrives.
	await stubDownloads();
	await openMenu();
	await page.click('[data-watch-control="export-pdf"]');
	await settled("export-pdf");
	assert.equal(await label("export-pdf"), "Export failed");
	assert.equal(await note(), `The PDF could not be made: ${NO_LATEX}`);
	await page.evaluate(() => { window.__stayed = true; });
	server.updateDocument(shown("Newest"), { appendToHistory: true, pdfSource: { text: "later warn" } });
	await page.waitForFunction(() => !document.querySelector('[data-watch-control="new"]').hidden);
	assert.equal(await page.evaluate(() => window.__stayed), true);
	assert.equal(await note(), `The PDF could not be made: ${NO_LATEX}`);
	// Closing the menu dismisses the note, and the page follows again, with the menu closed.
	await Promise.all([page.waitForNavigation(), page.keyboard.press("Escape")]);
	assert.match(await page.$eval("#preview-root", root => root.textContent), /Newest/);
	assert.equal(await page.$eval('[data-watch-control="controls"]', panel => panel.hidden), true);

	// A note for a menu already closed isn't being read: it doesn't keep the page.
	await stubDownloads();
	await openMenu();
	await page.click('[data-watch-control="export-pdf"]');
	await page.keyboard.press("Escape");
	later.open();
	await settled("export-pdf");
	assert.equal(await page.$eval('[data-watch-control="export-note"]', element => element.textContent), MERMAID);
	await Promise.all([page.waitForNavigation(), Promise.resolve().then(() => server.updateDocument(shown("After"), { appendToHistory: true }))]);
	assert.match(await page.$eval("#preview-root", root => root.textContent), /After/);
	assert.deepEqual(errors, []);
});

test("Export PDF: Follow activity waits for an export, and its note, before switching to a turn that starts", {
	skip: !browserPath && "set PUPPETEER_EXECUTABLE_PATH to a dedicated test browser", timeout: 60_000,
}, async t => {
	const root = await mkdtemp(join(tmpdir(), "preview-export-pdf-follow-"));
	let browser, server;
	t.after(async () => { await browser?.close(); await server?.close(); await rm(root, { recursive: true, force: true }); });
	const made = join(root, "made.pdf");
	await writeFile(made, pdfBytes);
	const slow = gate();
	const host = fakeRenderer(made, { slow });
	const live = createLiveTurnProjector();
	server = await createBrowserWatchServer(shown("Answer"), root, {
		live: { current: async () => live.current(), snapshot: async anchor => live.snapshot(anchor) },
		renderPdf: host.renderPdf, initialPdfSource: { text: "slow warn" },
	});
	browser = await launch(root);
	const page = await browser.newPage();
	await page.goto(server.url, { waitUntil: "domcontentloaded" });
	const { stubDownloads, openMenu } = pageHelpers(page);
	await page.$eval('[data-watch-control="follow-activity"]', button => button.click());
	await stubDownloads();
	await openMenu();
	await page.click('[data-watch-control="export-pdf"]');
	live.push({ type: "user", uuid: "p1", message: { role: "user", content: "Next" } }, Date.now());
	await new Promise(resolve => setTimeout(resolve, 4500));
	assert.equal(new URL(page.url()).pathname, "/", "The export keeps the page.");
	slow.open();
	await page.waitForFunction(() => document.querySelector('[data-watch-control="export-pdf"]').textContent === "Exported");
	await new Promise(resolve => setTimeout(resolve, 3000));
	assert.equal(new URL(page.url()).pathname, "/", "So does its note, until read.");
	await Promise.all([page.waitForNavigation({ timeout: 15_000 }), page.click('[data-watch-control="toggle"]')]);
	assert.match(page.url(), /\/__pi_markdown_preview_live__\/p1\?/);
});
