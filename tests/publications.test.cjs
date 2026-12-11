const test = require("node:test");
const assert = require("node:assert/strict");
const { createRuntime } = require("../scripts/runtime.cjs");

const settings = (extra = {}) => ({
  recentLimit: 5, archiveLimit: 100, pubmedQueries: [], orcidProfiles: [],
  crossrefQueries: [], crossrefDois: [], fallbackPublications: [], ...extra,
});
const record = (extra = {}) => ({
  title: "Saved article", doi: "10.1234/saved", provider: "PubMed", authors: ["Park SK"],
  pubdate: "2026 Aug 25", sortDate: "2026/08/25 00:00", ...extra,
});
const response = (data) => ({ ok: true, json: async () => data });
const fail = async () => { throw new Error("Simulated outage"); };
const pubmedXml = (status) => `<PubmedArticleSet><PubmedArticle>
  <MedlineCitation><PMID>12345</PMID></MedlineCitation>
  <PubmedData><PublicationStatus>${status}</PublicationStatus></PubmedData>
</PubmedArticle></PubmedArticleSet>`;

test("PubMed XML distinguishes ahead-of-print from published and unknown states", () => {
  const { api } = createRuntime();
  assert.equal(api.pubmedPublicationStatuses(pubmedXml("aheadofprint")).get("12345"), "online-first");
  for (const status of ["epublish", "ppublish"]) {
    assert.equal(api.pubmedPublicationStatuses(pubmedXml(status)).get("12345"), "published");
  }
  assert.equal(api.pubmedPublicationStatuses(pubmedXml("received")).size, 0);
  assert.throws(() => api.pubmedPublicationStatuses("<html>Error</html>"), /Invalid PubMed/);
});

test("electronic dates clarify year-only records without changing another issue year", () => {
  const { api } = createRuntime();
  const article = { uid: "12345", title: "Paper", pubstatus: "10", pubdate: "2026", epubdate: "2026 Oct 17" };
  assert.equal(api.normalizePubmedPublication(article).pubdate, "2026 Oct 17");
  assert.equal(api.normalizePubmedPublication(article).status, "");
  assert.equal(api.normalizePubmedPublication({ ...article, pubdate: "2026 Mar", epubdate: "2025 Nov 4" }).pubdate, "2026 Mar");
  const result = api.mergePublications([
    record({ pubdate: "2026" }), record({ pubdate: "2026 Aug 25" }),
  ]);
  assert.equal(result[0].pubdate, "2026 Aug 25");
});

test("PubMed status enrichment keeps records when XML is unavailable", async () => {
  for (const xmlFails of [false, true]) {
    const { api } = createRuntime("index.html", { fetch: async (url) => {
      if (url.includes("esearch")) return response({ esearchresult: { idlist: ["12345"] } });
      if (url.includes("esummary")) return response({ result: { uids: ["12345"], "12345": { uid: "12345", title: "Paper" } } });
      if (xmlFails) throw new Error("XML outage");
      return { ok: true, text: async () => pubmedXml("aheadofprint") };
    } });
    const result = await api.fetchPubmedPublications(settings({ pubmedQueries: [{ term: "Park[Author]" }] }));
    assert.equal(result.length, 1);
    assert.equal(result[0].status, xmlFails ? "" : "online-first");
    assert.equal(result.failedRequests, xmlFails ? 1 : 0);
  }
});

test("published status clears an older in-press label and survives offline recovery", () => {
  const { api } = createRuntime();
  const ahead = record({ status: "online-first" });
  const published = record({ status: "published" });
  for (const records of [[ahead, published], [published, ahead]]) {
    assert.equal(api.mergePublications(records)[0].status, "published");
  }
  const config = settings({ fallbackPublications: [ahead] });
  const cache = { settingsKey: api.publicationSettingsKey(config), records: [published] };
  const restored = api.savedPublicationSnapshot(config, cache).records[0];
  assert.equal(restored.status, "published");
  assert.equal(api.publicationStatusHtml(restored), "");
  assert.equal(api.mergePublications([ahead, record({ provider: "Crossref" })])[0].status, "online-first");
  assert.equal(api.normalizeSavedPublication(record({ status: "submitted" })).status, "");
});

test("online-only Crossref metadata does not imply an in-press article", () => {
  const { api } = createRuntime();
  const article = api.normalizeCrossrefPublication({ DOI: "10.1234/test", title: ["Paper"], "published-online": { "date-parts": [[2026, 10, 1]] } });
  assert.equal(api.publicationStatusHtml(article), "");
});

test("both languages show verified status in recent and complete views", () => {
  for (const page of ["index.html", "social-pharmacy/index.html"]) {
    const { api, document } = createRuntime(page);
    const list = document.querySelector("[data-publication-list]");
    const expected = page === "index.html" ? "Online ahead of print" : "온라인 선공개";
    for (const render of [api.renderPublicationCard, api.renderPublicationArchiveItem]) {
      list.innerHTML = render(record({ status: "online-first" }));
      assert.equal(list.querySelector(".publication-stage").textContent, expected);
      list.innerHTML = render(record({ status: "published" }));
      assert.equal(list.querySelector(".publication-stage"), null);
    }
    assert.equal(api.publicationYear({}), "Undated");
    assert.equal(api.publicationYear({ status: "in-press", pubdate: "2026" }), "In press");
    assert.equal(api.mergePublications([record(), record({ doi: "10.1234/accepted", status: "in-press", sortDate: "", pubdate: "" })])[0].status, "in-press");
  }
});

test("dates sort consistently across ISO, PubMed and partial formats", () => {
  const { api } = createRuntime();
  for (const value of ["2026/08/25 00:00", "2026-08-25", "2026-8-25", "2026 Aug 25"]) {
    assert.equal(api.sortDateValue(value), Date.UTC(2026, 7, 25));
    assert.equal(api.publicationDateInfo(value).precision, 3);
  }
  assert.equal(api.publicationDateInfo("2026-8").precision, 2);
  assert.equal(api.publicationDateInfo("2026").precision, 1);
  assert.equal(api.sortDateValue("2026-02-31"), 0);
  assert.equal(api.sortDateValue("In press"), 0);
});

test("Crossref month-only dates do not replace exact PubMed dates", () => {
  const { api } = createRuntime();
  const result = api.mergePublications([
    record(), record({ title: "Earlier article", doi: "10.1234/earlier", sortDate: "2026/08/04 00:00" }),
    record({ provider: "Crossref", sortDate: "2026-8", pubdate: "2026-8" }),
  ]);
  assert.equal(result.length, 2);
  assert.equal(result[0].title, "Saved article");
  assert.equal(result[0].sortDate, "2026/08/25 00:00");
});

test("precise provider dates enrich year-only saved records", () => {
  const { api } = createRuntime();
  const result = api.mergePublications([record({ provider: "Google Scholar", sortDate: "2026", pubdate: "2026" }), record()]);
  assert.equal(result[0].pubdate, "2026 Aug 25");
  assert.ok(result[0].providers.includes("Google Scholar"));
  assert.ok(result[0].providers.includes("PubMed"));
});

test("Korean titles are not collapsed into empty or identical English-only keys", () => {
  const { api } = createRuntime();
  assert.notEqual(api.normalizePublicationTitle("약학 연구"), api.normalizePublicationTitle("의료 연구"));
  assert.equal(api.mergePublications([record({ title: "약학 연구", doi: "" }), record({ title: "의료 연구", doi: "" })]).length, 2);
});

test("verified PubMed IDs merge abbreviated Scholar records and retain the full title", () => {
  const { api } = createRuntime();
  const short = record({ provider: "Google Scholar", uid: "12345", title: "An abbreviated title ...", doi: "" });
  const full = record({ uid: "12345", title: "An abbreviated title with the complete subtitle.", doi: "" });
  const result = api.mergePublications([short, full]);
  assert.equal(result.length, 1);
  assert.equal(result[0].title, full.title);
  assert.ok(result[0].providers.includes("Google Scholar"));
  const config = settings({ fallbackPublications: [short] });
  assert.equal(api.savedPublicationSnapshot(config, { settingsKey: api.publicationSettingsKey(config), records: result }).records[0].title, full.title);
});

test("publication links reject executable schemes and escape attributes", () => {
  const { api, document } = createRuntime();
  const list = document.querySelector("[data-publication-list]");
  for (const render of [api.renderPublicationCard, api.renderPublicationArchiveItem]) {
    list.innerHTML = render(record({ title: '<img src=x onerror="bad()">', url: 'https://example.org/" data-audit="unsafe', doi: "" }));
    assert.equal(list.querySelectorAll("[data-audit], img, script").length, 0);
    assert.ok(list.querySelector("h3").textContent.includes("<img"));
    list.innerHTML = render(record({ url: "javascript:alert(1)", doi: "" }));
    assert.equal(list.querySelectorAll("a").length, 0);
  }
  assert.equal(api.safeExternalUrl("data:text/html,bad"), "");
  assert.equal(api.safeExternalUrl("https://user:password@example.org"), "");
  assert.ok(api.publicationLinks(record({ url: "javascript:bad()" })).publicationUrl.startsWith("https://doi.org/"));
});

test("an all-provider outage preserves records and the prior successful check", async () => {
  const { api } = createRuntime("index.html", { fetch: fail });
  const config = settings({ pubmedQueries: [{ term: "Park[Author]" }] });
  const previous = { settingsKey: api.publicationSettingsKey(config), records: [record()], updatedAt: "2026-08-25T00:00:00Z" };
  const result = await api.collectPublications(config, previous);
  assert.equal(result.records.length, 1);
  assert.equal(result.updatedAt, previous.updatedAt);
  assert.equal(result.mode, "saved");
  assert.equal(result.sourceResults[0].status, "error");
});

test("loading uses saved records immediately and does not mislabel an outage", async () => {
  const { api, document } = createRuntime("index.html", { fetch: fail });
  const config = settings({ pubmedQueries: [{ term: "Park[Author]" }], fallbackPublications: [record()] });
  api.renderPublicationSettings(config);
  const task = api.loadPublications(config);
  assert.equal(document.querySelectorAll(".publication-card").length, 1);
  assert.equal(document.querySelector("[data-refresh-publications]").disabled, true);
  await task;
  assert.match(document.querySelector("[data-publication-status]").textContent, /Saved publication records.*unavailable/);
  assert.equal(document.querySelector("[data-refresh-publications]").disabled, false);
});

test("an empty ORCID result is not treated as a successful data update", async () => {
  const { api } = createRuntime("index.html", { fetch: async () => response({ group: [] }) });
  const result = await api.collectPublications(settings({ orcidProfiles: [{ orcid: "0000-0003-4421-4513" }], fallbackPublications: [record()] }));
  assert.equal(result.mode, "saved");
  assert.equal(result.updatedAt, null);
  assert.equal(result.sourceResults[0].status, "empty");
});

test("one failed DOI does not discard a successful DOI lookup", async () => {
  const { api } = createRuntime("index.html", { fetch: async (url) => {
    if (url.includes("missing")) throw new Error("Missing DOI");
    return response({ message: { DOI: "10.1234/good", title: ["Good article"], published: { "date-parts": [[2026, 10, 1]] } } });
  } });
  const result = await api.collectPublications(settings({ crossrefDois: ["10.1234/good", "10.1234/missing"] }));
  assert.equal(result.records.length, 1);
  assert.equal(result.mode, "partial");
  assert.equal(result.sourceResults[0].status, "partial");
});

test("ORCID sorts and deduplicates before applying maxWorks", async () => {
  const work = (title, year, code) => ({ "put-code": code, title: { title: { value: title } }, "publication-date": { year: { value: year } } });
  const { api } = createRuntime("index.html", { fetch: async () => response({ group: [
    { "work-summary": [work("Old", "2020", 1)] },
    { "work-summary": [work("New", "2026", 2), work("New", "2026", 3)] },
  ] }) });
  const result = await api.fetchOrcidPublications(settings({ orcidProfiles: [{ orcid: "test", maxWorks: 1 }] }));
  assert.equal(result.length, 1);
  assert.equal(result[0].title, "New");
});

test("requests abort rather than waiting indefinitely", async () => {
  let aborted = false;
  const { api } = createRuntime("index.html", { fetch: (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => { aborted = true; reject(new Error("Aborted")); });
  }) });
  await assert.rejects(api.requestJson("https://example.org", {}, 10), /Aborted/);
  assert.equal(aborted, true);
});

test("a recent cached list avoids automatic external API requests", async () => {
  let calls = 0;
  const { api, document } = createRuntime("index.html", { fetch: async () => { calls++; throw new Error("Unexpected request"); } });
  const config = settings({ pubmedQueries: [{ term: "Park[Author]" }] });
  const cache = { records: [record()], updatedAt: new Date().toISOString(), settingsKey: api.publicationSettingsKey(config) };
  api.renderPublicationSettings(config);
  await api.loadPublications(config, { refresh: false, cache });
  assert.equal(calls, 0);
  assert.equal(document.querySelectorAll(".publication-card").length, 1);
});

test("a cache from different researcher queries is not reused", () => {
  const { api } = createRuntime();
  assert.equal(api.savedPublicationSnapshot(settings(), { settingsKey: "different", records: [record()] }).records.length, 0);
});

test("publication tabs support arrow keys and panel associations", () => {
  const { api, document, window } = createRuntime();
  api.renderPublications([record()]);
  api.setupPublicationViews();
  const recent = document.querySelector('[data-publication-view="recent"]');
  const all = document.querySelector('[data-publication-view="all"]');
  const event = new window.Event("keydown", { bubbles: true, cancelable: true });
  event.key = "ArrowRight";
  recent.dispatchEvent(event);
  assert.equal(all.getAttribute("aria-selected"), "true");
  assert.equal(document.querySelector("[data-publication-list]").getAttribute("aria-labelledby"), all.id);
  assert.equal(document.querySelector("[data-publication-filters]").hidden, false);
});

test("the complete list accepts DOI text and resolver links and retains year filtering", () => {
  const { api, document, window } = createRuntime();
  api.renderPublications([record(), record({ doi: "10.1234/another", title: "Other", sortDate: "2025-01-01" })]);
  api.setupPublicationViews();
  document.querySelector('[data-publication-view="all"]').click();
  const input = document.querySelector("[data-publication-search]");
  for (const term of ["10.1234/SAVED", "doi: 10.1234/saved", "https://doi.org/10.1234%2Fsaved", api.publicationLinks(record()).doiUrl]) {
    input.value = term;
    input.dispatchEvent(new window.Event("input"));
    assert.equal(document.querySelectorAll(".publication-row").length, 1);
    assert.equal(document.querySelector(".publication-row h3").textContent, "Saved article");
  }
  const year = document.querySelector("[data-publication-year]");
  year.value = "2025";
  year.dispatchEvent(new window.Event("change"));
  assert.ok(document.querySelector(".publication-empty"));
});

test("source details collapse independently of partial update warnings in both languages", () => {
  for (const page of ["index.html", "social-pharmacy/index.html"]) {
    const { api, document } = createRuntime(page);
    api.renderPublications([record()], "partial", { sourceResults: [{ name: "Crossref DOI", status: "partial" }] });
    const details = document.querySelector("details.publication-meta");
    assert.equal(details.hasAttribute("open"), false);
    assert.match(details.querySelector("summary").textContent, page.startsWith("social") ? /일부만 반영/ : /Partial update/);
    assert.match(details.querySelector("[data-publication-query]").textContent, /Crossref DOI/);
    details.setAttribute("open", "");
    api.renderPublications([record()], "live", { sourceResults: [{ name: "PubMed", status: "ok" }] });
    assert.equal(details.hasAttribute("open"), true);
    assert.doesNotMatch(details.textContent, /Crossref DOI|일부만 반영|Partial update/);
  }
});

test("mobile menu closes on Escape and reports its state", () => {
  const { api, document, window } = createRuntime();
  api.setupNavigation();
  const toggle = document.querySelector("[data-nav-toggle]");
  toggle.click();
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  assert.equal(toggle.getAttribute("aria-label"), "Close navigation");
  const event = new window.Event("keydown", { bubbles: true });
  event.key = "Escape";
  document.dispatchEvent(event);
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
});

test("clicking a replaced menu icon stays open until an outside click", () => {
  const { api, document, window } = createRuntime("social-pharmacy/index.html");
  const toggle = document.querySelector("[data-nav-toggle]");
  toggle.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0h10" /></svg>';
  api.setupNavigation();
  toggle.querySelector("path").dispatchEvent(new window.Event("click", { bubbles: true }));
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  assert.equal(toggle.getAttribute("aria-label"), "메뉴 닫기");
  document.querySelector("main").click();
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
});
