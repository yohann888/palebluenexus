import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const editorial = JSON.parse(read("data/episode-editorial.json"));
const { guests } = JSON.parse(read("data/guests.json"));
const transcriptFiles = readdirSync(new URL("../transcripts/", import.meta.url));
const entities = { "&amp;": "&", "&quot;": '"', "&#39;": "'", "&lt;": "<", "&gt;": ">" };
const decode = (text) => text.replace(/&(?:amp|quot|#39|lt|gt);/g, (entity) => entities[entity]);

function faqNodes(value) {
  if (Array.isArray(value)) return value.flatMap(faqNodes);
  if (!value || typeof value !== "object") return [];
  return []
    .concat(value["@type"] || []).includes("FAQPage")
    ? [value]
    : Object.values(value).flatMap(faqNodes);
}

for (const [slug, { why, topics, quotes, faqs }] of Object.entries(editorial)) {
  test(`${slug}: episode depth, sourced quotes, and matching FAQPage`, () => {
    const guest = guests.find((g) => g.episodeSlug === slug);
    assert.equal(guest?.status, "published");
    const html = read(`episodes/${slug}/index.html`);
    assert.match(html, /About the Guest/);
    assert.match(html, /<h2[^>]*>Why this matters<\/h2>/);
    assert.match(html, /<h2[^>]*>Topics covered<\/h2>/);
    assert.ok(decode(html).includes(`<p>${why}</p>`));
    for (const topic of topics) assert.ok(decode(html).includes(`<li>${topic}</li>`));

    const transcriptFile = transcriptFiles.find((file) => file.startsWith(`${slug}.`) && file.endsWith(".srt"));
    const cues = [...read(`transcripts/${transcriptFile}`).matchAll(/^(\d\d):(\d\d):(\d\d)[,.]\d+\s*-->[^\r\n]*\r?\n([\s\S]*?)(?=\r?\n\s*\r?\n|(?![\s\S]))/gm)];
    for (const [seconds, , quote] of quotes) {
      const matches = cues.some(([, h, m, s], i) =>
        Number(h) * 3600 + Number(m) * 60 + Number(s) === seconds &&
        cues.slice(i, i + 4).map((cue) => cue[4]).join(" ").replace(/\s+/g, " ").includes(quote),
      );
      assert.ok(matches, `Quote is not verbatim at ${seconds}s: ${quote}`);
      assert.ok(decode(html).includes(`<blockquote><p>“${quote}”</p></blockquote>`));
      assert.ok(decode(html).includes(`https://www.youtube.com/watch?v=${guest.youtubeId}&t=${seconds}s`));
    }

    assert.ok(faqs.length >= 4 && faqs.length <= 6);
    const faq = html.match(/<div class="ep-editorial" id="episode-faq">([\s\S]*?)<\/div>/);
    assert.ok(faq, "Missing visible FAQ block");
    const visible = [...faq[1].matchAll(/<h3>(.*?)<\/h3>\s*<p>(.*?)<\/p>/g)]
      .map(([, question, answer]) => [decode(question), decode(answer)]);
    const schemas = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
      .flatMap(([, json]) => faqNodes(JSON.parse(json)));
    assert.equal(schemas.length, 1);
    assert.deepEqual(schemas[0].mainEntity, faqs.map(([name, text]) => ({
      "@type": "Question", name, acceptedAnswer: { "@type": "Answer", text },
    })));
    assert.deepEqual(visible, faqs);
  });
}

test("Jim Rogers: the header and combined reach figures identify their sources", () => {
  const html = decode(read("episodes/jim-rogers/index.html"));
  assert.match(html, /<span class="episode-youtube-views">[^<]+ YouTube views<\/span>/);
  assert.match(html, /views & listens across tracked platforms/);
});

test("Jim Rogers: the Key moment and Markdown give the verified fatherhood ages", () => {
  const html = read("episodes/jim-rogers/index.html");
  const title = "Why he changed his mind about fatherhood";
  const ages = "Rogers was 60 when his first daughter was born in 2003 and 65 when his second was born in 2008.";
  const graph = JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1])["@graph"];
  assert.equal(graph.find((entry) => entry["@type"] === "VideoObject").hasPart.find((clip) => clip.startOffset === 1758).name, title);
  assert.ok(html.includes(`<span class="ep-kit-moment-title">${title}</span><span class="ep-kit-moment-insight">${ages}`));
  assert.ok(read("episodes/jim-rogers/index.md").includes(ages));
});
