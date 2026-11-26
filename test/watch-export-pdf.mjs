import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createBrowserWatchServer, prepareBrowserWatchHtml } from "../shared/browser-watch-server.js";

const shell = "<!doctype html><html><head></head><body><article id=\"preview-root\"><p>Response</p></article></body></html>";
const pdfBytes = "%PDF-1.4\n%%EOF\n";
const offersPdf = html => /<button data-watch-control="export-pdf"/.test(html);
const pdfUrlOf = html => html.match(/data-pdf-url="([^"]*)"/)?.[1].replace(/&amp;/g, "&");
const login = async url => { const response = await fetch(url); return { html: await response.text(), headers: { cookie: response.headers.get("set-cookie").split(";")[0] } }; };
const gate = () => { let open; const opened = new Promise(resolve => { open = resolve; }); return { opened, open }; };
const MERMAID = "Mermaid CLI (mmdc) not found; Mermaid blocks are kept as code in PDF. Install @mermaid-js/mermaid-cli or set MERMAID_CLI_PATH.";

test("Export PDF: offered on a rendered preview whose host can typeset it", () => {
	const url = "/__pi_markdown_preview_pdf__/2?identity=i&instance=n";
	const preview = prepareBrowserWatchHtml(shell, { revision: 2, revisions: [1, 2], sourceLabel: "notes.md", pdfUrl: url });
	assert.match(preview, /data-watch-control="export-pdf" type="button" data-export-name="notes\.md" data-pdf-url="\/__pi_markdown_preview_pdf__\/2\?identity=i&amp;instance=n"/);
	assert.match(preview, /data-watch-control="export-note" role="status" hidden/);
	assert.equal(offersPdf(prepareBrowserWatchHtml(shell, { revision: 2, revisions: [1, 2] })), false, "No host PDF, no button.");
	for (const [name, navigation] of [
		["waiting", { revision: 1, revisions: [1], isWaiting: true }],
		["Working", { revision: 1, revisions: [1], view: "working", turnDetailsUrl: "/turn", identity: "i", instance: "n" }],
		["not exportable", { revision: 1, revisions: [1], exportable: false }],
	]) assert.equal(offersPdf(prepareBrowserWatchHtml(shell, { ...navigation, pdfUrl: url })), false, name);
});

test("Export PDF: the host makes the revision's PDF only when asked, once at a time, and its reasons reach the page", async t => {
	const root = await mkdtemp(join(tmpdir(), "preview-export-pdf-"));
	const servers = [];
	t.after(async () => { for (const server of servers) await server.close(); await rm(root, { recursive: true, force: true }); });
	const made = join(root, "made.pdf");
	await writeFile(made, pdfBytes);
	let calls = 0;
	const release = gate();
	const server = await createBrowserWatchServer(shell, root, { sourceLabel: "notes.md", initialPdf: async signal => {
		calls += 1;
		await release.opened;
		signal.throwIfAborted();
		return { path: made, warnings: [MERMAID] };
	} });
	servers.push(server);
	assert.equal(calls, 0, "Nothing is typeset until the page asks.");
	const { html, headers } = await login(server.url);
	assert.equal(offersPdf(html), true);
	const url = new URL(pdfUrlOf(html), server.url);
	assert.match(url.pathname, /^\/__pi_markdown_preview_pdf__\/1$/);

	assert.equal((await fetch(url)).status, 403, "Only the preview's own browser.");
	assert.equal((await fetch(url, { method: "HEAD", headers })).status, 200);
	assert.equal(calls, 0, "HEAD typesets nothing.");

	// Two requests for the same revision share one run.
	const both = [fetch(url, { headers }), fetch(url, { headers })];
	await new Promise(resolve => setTimeout(resolve, 100));
	release.open();
	for (const response of await Promise.all(both)) {
		assert.equal(response.status, 200);
		assert.equal(response.headers.get("content-type"), "application/pdf");
		assert.equal(response.headers.get("cache-control"), "no-store");
		assert.equal(decodeURIComponent(response.headers.get("x-preview-warning")), MERMAID);
		assert.equal(await response.text(), pdfBytes);
	}
	assert.equal(calls, 1);

	const other = new URL(url);
	other.searchParams.set("instance", "0000000000000000");
	assert.match(await (await fetch(other, { headers })).text(), /restarted/);
	other.searchParams.set("identity", "x");
	assert.equal((await fetch(other, { headers })).status, 409);
	assert.equal((await fetch(new URL("/__pi_markdown_preview_pdf__/9?" + url.searchParams, server.url), { headers })).status, 404);

	// A revision without a PDF from the host offers none; one the host can't make says why.
	server.updateDocument(shell, { appendToHistory: true });
	const second = await (await fetch(new URL("/?revision=2", server.url), { headers })).text();
	assert.equal(offersPdf(second), false);
	const secondUrl = new URL(`/__pi_markdown_preview_pdf__/2?${url.searchParams}`, server.url);
	assert.match(await (await fetch(secondUrl, { headers })).text(), /isn't available/);
	server.updateDocument(shell, { appendToHistory: true, pdf: async () => { throw new Error("xelatex was not found. Install TeX Live."); } });
	const failed = await fetch(new URL(`/__pi_markdown_preview_pdf__/3?${url.searchParams}`, server.url), { headers });
	assert.equal(failed.status, 500);
	assert.equal(await failed.text(), "The PDF could not be made: xelatex was not found. Install TeX Live.");

	// A watched HTML file is shown as itself: no PDF either.
	const page = join(root, "page.html");
	await writeFile(page, "<!doctype html><p>Page</p>");
	const htmlServer = await createBrowserWatchServer("<!doctype html><p>Page</p>", root, { htmlFile: page, initialPdf: async () => ({ path: made }) });
	servers.push(htmlServer);
	const htmlLogin = await login(htmlServer.url);
	assert.equal(offersPdf(htmlLogin.html), false);
});

test("Export PDF: runs are bounded, and stop when their revision is dropped or the preview closes", async t => {
	const root = await mkdtemp(join(tmpdir(), "preview-export-pdf-bounds-"));
	let server;
	t.after(async () => { await server?.close(); await rm(root, { recursive: true, force: true }); });
	const signals = [];
	const waitForAbort = async signal => {
		signals.push(signal);
		await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
	};
	server = await createBrowserWatchServer(shell, root, { historyLimit: 3, initialPdf: waitForAbort });
	server.updateDocument(shell, { appendToHistory: true, pdf: waitForAbort });
	server.updateDocument(shell, { appendToHistory: true, pdf: waitForAbort });
	const { html, headers } = await login(server.url);
	const query = new URL(pdfUrlOf(html), server.url).searchParams;
	const pdf = revision => fetch(new URL(`/__pi_markdown_preview_pdf__/${revision}?${query}`, server.url), { headers });
	const first = pdf(1), second = pdf(2);
	while (signals.length < 2) await new Promise(resolve => setTimeout(resolve, 20));
	const busy = await pdf(3);
	assert.equal(busy.status, 503);
	assert.match(await busy.text(), /Try again shortly/);

	// Revision 1 leaves the history: its run stops and the page hears it's gone.
	server.updateDocument(shell, { appendToHistory: true });
	assert.equal(signals[0].aborted, true);
	const dropped = await first;
	assert.equal(dropped.status, 404);
	assert.match(await dropped.text(), /no longer kept/);

	await server.close();
	assert.equal(signals[1].aborted, true, "Closing stops what's still running.");
	await second.catch(() => {});
	server = undefined;
});

const browserPath = process.env.PUPPETEER_EXECUTABLE_PATH;
test("Export PDF: the menu saves the PDF named after the source and shows the host's notes", {
	skip: !browserPath && "set PUPPETEER_EXECUTABLE_PATH to a dedicated test browser", timeout: 60_000,
}, async t => {
	const root = await mkdtemp(join(tmpdir(), "preview-export-pdf-page-"));
	let browser, server;
	t.after(async () => { await browser?.close(); await server?.close(); await rm(root, { recursive: true, force: true }); });
	const made = join(root, "made.pdf");
	await writeFile(made, pdfBytes);
	server = await createBrowserWatchServer(shell, root, { sourceLabel: "report.md", initialPdf: async () => ({ path: made, warnings: [MERMAID] }) });
	const { default: puppeteer } = await import("puppeteer-core");
	browser = await puppeteer.launch({ executablePath: browserPath, headless: true, userDataDir: join(root, "browser") });
	const page = await browser.newPage();
	const errors = [];
	page.on("pageerror", error => errors.push(String(error)));
	await page.goto(server.url, { waitUntil: "domcontentloaded" });
	const stubDownloads = () => page.evaluate(() => {
		window.__downloads = [];
		HTMLAnchorElement.prototype.click = function () { if (this.download) window.__downloads.push({ name: this.download, href: this.href }); };
	});
	const openMenu = async () => { if (await page.$eval('[data-watch-control="controls"]', panel => panel.hidden)) await page.click('[data-watch-control="toggle"]'); };
	const note = () => page.$eval('[data-watch-control="export-note"]', element => element.hidden ? "" : element.textContent);
	await stubDownloads();
	await openMenu();
	await page.click('[data-watch-control="export-pdf"]');
	await page.waitForFunction(() => document.querySelector('[data-watch-control="export-pdf"]').textContent === "Exported");
	const downloads = await page.evaluate(() => window.__downloads);
	assert.equal(downloads.length, 1);
	assert.equal(downloads[0].name, "report.pdf");
	assert.match(downloads[0].href, /^blob:/);
	assert.equal(await note(), MERMAID, "The host's warning is shown.");
	await page.waitForFunction(() => document.querySelector('[data-watch-control="export-pdf"]').textContent === "Export PDF");

	// A newer response arriving while the PDF is made is followed once it's saved.
	const release = gate();
	await Promise.all([page.waitForNavigation(), Promise.resolve().then(() => server.updateDocument(shell.replace("Response", "Newer response"), { appendToHistory: true, pdf: async () => { await release.opened; return { path: made }; } }))]);
	await stubDownloads();
	await page.evaluate(() => { window.__stayed = true; });
	await openMenu();
	await page.click('[data-watch-control="export-pdf"]');
	assert.equal(await page.$eval('[data-watch-control="export-pdf"]', button => button.textContent), "Making PDF…");
	server.updateDocument(shell.replace("Response", "Failing response"), { appendToHistory: true, pdf: async () => { throw new Error("xelatex was not found. Install TeX Live."); } });
	await new Promise(resolve => setTimeout(resolve, 1500));
	assert.equal(await page.evaluate(() => window.__stayed), true, "Still making the PDF, the page stays.");
	await Promise.all([page.waitForNavigation(), Promise.resolve(release.open())]);
	assert.match(await page.$eval("#preview-root", root => root.textContent), /Failing response/);

	// The host's reason for not making one is shown.
	await openMenu();
	await page.click('[data-watch-control="export-pdf"]');
	await page.waitForFunction(() => document.querySelector('[data-watch-control="export-pdf"]').textContent === "Export failed");
	assert.equal(await note(), "The PDF could not be made: xelatex was not found. Install TeX Live.");
	assert.deepEqual(errors, []);
});
