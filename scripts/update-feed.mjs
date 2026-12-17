#!/usr/bin/env node
/**
 * Pale Blue Nexus — content auto-updater.
 *
 * Pulls the latest YouTube videos (@palebluenexus) and TikTok clips
 * (@palebluenexus) via the EnsembleData API, normalizes them into
 * data/feed.json with a cross-platform performance score, then regenerates:
 *   - the "Latest Drops" + "Top Performing" homepage sections (index.html)
 *   - the "Guests" showcase section (index.html)
 *   - per-guest branded promo share pages (share/guest/<slug>.html, served at /share/guest/<slug>)
 *
 * It only rewrites content between HTML markers, so hand-written copy elsewhere
 * is never touched. Run on a schedule (GitHub Action); the commit it produces
 * triggers the existing Cloudflare Pages deploy.
 *
 * Required env: ENSEMBLE_API_KEY
 * Usage: node scripts/update-feed.mjs
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync, unlinkSync } from "node:fs";
import { deflateRawSync } from "node:zlib";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");

const ED_TOKEN = process.env.ENSEMBLE_API_KEY;
const ED_BASE = "https://ensembledata.com/apis";
const YT_CHANNEL_ID = "UCl4ECGuuMtmVdvtZr7duAIw"; // youtube.com/@palebluenexus
const TT_USERNAME = "palebluenexus";

const LATEST_COUNT = 6;
const TOP_COUNT = 10;
const YOUTUBE_FETCH_DEPTH = 6;
const TIKTOK_FETCH_DEPTH = 10;
const EPISODE_DETECTION_COUNT = 30;
// Slack era boundary for approximate YouTube relative-date parsing; the channel predates the podcast.
const PODCAST_ERA_START_DATE = "2024-01-01";
const TIKTOK_ATTRIBUTION_PROMPT_VERSION = "2026-08-attribute-clips-v1";
const TIKTOK_TRANSCRIPT_SCORE_MIN = 12;
const TIKTOK_TRANSCRIPT_MARGIN_MIN = 2;
const SHOW_LINKS = {
  youtube: "https://www.youtube.com/@palebluenexus",
  apple: "https://podcasts.apple.com/ca/podcast/pale-blue-nexus/id1529530113",
  spotify: "https://open.spotify.com/show/6xY4m0p3646gZGMCb33Z3d",
  tiktok: "https://www.tiktok.com/@palebluenexus",
};
const RSS_FEED_URL = "https://api.riverside.com/hosting/XLo1YoIr.rss";

const log = (...a) => console.log("[update-feed]", ...a);

/* ---------------------------------------------------------------- helpers */

function esc(s = "") {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function collapseWs(value = "") {
  return String(value).replace(/\s+/g, " ").trim();
}

function bioParagraphsHtml(bio) {
  const paragraphs = String(bio || "")
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean);
  if (!paragraphs.length) paragraphs.push("");
  return paragraphs
    .map((paragraph, index) => `<p class="guest-bio bio fade"${index ? ' style="margin-top:1rem"' : ""}>${esc(paragraph)}</p>`)
    .join("");
}

function firstBioParagraph(bio) {
  return String(bio || "").split(/\n\s*\n/)[0].trim();
}

function fmtViews(n) {
  if (n == null) return "";
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1).replace(/\.0$/, "") + "M";
  if (n >= 1_000) return (n / 1_000).toFixed(n >= 10_000 ? 0 : 1).replace(/\.0$/, "") + "K";
  return String(n);
}

// "1.2M views" / "22K views" / "1,234" / "6 views" / "No views" -> number
function parseCount(text) {
  if (!text) return 0;
  const m = String(text).replace(/,/g, "").match(/([\d.]+)\s*([KMB])?/i);
  if (!m) return 0;
  let n = parseFloat(m[1]);
  const unit = (m[2] || "").toUpperCase();
  if (unit === "K") n *= 1e3;
  else if (unit === "M") n *= 1e6;
  else if (unit === "B") n *= 1e9;
  return Math.round(n);
}

function isoDuration(value) {
  const seconds = durationSeconds(value);
  if (!seconds) return "";
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;
  return `PT${hours ? `${hours}H` : ""}${minutes ? `${minutes}M` : ""}${remainder ? `${remainder}S` : ""}`;
}

function youtubeViewCount(item) {
  if (!item || item.platform !== "youtube") return 0;
  const views = Number(item.views);
  return Number.isFinite(views) && views > 0 ? Math.floor(views) : 0;
}

function derivedEpisodeDescription(g) {
  const title = String(g.episodeTitle || "").trim().replace(/[.!?]+\s*$/, "");
  const role = String(g.role || "").trim();
  return [title, role].filter(Boolean).join(". ");
}

function decodeHtml(value) {
  return String(value || "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function pageEpisodeDescription(html, g) {
  const meta = html.match(/<meta\s+name=["']description["']\s+content="([^"]*)"/i)
    || html.match(/<meta\s+name=["']description["']\s+content='([^']*)'/i);
  if (meta?.[1]) return decodeHtml(meta[1]);
  const ld = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/i);
  if (ld) {
    try {
      const schema = JSON.parse(ld[1]);
      const description = schema["@graph"]?.find((entry) =>
        entry["@type"] === "PodcastEpisode" || entry["@type"] === "VideoObject"
      )?.description;
      if (description) return description;
    } catch {}
  }
  return derivedEpisodeDescription(g);
}

function episodeVideoMetadata(g, { html = "", description = "" } = {}) {
  return {
    name: `${g.name} - Pale Blue Nexus ${g.episode}`,
    description: description || (html ? pageEpisodeDescription(html, g) : derivedEpisodeDescription(g)),
  };
}

function episodeInsights(insights = []) {
  return insights
    .map((moment) => ({ ...moment, t: Number(moment.t) }))
    .filter((moment) => Number.isFinite(moment.t) && moment.t >= 0 && moment.title)
    .sort((a, b) => a.t - b.t);
}

function episodeStructuredData(g, { item = null, insights = [], faqs = [], description = derivedEpisodeDescription(g) } = {}) {
  const metadata = episodeVideoMetadata(g, { description });
  const canonical = `https://palebluenexus.com/episodes/${g.episodeSlug}/`;
  const image = `https://img.youtube.com/vi/${g.youtubeId}/maxresdefault.jpg`;
  const duration = g.duration || item?.duration || "";
  const durationValue = isoDuration(duration);
  const durationEnd = durationSeconds(duration);
  const moments = episodeInsights(insights);
  const hasPart = moments.map((moment, index) => {
    const next = moments[index + 1]?.t ?? durationEnd;
    return {
      "@type": "Clip",
      name: moment.title,
      startOffset: moment.t,
      ...(next > moment.t ? { endOffset: next } : {}),
      url: `${canonical}?t=${moment.t}`,
    };
  });
  const video = {
    "@type": "VideoObject",
    "@id": `${canonical}#video`,
    name: metadata.name,
    description: metadata.description,
    thumbnailUrl: image,
    uploadDate: g.date || "",
    ...(durationValue ? { duration: durationValue } : {}),
    contentUrl: `https://www.youtube.com/watch?v=${g.youtubeId}`,
    embedUrl: `https://www.youtube.com/embed/${g.youtubeId}`,
    ...(youtubeViewCount(item) ? {
      interactionStatistic: {
        "@type": "InteractionCounter",
        interactionType: { "@type": "WatchAction" },
        userInteractionCount: youtubeViewCount(item),
      },
    } : {}),
    ...(hasPart.length ? { hasPart } : {}),
  };
  return {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "PodcastSeries",
        "@id": "https://palebluenexus.com/#podcast",
        name: "Pale Blue Nexus",
        url: "https://palebluenexus.com/",
        webFeed: RSS_FEED_URL,
      },
      {
        "@type": "PodcastEpisode",
        "@id": `${canonical}#episode`,
        name: metadata.name,
        description: metadata.description,
        url: canonical,
        image,
        datePublished: g.date || "",
        partOfSeries: { "@id": "https://palebluenexus.com/#podcast" },
        guest: {
          "@type": "Person",
          name: g.name,
          jobTitle: g.role,
          ...(g.website ? { url: g.website } : {}),
        },
        associatedMedia: { "@id": `${canonical}#video` },
      },
      video,
      {
        "@type": "BreadcrumbList",
        itemListElement: [
          { "@type": "ListItem", position: 1, name: "Home", item: "https://palebluenexus.com/" },
          { "@type": "ListItem", position: 2, name: "Guests", item: "https://palebluenexus.com/guests/" },
          { "@type": "ListItem", position: 3, name: g.name, item: canonical },
        ],
      },
      ...(faqs.length ? [{
        "@type": "FAQPage",
        mainEntity: faqs.map(([question, answer]) => ({
          "@type": "Question",
          name: question,
          acceptedAnswer: { "@type": "Answer", text: answer },
        })),
      }] : []),
    ],
  };
}

function episodeSeoHeadHtml(g) {
  const canonical = `https://palebluenexus.com/episodes/${g.episodeSlug}/`;
  const embed = `https://www.youtube.com/embed/${g.youtubeId}`;
  return `<!-- AUTO-EP-SEO:start -->
  <link rel="alternate" type="application/rss+xml" title="Pale Blue Nexus" href="${RSS_FEED_URL}" />
  <meta property="og:video" content="${embed}" />
  <meta property="og:video:url" content="${embed}" />
  <meta property="og:video:secure_url" content="${embed}" />
  <meta property="og:video:type" content="text/html" />
  <meta property="og:video:width" content="1280" />
  <meta property="og:video:height" content="720" />
  <!-- AUTO-EP-SEO:end -->`;
}

function episodePlayerScript() {
  return `<!-- AUTO-EP-PLAYER:start -->
  <script>
    (() => {
      const rawSeconds = new URLSearchParams(window.location.search).get("t");
      if (rawSeconds === null || rawSeconds.trim() === "") return;
      const seconds = Number(rawSeconds);
      if (!Number.isFinite(seconds) || seconds <= 0) return;
      const iframe = document.querySelector('iframe[src*="youtube.com/embed/"]');
      if (!iframe) return;
      const url = new URL(iframe.src);
      url.searchParams.set("start", Math.floor(seconds));
      iframe.src = url.toString();
    })();
  </script>
  <!-- AUTO-EP-PLAYER:end -->`;
}

function episodeVideoHtml(g) {
  return `<!-- AUTO-EP-VIDEO:start -->
  <section class="episode-video" style="padding:0 0 4rem"><div class="section-container"><div style="aspect-ratio:16/9;border-radius:12px;overflow:hidden;border:1px solid rgba(255,255,255,.08)"><iframe src="https://www.youtube.com/embed/${esc(g.youtubeId)}" title="${esc(g.episodeTitle || `${g.name} on Pale Blue Nexus`)}" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share" allowfullscreen loading="lazy" style="width:100%;height:100%;border:0"></iframe></div></div></section>
  <!-- AUTO-EP-VIDEO:end -->`;
}

function updateEpisodeVideo(html, g) {
  const video = episodeVideoHtml(g);
  const markerRe = /<!-- AUTO-EP-VIDEO:start -->[\s\S]*?<!-- AUTO-EP-VIDEO:end -->/;
  if (markerRe.test(html)) return html.replace(markerRe, () => video);
  if (/<iframe\b[^>]+src=["'][^"']*youtube\.com\/embed\//i.test(html)) return html;
  return html.replace("<footer", () => `${video}\n  <footer`);
}

function updateEpisodeBio(html, g) {
  const aboutRe = /(<section style="background:linear-gradient\(180deg,rgba\(10,14,28,1\) 0%,var\(--bg\) 100%\)"><div class="section-container"><span class="section-eyebrow eyebrow fade">About the Guest<\/span><h2 class="fade">[^<]*<\/h2>)(?:<p class="guest-bio bio fade"[^>]*>[\s\S]*?<\/p>)+(<\/div><\/section>)/;
  return html.replace(aboutRe, (_, prefix, suffix) => `${prefix}${bioParagraphsHtml(g.bio)}${suffix}`);
}

function updateEpisodeSeo(html, g, { item = null, insights = [], faqs = [] } = {}) {
  html = updateEpisodeBio(html, g);
  const schema = JSON.stringify(episodeStructuredData(g, {
    item,
    insights,
    faqs,
    description: pageEpisodeDescription(html, g),
  })).replace(/</g, "\\u003c");
  const ld = `<script type="application/ld+json">${schema}</script>`;
  const ldRe = /<script type="application\/ld\+json">[\s\S]*?<\/script>/;
  html = ldRe.test(html) ? html.replace(ldRe, () => ld) : html.replace("</head>", () => `  ${ld}\n</head>`);
  const seo = episodeSeoHeadHtml(g);
  const seoRe = /<!-- AUTO-EP-SEO:start -->[\s\S]*?<!-- AUTO-EP-SEO:end -->/;
  html = seoRe.test(html) ? html.replace(seoRe, () => seo) : html.replace("</head>", () => `  ${seo}\n</head>`);
  const player = episodePlayerScript();
  const playerRe = /<!-- AUTO-EP-PLAYER:start -->[\s\S]*?<!-- AUTO-EP-PLAYER:end -->/;
  return playerRe.test(html) ? html.replace(playerRe, () => player) : html.replace("</body>", () => `  ${player}\n</body>`);
}

// "4 days ago" / "Streamed 2 weeks ago" / "1 month ago" -> approx Date
function parseRelativeDate(text) {
  if (!text) return null;
  const m = String(text).match(/(\d+)\s+(second|minute|hour|day|week|month|year)/i);
  if (!m) return null;
  const n = parseInt(m[1], 10);
  const unitDays = { second: 1 / 86400, minute: 1 / 1440, hour: 1 / 24, day: 1, week: 7, month: 30, year: 365 };
  const days = n * (unitDays[m[2].toLowerCase()] || 1);
  return new Date(Date.now() - days * 86400 * 1000);
}

function ageDays(date) {
  if (!date) return 9999;
  return Math.max(0.25, (Date.now() - new Date(date).getTime()) / (86400 * 1000));
}

// views/day with a light engagement boost; comparable across platforms
function performanceScore({ views, likes = 0, comments = 0, publishedAt }) {
  const perDay = views / ageDays(publishedAt);
  const engagement = views > 0 ? (likes + comments) / views : 0;
  return perDay * (1 + Math.min(engagement, 0.5));
}

async function edFetch(path, params) {
  const url = new URL(ED_BASE + path);
  url.search = new URLSearchParams({ ...params, token: ED_TOKEN }).toString();
  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`${path} -> HTTP ${res.status}`);
  const json = await res.json();
  if (json.detail) throw new Error(`${path} -> ${JSON.stringify(json.detail)}`);
  return json;
}

/* ---------------------------------------------------------------- sources */

async function fetchYouTube() {
  const json = await edFetch("/youtube/channel/videos", { browseId: YT_CHANNEL_ID, depth: YOUTUBE_FETCH_DEPTH });
  const vids = json?.data?.videos || [];
  const items = [];
  for (const v of vids) {
    const r = v?.richItemRenderer?.content?.videoRenderer;
    if (!r?.videoId) continue;
    const views = parseCount(r?.viewCountText?.simpleText || r?.shortViewCountText?.simpleText);
    const publishedAt = parseRelativeDate(r?.publishedTimeText?.simpleText);
    const lengthLabel = r?.lengthText?.simpleText || "";
    const [mm, ss] = lengthLabel.split(":").map(Number);
    const seconds = lengthLabel.split(":").length === 3 ? 9999 : (mm || 0) * 60 + (ss || 0);
    const type = seconds > 0 && seconds <= 75 ? "clip" : "video";
    items.push({
      id: r.videoId,
      platform: "youtube",
      type,
      title: r?.title?.runs?.[0]?.text || "",
      descSnippet: r?.descriptionSnippet?.runs?.map((run) => run.text).join("")
        || r?.detailedMetadataSnippets?.[0]?.snippetText?.runs?.map((run) => run.text).join("")
        || "",
      url: `https://www.youtube.com/watch?v=${r.videoId}`,
      thumb: `https://i.ytimg.com/vi/${r.videoId}/hqdefault.jpg`,
      duration: lengthLabel,
      publishedAt: publishedAt ? publishedAt.toISOString() : null,
      views,
      likes: 0,
      comments: 0,
    });
  }
  return items;
}

let imageMagickCommand;

function resolveImageMagick() {
  if (imageMagickCommand !== undefined) return imageMagickCommand;
  try {
    execFileSync("convert", ["-version"], { stdio: "ignore" });
    imageMagickCommand = { command: "convert", prefix: [] };
  } catch {
    try {
      execFileSync("magick", ["-version"], { stdio: "ignore" });
      imageMagickCommand = { command: "magick", prefix: ["convert"] };
    } catch {
      imageMagickCommand = null;
      log("warning: ImageMagick unavailable; audio-only filtering is disabled");
    }
  }
  return imageMagickCommand;
}

async function isAudioOnlyThumb(id) {
  const imageMagick = resolveImageMagick();
  if (!imageMagick) return false;

  const tempPath = join(tmpdir(), `pbn-thumb-${id}.jpg`);
  try {
    const res = await fetch(`https://i.ytimg.com/vi/${id}/hqdefault.jpg`);
    if (!res.ok) return false;
    writeFileSync(tempPath, Buffer.from(await res.arrayBuffer()));
    const measure = (gravity) => {
      const args = [
        ...imageMagick.prefix,
        tempPath,
        "-gravity",
        gravity,
        "-crop",
        "6%x60%+0+0",
        "+repage",
        "-colorspace",
        "Gray",
        "-format",
        "%[fx:mean]",
        "info:",
      ];
      return parseFloat(execFileSync(imageMagick.command, args, { encoding: "utf8" }).trim());
    };
    const left = measure("West");
    const right = measure("East");
    return left < 0.02 && right < 0.02;
  } catch (e) {
    log("audio-only thumbnail check failed", id, e.message);
    return false;
  } finally {
    try {
      unlinkSync(tempPath);
    } catch {
      // Best-effort cleanup; the thumbnail check remains fail-open.
    }
  }
}

async function fetchTikTokPosts() {
  const json = await edFetch("/tt/user/posts", {
    username: TT_USERNAME,
    depth: TIKTOK_FETCH_DEPTH,
    oldest_createtime: 0,
  });
  return json?.data || [];
}

async function fetchTikTok(imagesDir, posts) {
  const items = [];
  for (const p of posts) {
    if (!p?.aweme_id) continue;
    const st = p.statistics || {};
    const coverUrl = p?.video?.cover?.url_list?.[0] || p?.video?.origin_cover?.url_list?.[0];
    const local = `images/feed/tt-${p.aweme_id}.jpg`;
    const localPath = join(imagesDir, `tt-${p.aweme_id}.jpg`);
    let thumb = existsSync(localPath) ? local : "";
    if (!thumb && coverUrl) {
      try {
        const res = await fetch(coverUrl);
        if (res.ok) {
          const buf = Buffer.from(await res.arrayBuffer());
          if (buf.length) {
            writeFileSync(localPath, buf);
            thumb = local;
          }
        }
      } catch (e) {
        log("tiktok thumb download failed", p.aweme_id, e.message);
      }
    }
    items.push({
      id: String(p.aweme_id),
      platform: "tiktok",
      type: "clip",
      title: (p.desc || "").split("#")[0].trim() || "TikTok clip",
      url: p.share_url || `https://www.tiktok.com/@${TT_USERNAME}/video/${p.aweme_id}`,
      thumb,
      duration: "",
      publishedAt: p.create_time ? new Date(p.create_time * 1000).toISOString() : null,
      views: st.play_count || 0,
      likes: st.digg_count || 0,
      comments: st.comment_count || 0,
      _tiktokMentions: (p.text_extra || [])
        .filter((entry) => entry?.type === 0)
        .map((entry) => String(entry.user_unique_id || entry.nickname || "").trim())
        .filter(Boolean),
    });
  }
  return items;
}

// The channel hosts an audio-only re-upload alongside each real video episode
// (same title, near-identical duration, but almost no views). Keep only the
// real video: dedupe by normalized title, preferring the higher-viewed (then
// longer) upload. Full episodes and Shorts survive; audio-only twins drop out.
function normalizeTitle(t = "") {
  return String(t)
    .toLowerCase()
    .replace(/\s*\|\s*pbn\s*ep\s*\d+\s*$/i, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function podcastKey(t = "") {
  return String(t).toLowerCase().split("|")[0].replace(/[^a-z0-9]+/g, " ").trim();
}

function guestNameKey(name = "") {
  const stripped = String(name)
    .replace(/^\s*(?:dr|mr|mrs|ms|prof)\.?\s+/i, "")
    .replace(/\s*,?\s*(?:phd|cfa|md|jd|esq|mba)\s*$/i, "")
    .trim();
  const tokens = stripped.split(/\s+/).filter(Boolean);
  return tokens.length >= 2 ? `${tokens[0]} ${tokens.at(-1)}` : "";
}

function durationSeconds(label = "") {
  const parts = String(label).split(":").map(Number);
  if (!parts.length || parts.some(Number.isNaN)) return 0;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

function dedupeYouTube(items) {
  const byTitle = new Map();
  for (const it of items) {
    const key = normalizeTitle(it.title);
    const existing = byTitle.get(key);
    if (!existing) {
      byTitle.set(key, it);
      continue;
    }
    const better =
      (it.views || 0) !== (existing.views || 0)
        ? (it.views || 0) > (existing.views || 0)
        : durationSeconds(it.duration) > durationSeconds(existing.duration);
    if (better) byTitle.set(key, it);
  }
  return [...byTitle.values()];
}

function slugify(value) {
  return String(value)
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

function looksLikePersonName(value) {
  const words = String(value).trim().split(/\s+/).filter(Boolean);
  return words.length >= 2 && words.length <= 5 &&
    words.slice(0, 2).every((word) => /^[A-Z][A-Za-z.'’-]*$/.test(word));
}

function parseDraftGuestName(title) {
  const pipeParts = String(title).split(/\s*\|\s*/);
  const pipeCandidate = pipeParts.length > 1
    ? pipeParts.at(-1).replace(/\s*,.*$/, "").replace(/\s*PBN\s*EP\s*\d+.*$/i, "").trim()
    : "";
  if (looksLikePersonName(pipeCandidate)) return pipeCandidate;

  const withMatch = String(title).match(/\bwith\s+([A-Z][A-Za-z.'’-]*(?:\s+[A-Z][A-Za-z.'’-]*){1,4})/);
  const withCandidate = withMatch ? withMatch[1].replace(/\s*,.*$/, "").trim() : "";
  return looksLikePersonName(withCandidate) ? withCandidate : "";
}

function parseSnippetGuestName(snippet) {
  const match = String(snippet || "").match(/^\s*([A-Z][a-z]+(?:\s+[A-Z][a-z.'’-]+){1,2})\s*,/);
  const candidate = match ? match[1].trim() : "";
  return looksLikePersonName(candidate) ? candidate : "";
}

function parseGuestRole(text) {
  const source = String(text || "").replace(/\s+/g, " ").trim();
  const patterns = [
    /\b(Co-founder\s*&\s*CEO|Founder\s+and\s+CEO|Managing Partner|General Partner|CEO|CTO|COO|President|Founder)\s+(?:of|at)\s+([A-Z][^.!?;\n|]{1,70}?)(?=\s*(?:[,.;!?|]|$))/i,
    /\b(Co-founder\s*&\s*CEO|Founder\s+and\s+CEO|Managing Partner|General Partner|CEO|CTO|COO|President|Founder)\s*,\s*([A-Z][^.!?;\n|]{1,70}?)(?=\s*(?:[,.;!?|]|$))/i,
  ];
  for (const pattern of patterns) {
    const match = source.match(pattern);
    if (!match) continue;
    const role = match[1].replace(/\s+/g, " ").trim();
    const company = match[2].replace(/\s+/g, " ").replace(/[,:;.!?]+$/, "").trim();
    if (!company) continue;
    const result = `${role}, ${company}`;
    if (result.length <= 60) return result;
    return `${result.slice(0, 60).replace(/\s+\S*$/, "").replace(/[,:;.!?]+$/, "")}`;
  }
  const roleOnly = source.match(/\b(Co-founder\s*&\s*CEO|Founder\s+and\s+CEO|Managing Partner|General Partner|CEO|CTO|COO|President|Founder)\s*[.!?]?\s*$/i);
  if (roleOnly) return roleOnly[1].replace(/\s+/g, " ").trim();
  const descriptor = source.match(/\b(?:legendary\s+)?(investor(?:\s+and\s+author)?|entrepreneur|author|scientist|executive)\b/i);
  return descriptor
    ? descriptor[1].replace(/\s+/g, " ").trim().replace(/\b\w/g, (letter) => letter.toUpperCase()).replace(/\bAnd\b/g, "and")
    : "";
}

async function fetchGuestHeadshot(name, slug) {
  fetchGuestHeadshot.lastBio = "";
  fetchGuestHeadshot.lastQid = "";
  const userAgent = "PaleBlueNexus/1.0 (https://palebluenexus.com)";
  const outputPath = join(ROOT, "images", `guest-${slug}.jpg`);
  const tempPath = join(tmpdir(), `pbn-headshot-${slug}-${Date.now()}`);
  let success = false;
  try {
    const summaryRes = await fetch(
      `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(name)}`,
      { headers: { "User-Agent": userAgent, accept: "application/json" } },
    );
    if (!summaryRes.ok) return null;
    const summary = await summaryRes.json();
    if (summary.type === "disambiguation") return null;
    if (String(summary.title || "").trim().toLowerCase() !== String(name).trim().toLowerCase()) return null;
    const sourceText = `${summary.extract || ""} ${summary.description || ""}`;
    if (!/\b(founder|co-?founder|ceo|cto|coo|president|investor|entrepreneur|author|executive|scientist|venture|chief|partner)\b/i.test(sourceText)) {
      return null;
    }
    fetchGuestHeadshot.lastQid = summary.wikibase_item || "";
    const imageUrl = summary.originalimage?.source || summary.thumbnail?.source;
    if (!imageUrl) return null;
    let imageUrlObject;
    try {
      imageUrlObject = new URL(imageUrl);
    } catch {
      return null;
    }
    if (
      imageUrlObject.protocol !== "https:" ||
      !(imageUrlObject.hostname === "upload.wikimedia.org" || imageUrlObject.hostname.endsWith(".wikimedia.org"))
    ) {
      return null;
    }
    const imageRes = await fetch(imageUrl, { headers: { "User-Agent": userAgent } });
    if (!imageRes.ok || !String(imageRes.headers.get("content-type") || "").toLowerCase().startsWith("image/")) return null;
    const contentLength = Number(imageRes.headers.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > 5_000_000) return null;
    const imageBuffer = Buffer.from(await imageRes.arrayBuffer());
    if (imageBuffer.length > 5_000_000) return null;
    writeFileSync(tempPath, imageBuffer);
    mkdirSync(join(ROOT, "images"), { recursive: true });
    const imageMagick = resolveImageMagick();
    if (imageMagick) {
      const convertArgs = [
        ...imageMagick.prefix,
        tempPath,
        "-auto-orient",
        "-strip",
        "-quality",
        "88",
        outputPath,
      ];
      execFileSync(imageMagick.command, convertArgs, { stdio: "ignore" });
      try {
        const identifyCommand = imageMagick.command === "magick" ? "magick" : "identify";
        const identifyArgs = imageMagick.command === "magick"
          ? ["identify", "-format", "%w %h", outputPath]
          : ["-format", "%w %h", outputPath];
        const [width, height] = execFileSync(identifyCommand, identifyArgs, { encoding: "utf8" })
          .trim()
          .split(/\s+/)
          .map(Number);
        if (!(width >= 200 && height >= 200)) return null;
      } catch (error) {
        if (error.code !== "ENOENT") return null;
      }
    } else {
      writeFileSync(outputPath, readFileSync(tempPath));
    }
    const extract = String(summary.extract || "").trim();
    fetchGuestHeadshot.lastBio = extract.split(/(?<=[.!?])\s+/)[0].slice(0, 240).trim();
    success = true;
    return `images/guest-${slug}.jpg`;
  } catch {
    return null;
  } finally {
    try { unlinkSync(tempPath); } catch {}
    if (!success) {
      try { unlinkSync(outputPath); } catch {}
    }
  }
}

fetchGuestHeadshot.lastBio = "";
fetchGuestHeadshot.lastQid = "";

async function fetchGuestWikidataQid(name) {
  try {
    const response = await fetch(
      `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(name)}`,
      { headers: { "User-Agent": "PaleBlueNexus/1.0 (https://palebluenexus.com)", accept: "application/json" } },
    );
    if (!response.ok) return "";
    const summary = await response.json();
    if (summary.type === "disambiguation") return "";
    if (String(summary.title || "").trim().toLowerCase() !== String(name).trim().toLowerCase()) return "";
    const sourceText = `${summary.extract || ""} ${summary.description || ""}`;
    if (!/\b(founder|co-?founder|ceo|cto|coo|president|investor|entrepreneur|author|executive|scientist|venture|chief|partner)\b/i.test(sourceText)) return "";
    return String(summary.wikibase_item || "");
  } catch {
    return "";
  }
}

async function fetchWikidataLinks(qid) {
  const empty = { website: "", linkedin: "", x: "" };
  if (!qid) return empty;
  try {
    const response = await fetch(
      `https://www.wikidata.org/wiki/Special:EntityData/${encodeURIComponent(qid)}.json`,
      { headers: { "User-Agent": "PaleBlueNexus/1.0 (https://palebluenexus.com)" } },
    );
    if (!response.ok) return empty;
    const entity = (await response.json())?.entities?.[qid];
    const claims = entity?.claims || {};
    const firstValue = (property) => claims[property]?.find((claim) => claim?.mainsnak?.datavalue?.value)?.mainsnak?.datavalue?.value;
    const websiteValue = firstValue("P856");
    let website = "";
    if (typeof websiteValue === "string") {
      try {
        const url = new URL(websiteValue);
        if (url.protocol === "https:" || url.protocol === "http:") website = url.toString();
      } catch {}
    }
    const linkedinId = firstValue("P6634");
    const xUsername = firstValue("P2002");
    const linkedin = typeof linkedinId === "string" && /^[A-Za-z0-9._%-]+$/.test(linkedinId)
      ? `https://www.linkedin.com/in/${linkedinId}`
      : "";
    const x = typeof xUsername === "string" && /^@?[A-Za-z0-9_]{1,15}$/.test(xUsername)
      ? `https://x.com/${xUsername.replace(/^@/, "")}`
      : "";
    return { website, linkedin, x };
  } catch {
    return empty;
  }
}

function parseGuestLinksFromDescription(descSnippet) {
  const match = String(descSnippet || "").match(/https?:\/\/(?:www\.)?linkedin\.com\/in\/[A-Za-z0-9\-_%]+/i);
  return { linkedin: match ? match[0] : "" };
}

function nextEpisodeNumber(guests) {
  const maxEpisode = guests.reduce((max, guest) => {
    const number = parseInt(String(guest.episode || "").match(/\d+/)?.[0] || "0", 10);
    return Math.max(max, number);
  }, 0);
  return `Episode ${String(maxEpisode + 1).padStart(2, "0")}`;
}

function guestPlaceholderSvg(name) {
  const initials = String(name).trim().split(/\s+/).filter(Boolean)
    .map((word) => word[0])
    .join("")
    .slice(0, 2)
    .toUpperCase() || "PBN";
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400">
<rect width="400" height="400" fill="#04060e"/>
<circle cx="200" cy="200" r="150" fill="none" stroke="#D4A84B" stroke-width="3" stroke-opacity=".75"/>
<text x="200" y="220" fill="#D4A84B" font-family="Inter,Arial,sans-serif" font-size="82" letter-spacing="6" text-anchor="middle">${esc(initials)}</text>
<text x="200" y="275" fill="#7EB8DA" font-family="Inter,Arial,sans-serif" font-size="16" letter-spacing="4" text-anchor="middle">PALE BLUE NEXUS</text>
</svg>
`;
}

async function syncUnrecognizedEpisodes(yt, guests, guestsCfg) {
  const knownIds = new Set(guests.map((guest) => guest.youtubeId).filter(Boolean));
  const knownSlugs = new Set(guests.map((guest) => guest.slug).filter(Boolean));
  const drafts = [];
  const published = [];
  for (const item of yt) {
    if (item.type !== "video" || knownIds.has(item.id)) continue;
    const name = parseDraftGuestName(item.title) || parseSnippetGuestName(item.descSnippet);
    const titleSlug = slugify(item.title).split("-").slice(0, 8).join("-");
    const baseSlug = name ? slugify(name) : `episode-${titleSlug || item.id}`;
    const slug = knownSlugs.has(baseSlug)
      ? `${baseSlug}-${String(item.id).slice(-6).toLowerCase()}`
      : baseSlug;
    knownSlugs.add(slug);
    const role = parseGuestRole(`${item.title} ${item.descSnippet || ""}`);
    const canPublish = Boolean(name && role);
    const photo = canPublish ? await fetchGuestHeadshot(name, slug) : null;
    if (canPublish) {
      const wikiLinks = await fetchWikidataLinks(fetchGuestHeadshot.lastQid);
      const descriptionLinks = parseGuestLinksFromDescription(item.descSnippet);
      const publicPhoto = photo || `images/guest-${slug}.svg`;
      if (!photo) {
        writeFileSync(join(ROOT, "images", `guest-${slug}.svg`), guestPlaceholderSvg(name));
      }
      const guest = {
        slug,
        name,
        role,
        photo: publicPhoto,
        linkedin: wikiLinks.linkedin || descriptionLinks.linkedin || "",
        website: wikiLinks.website || "",
        x: wikiLinks.x || "",
        status: "published",
        episode: nextEpisodeNumber(guests),
        episodeSlug: slug,
        youtubeId: item.id,
        tiktokIds: [],
        quote: "",
        bio: fetchGuestHeadshot.lastBio || "",
        date: item.publishedAt ? item.publishedAt.slice(0, 10) : "",
        episodeTitle: item.title,
        duration: item.duration || "",
        ...(photo ? {} : { needsPhoto: true }),
      };
      mkdirSync(join(ROOT, "episodes", slug), { recursive: true });
      writeFileSync(join(ROOT, "episodes", slug, "index.html"), newEpisodePageHtml(guest));
      guests.push(guest);
      published.push(guest);
      log(`auto-published ${slug}${photo ? "" : " (monogram)"}`);
    } else {
      const guest = {
        slug,
        name,
        role: "",
        photo: `images/guest-${slug}.svg`,
        linkedin: "",
        website: "",
        status: "upcoming",
        episode: "Coming Soon",
        episodeSlug: "",
        youtubeId: item.id,
        tiktokIds: [],
        x: "",
        quote: "",
        bio: "",
        date: item.publishedAt ? item.publishedAt.slice(0, 10) : "",
        needsReview: true,
        needsPhoto: true,
      };
      writeFileSync(join(ROOT, "images", `guest-${slug}.svg`), guestPlaceholderSvg(name || "PBN"));
      guests.push(guest);
      drafts.push(guest);
    }
    knownIds.add(item.id);
  }
  if (!drafts.length && !published.length) return [];
  writeFileSync(join(ROOT, "data/guests.json"), JSON.stringify(guestsCfg, null, 2) + "\n");
  if (drafts.length) log(`added episode drafts: ${drafts.map((draft) => draft.slug).join(", ")}`);
  return [...drafts, ...published];
}

function newEpisodePageHtml(g) {
  const episodeTitle = String(g.episodeTitle || "").trim();
  const pageTitle = `${g.name} - Pale Blue Nexus ${g.episode}`;
  const description = derivedEpisodeDescription(g);
  const canonical = `https://palebluenexus.com/episodes/${g.episodeSlug}/`;
  const image = `https://img.youtube.com/vi/${g.youtubeId}/maxresdefault.jpg`;
  const episodeSchema = episodeStructuredData(g);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${esc(pageTitle)}</title>
  <link rel="canonical" href="${esc(canonical)}" />
  <meta name="description" content="${esc(description)}" />
  <meta property="og:title" content="${esc(pageTitle)}" /><meta property="og:description" content="${esc(description)}" /><meta property="og:type" content="video.episode" /><meta property="og:url" content="${esc(canonical)}" /><meta property="og:image" content="${esc(image)}" />
  <meta name="twitter:card" content="summary_large_image" /><meta name="twitter:title" content="${esc(pageTitle)}" /><meta name="twitter:description" content="${esc(description)}" /><meta name="twitter:image" content="${esc(image)}" />
  ${episodeSeoHeadHtml(g)}
  <link rel="preconnect" href="https://fonts.googleapis.com" /><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin /><link href="https://fonts.googleapis.com/css2?family=Montserrat:wght@300;400;500;600;700&amp;family=Cormorant+Garamond:ital,wght@0,400;0,500;0,600;1,400;1,500&amp;family=Inter:wght@300;400;500;600&amp;display=swap" rel="stylesheet" />
  <script type="application/ld+json">${JSON.stringify(episodeSchema).replace(/</g, "\\u003c")}</script>
  <link rel="icon" type="image/png" href="/images/favicon.png" />
  <style>
    *,*::before,*::after{box-sizing:border-box;margin:0;padding:0}:root{--bg:#04060e;--border:rgba(255,255,255,.06);--gold:#D4A84B;--secondary:#A6D2E6;--muted:rgba(146,196,222,.7)}html{scroll-behavior:smooth}body{font-family:Montserrat,sans-serif;background:var(--bg);color:#fff;line-height:1.7}nav{position:fixed;top:0;left:0;right:0;z-index:2;padding:1.25rem 2.5rem}nav.scrolled{background:rgba(4,6,14,.85);backdrop-filter:blur(20px);border-bottom:1px solid var(--border)}.nav-logo{display:flex}.nav-logo img{height:40px}.section-container{max-width:900px;margin:auto;padding:0 2rem}section{padding:7rem 2rem}.eyebrow{font-size:.75rem;font-weight:600;letter-spacing:.2em;text-transform:uppercase;color:var(--gold);display:block;margin-bottom:1rem}h1,h2{font-family:"Cormorant Garamond",serif;line-height:1.15}h1{font-size:clamp(2rem,4vw,2.8rem);margin-bottom:1rem}h2{font-size:2.4rem;margin-bottom:1rem}.hero{min-height:60vh;display:flex;align-items:flex-end;padding:8rem 0 4rem}.photo{width:120px;height:120px;border-radius:50%;object-fit:cover;border:2px solid var(--gold);margin-bottom:1.5rem}.meta{display:flex;gap:1.5rem;color:var(--muted);font-size:.85rem;margin:1rem 0 1.5rem}.share{display:inline-flex;padding:.5rem 1rem;border:1px solid var(--border);border-radius:100px;color:var(--secondary);text-decoration:none;font-size:.8rem}.embed{aspect-ratio:16/9;border-radius:12px;overflow:hidden;border:1px solid var(--border)}iframe{width:100%;height:100%;border:0}.bio{color:var(--secondary);max-width:640px}footer{padding:3rem 2rem;text-align:center;border-top:1px solid var(--border);color:var(--muted);font-size:.85rem}.fade{animation:fade .8s ease forwards}@keyframes fade{from{opacity:0;transform:translateY(20px)}to{opacity:1;transform:none}}@media(max-width:600px){nav{padding:1rem 1.25rem}.section-container{padding:0 1rem}section{padding-left:1rem;padding-right:1rem}}
  </style>
</head>
<body><nav id="nav"><a href="/" class="nav-logo"><img src="/images/pbn-logo.png" alt="Pale Blue Nexus" /></a></nav>
  <section class="hero"><div class="section-container"><div class="fade"><div role="navigation" aria-label="Breadcrumb" class="ep-breadcrumb" style="margin-bottom:1.25rem;font-size:.8rem;letter-spacing:.05em"><a href="/guests/" style="color:#D4A84B;text-decoration:none">Guests</a><span style="color:rgba(166,210,230,.5);margin:0 .5rem">/</span><span style="color:#A6D2E6">${esc(g.name)}</span></div><span class="section-eyebrow eyebrow">${esc(g.episode)}</span><img class="guest-photo photo" src="../../${esc(g.photo)}" alt="${esc(g.name)}" /><h1>${esc(g.name)}</h1><p style="font-size:1.1rem;color:var(--secondary);max-width:600px">${esc(episodeTitle)}</p><div class="episode-meta meta"><span>${esc(g.episode)}</span></div><a class="share-btn share" href="https://www.youtube.com/watch?v=${esc(g.youtubeId)}" target="_blank" rel="noopener noreferrer">Watch on YouTube</a></div></div></section>
  <section style="background:linear-gradient(180deg,rgba(10,14,28,1) 0%,var(--bg) 100%)"><div class="section-container"><span class="section-eyebrow eyebrow fade">About the Guest</span><h2 class="fade">${esc(g.name)}.</h2>${bioParagraphsHtml(g.bio)}</div></section>
  <!-- AUTO-EP-KIT:start --><!-- AUTO-EP-KIT:end -->
  ${episodeVideoHtml(g)}
  <footer><p>Pale Blue Nexus. Making sense of the future, from right here.</p></footer><script>window.addEventListener('scroll',()=>document.getElementById('nav').classList.toggle('scrolled',window.scrollY>50));</script>
  ${episodePlayerScript()}
</body></html>
`;
}

function removeDuplicateGuestVideos(guests) {
  const ownerById = new Map();
  const kept = [];
  let removed = 0;

  for (const guest of guests) {
    if (!guest.youtubeId) {
      kept.push(guest);
      continue;
    }

    const existing = ownerById.get(guest.youtubeId);
    if (!existing) {
      ownerById.set(guest.youtubeId, guest);
      kept.push(guest);
      continue;
    }

    if (existing.needsReview && !guest.needsReview) {
      kept[kept.indexOf(existing)] = guest;
      ownerById.set(guest.youtubeId, guest);
      removed += 1;
    } else if (guest.needsReview) {
      removed += 1;
    } else {
      kept.push(guest);
      log(`warning: duplicate curated guest video id ${guest.youtubeId}`);
    }
  }

  guests.splice(0, guests.length, ...kept);
  return removed;
}

/* ----------------------------------------------------------- html rendering */

const PLATFORM_LABEL = { youtube: "YouTube", tiktok: "TikTok" };

function reachTotal(item) {
  const listens = item.platform === "youtube" ? (item.listens || 0) : 0;
  return (item.views || 0) + listens;
}

function cardHtml(item, { rank } = {}) {
  const listens = item.platform === "youtube" ? (item.listens || 0) : 0;
  const total = (item.views || 0) + listens;
  let metric;
  if (total > 0) {
    metric = `${fmtViews(total)} ${listens > 0 ? "views & listens" : "views"}`;
  } else {
    metric = item.duration || "";
  }
  const badge = PLATFORM_LABEL[item.platform] || item.platform;
  const rankHtml = rank ? `<span class="feed-rank">#${rank}</span>` : "";
  const thumb = item.thumb || (item.platform === "youtube" ? `https://i.ytimg.com/vi/${item.id}/hqdefault.jpg` : "");
  const thumbUrl = /^https?:\/\//i.test(thumb) || thumb.startsWith("/")
    ? thumb
    : `/${thumb.replace(/^\.?\//, "")}`;
  const portrait = item.platform === "tiktok";
  const thumbInner = !thumb
    ? `<span class="feed-thumb-placeholder">Thumbnail unavailable</span>`
    : portrait
    ? `<span class="feed-thumb-bg" style="background-image:url('${esc(thumbUrl)}')"></span>
            <img class="feed-thumb-portrait" src="${esc(thumbUrl)}" alt="${esc(item.title)}" loading="lazy" />`
    : `<img src="${esc(thumbUrl)}" alt="${esc(item.title)}" loading="lazy" />`;
  return `        <a href="${esc(item.url)}" target="_blank" rel="noopener noreferrer" class="feed-card fade-up">
          <div class="feed-thumb${portrait ? " feed-thumb-vertical" : ""}">
            ${thumbInner}
            ${rankHtml}
            <span class="feed-badge feed-badge-${item.platform}">${badge}</span>
          </div>
          <p class="feed-title">${esc(item.title)}</p>
          <p class="feed-meta">${esc(metric)}</p>
        </a>`;
}

function transcriptFileForSlug(slug) {
  const candidates = [
    `${slug}.en.srt`,
    `${slug}.srt`,
    `${slug}.srt.en.srt`,
    `${slug}.en.vtt`,
    `${slug}.vtt`,
    `${slug}.txt`,
  ];
  return candidates.find((candidate) =>
    existsSync(join(ROOT, "transcripts", candidate)),
  ) || "";
}

function transcriptHrefForSlug(slug) {
  const filename = transcriptFileForSlug(slug);
  return filename ? `../../transcripts/${filename}` : "";
}

function transcriptPathForSlug(slug) {
  const filename = transcriptFileForSlug(slug);
  return filename ? join(ROOT, "transcripts", filename) : "";
}

function transcriptParagraphs(slug) {
  const segments = parseTranscriptSegments(slug);
  if (!segments.length) return [];
  const text = segments.map((segment) => segment.text).join(" ").replace(/\s+/g, " ").trim();
  if (!text) return [];
  const chunkToParagraphs = (chunk) => {
    if (chunk.length <= 600) return [chunk];
    const sentences = chunk.match(/[^.!?]+[.!?]+|\S.+$/g) || [chunk];
    const paragraphs = [];
    for (let index = 0; index < sentences.length; index += 4) {
      paragraphs.push(sentences.slice(index, index + 4).join(" ").trim());
    }
    return paragraphs.filter(Boolean);
  };
  const chunks = text.includes(">>")
    ? text.split(/\s*>>\s*/).map((chunk) => chunk.trim()).filter(Boolean)
    : [text];
  return chunks.flatMap(chunkToParagraphs);
}

function parseTranscriptSegments(slug) {
  const path = transcriptPathForSlug(slug);
  if (!path || path.endsWith(".txt")) return [];
  const blocks = readFileSync(path, "utf8").split(/\r?\n\s*\r?\n/);
  const segments = [];
  for (const block of blocks) {
    const lines = block.split(/\r?\n/);
    const timecodeIndex = lines.findIndex((line) =>
      /(\d{2}):(\d{2}):(\d{2})[,.](\d{3})\s*--(?:>|&gt;)/.test(line),
    );
    if (timecodeIndex < 0) continue;
    const match = lines[timecodeIndex].match(/(\d{2}):(\d{2}):(\d{2})[,.](\d{3})\s*--(?:>|&gt;)/);
    if (!match) continue;
    const start = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
    const text = lines
      .slice(timecodeIndex + 1)
      .join(" ")
      .trim();
    if (text) segments.push({ start, text });
  }
  return segments;
}

const ATTRIBUTION_STOPWORDS = new Set(
  [
    "a", "about", "after", "all", "also", "an", "and", "are", "as", "at", "be",
    "because", "been", "being", "but", "by", "can", "did", "do", "does", "for",
    "from", "get", "got", "had", "has", "have", "he", "her", "here", "him", "his",
    "how", "i", "if", "in", "into", "is", "it", "its", "just", "like", "make",
    "more", "most", "my", "no", "not", "now", "of", "on", "one", "or", "our",
    "out", "said", "she", "so", "some", "that", "the", "their", "them", "there",
    "they", "this", "to", "up", "us", "was", "we", "were", "what", "when", "where",
    "which", "who", "will", "with", "would", "you", "your",
  ],
);

function attributionTokenCounts(text) {
  const counts = new Map();
  const tokens = attributionTokenSequence(text);
  for (const token of tokens) {
    counts.set(token, (counts.get(token) || 0) + 1);
  }
  return counts;
}

function attributionTokenSequence(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .match(/[a-z][a-z0-9'-]{2,}/g)
    ?.filter((token) => !ATTRIBUTION_STOPWORDS.has(token))
    .map((token) => token.replace(/^['-]+|['-]+$/g, ""))
    .filter(Boolean) || [];
}

function transcriptDocuments(publishedGuests) {
  return publishedGuests
    .map((guest) => {
      const segments = parseTranscriptSegments(guest.episodeSlug);
      if (!segments.length) return null;
      const tokens = attributionTokenSequence(segments.map((segment) => segment.text).join(" "));
      return {
        guest,
        passages: Array.from(
          { length: Math.ceil(tokens.length / 50) },
          (_, index) => tokens.slice(index * 50, index * 50 + 100),
        ).filter((passage) => passage.length),
      };
    })
    .filter(Boolean);
}

function transcriptAttributionScores(title, documents) {
  const captionCounts = attributionTokenCounts(title);
  if (!captionCounts.size || !documents.length) return [];
  const passageDocuments = documents.flatMap((document) => document.passages);
  const documentFrequency = new Map();
  for (const passage of passageDocuments) {
    for (const token of new Set(passage)) {
      documentFrequency.set(token, (documentFrequency.get(token) || 0) + 1);
    }
  }
  const totalPassages = passageDocuments.length;
  const averageLength = passageDocuments.reduce((sum, passage) => sum + passage.length, 0) / totalPassages;
  const k1 = 1.2;
  const b = 0.75;
  return documents
    .map((document) => {
      const score = Math.max(...document.passages.map((passage) => {
        const counts = new Map();
        for (const token of passage) counts.set(token, (counts.get(token) || 0) + 1);
        return [...captionCounts].reduce((sum, [token]) => {
          const count = counts.get(token) || 0;
          if (!count) return sum;
          const idf = Math.log(
            1 + (totalPassages - (documentFrequency.get(token) || 0) + 0.5)
              / ((documentFrequency.get(token) || 0) + 0.5),
          );
          return sum + idf * ((count * (k1 + 1)) / (
            count + k1 * (1 - b + b * passage.length / averageLength)
          ));
        }, 0);
      }));
      return {
        guest: document.guest,
        score,
      };
    })
    .sort((a, b) => b.score - a.score);
}

function episodeDateWithinWindow(item, guest) {
  const publishedAt = Date.parse(item.publishedAt || "");
  if (!Number.isFinite(publishedAt) || !/^\d{4}-\d{2}-\d{2}$/.test(String(guest.date || ""))) {
    return false;
  }
  return Math.abs(publishedAt - Date.parse(`${guest.date}T00:00:00Z`)) / 86400000 <= 6;
}

function uniqueGuestNameMatch(item, publishedGuests, transcriptDocs) {
  const title = item.title || "";
  const matches = new Set();
  for (const guest of publishedGuests) {
    const nameKey = guestNameKey(guest.name);
    if (!nameKey) continue;
    const tokens = [...new Set(nameKey.split(/\s+/))];
    if (tokens.some((token) => new RegExp(`\\b${escapeRegExp(token)}\\b`, "i").test(title || ""))) {
      matches.add(guest.slug);
    }
  }
  if (matches.size !== 1) return null;
  const slug = [...matches][0];
  const [best] = transcriptAttributionScores(title, transcriptDocs);
  const guest = publishedGuests.find((candidate) => candidate.slug === slug);
  return best?.guest.slug === slug || episodeDateWithinWindow(item, guest) ? slug : null;
}

function fullGuestNameMatch(title, publishedGuests) {
  const matches = publishedGuests.filter((guest) => {
    const parts = guestNameKey(guest.name).split(/\s+/).filter(Boolean).map(escapeRegExp);
    if (!parts.length) return false;
    return new RegExp(`\\b${parts.join("\\s+")}\\b`, "i").test(title || "");
  });
  return matches.length === 1 ? matches[0].slug : null;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function directYoutubeGuestMatch(title, publishedGuests) {
  const ids = [...String(title || "").matchAll(
    /(?:youtu\.be\/|youtube\.com\/(?:watch\?v=|embed\/))([A-Za-z0-9_-]{11})/gi,
  )].map((match) => match[1]);
  const matches = publishedGuests.filter((guest) => ids.includes(String(guest.youtubeId)));
  return matches.length === 1 ? matches[0].slug : null;
}

function explicitMentionGuestMatch(item, publishedGuests) {
  const normalizeMention = (value) => String(value).toLowerCase().replace(/[^a-z0-9]/g, "");
  const mentions = new Set((item._tiktokMentions || []).map(normalizeMention));
  if (!mentions.size) return null;
  const matches = publishedGuests.filter((guest) => {
    const compactName = normalizeMention(guestNameKey(guest.name));
    return mentions.has(normalizeMention(guest.slug)) || (compactName && mentions.has(compactName));
  });
  return matches.length === 1 ? matches[0].slug : null;
}

function attributionHash(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function readAttributionCache() {
  const path = join(ROOT, "data", "attribution-cache.json");
  if (!existsSync(path)) return {};
  try {
    const data = JSON.parse(readFileSync(path, "utf8"));
    return data && typeof data === "object" ? data : {};
  } catch {
    return {};
  }
}

function writeAttributionCache(cache) {
  mkdirSync(join(ROOT, "data"), { recursive: true });
  writeFileSync(
    join(ROOT, "data", "attribution-cache.json"),
    JSON.stringify(cache, null, 2) + "\n",
  );
}

function parseJsonArray(text) {
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(text.slice(start, end + 1));
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function classifyUnattributedWithClaude(items, publishedGuests, cache) {
  const pending = items.filter((item) => item.platform === "tiktok" && !item.guestSlug);
  if (!pending.length) return;
  const roster = publishedGuests.map((guest) => ({
    slug: guest.slug,
    name: guest.name,
    episodeTitle: guest.episodeTitle || "",
    role: guest.role || "",
    summary: guest.bio || "",
  }));
  const rosterHash = attributionHash({
    promptVersion: TIKTOK_ATTRIBUTION_PROMPT_VERSION,
    roster,
  });
  const cached = [];
  const needsClassifying = [];
  for (const item of pending) {
    const inputHash = attributionHash({
      rosterHash,
      id: item.id,
      caption: item.title,
      create_time: item.publishedAt || null,
    });
    const entry = cache[item.id];
    if (entry?.inputHash === inputHash && entry.confidence === "high" && entry.guestSlug) {
      item.guestSlug = entry.guestSlug;
      cached.push(item.id);
    } else if (entry?.inputHash !== inputHash) {
      needsClassifying.push(item);
    }
  }
  if (!needsClassifying.length) {
    if (cached.length) log(`reused cached TikTok attributions: ${cached.length}`);
    return;
  }
  if (!process.env.ANTHROPIC_API_KEY) {
    log("skipping TikTok Claude attribution: ANTHROPIC_API_KEY is not set");
    return;
  }
  const prompt = `Classify each podcast TikTok caption to the single most likely guest from the roster. Return ONLY a JSON array with {"id":"...","guestSlug":"roster slug or null","confidence":"high|medium|low","evidence":"brief evidence"}. Use null unless the evidence is specific; never guess from generic AI or startup language. Accept a guest only when confidence is high.\n\nROSTER:\n${JSON.stringify(roster)}\n\nCLIPS:\n${JSON.stringify(needsClassifying.map((item) => ({ id: item.id, caption: item.title })))}`
    .trim();
  try {
    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": process.env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "claude-sonnet-5",
        max_tokens: 3500,
        thinking: { type: "disabled" },
        messages: [{ role: "user", content: prompt }],
      }),
    });
    if (!response.ok) {
      log(`TikTok Claude attribution failed -> HTTP ${response.status}`);
      return;
    }
    const data = await response.json();
    const text = Array.isArray(data?.content)
      ? data.content.filter((block) => block?.type === "text").map((block) => block.text).join("\n")
      : "";
    const predictions = parseJsonArray(text);
    if (!predictions) {
      log("TikTok Claude attribution returned malformed JSON; leaving clips unattributed");
      return;
    }
    const validSlugs = new Set(publishedGuests.map((guest) => guest.slug));
    for (const prediction of predictions) {
      const item = needsClassifying.find((candidate) => candidate.id === String(prediction?.id || ""));
      if (!item) continue;
      const inputHash = attributionHash({
        rosterHash,
        id: item.id,
        caption: item.title,
        create_time: item.publishedAt || null,
      });
      const guestSlug = validSlugs.has(prediction.guestSlug) ? prediction.guestSlug : null;
      const confidence = String(prediction.confidence || "low").toLowerCase();
      cache[item.id] = {
        guestSlug,
        confidence,
        evidence: String(prediction.evidence || "").slice(0, 240),
        model: "claude-sonnet-5",
        inputHash,
        promptVersion: TIKTOK_ATTRIBUTION_PROMPT_VERSION,
        updatedAt: new Date().toISOString(),
      };
      if (confidence === "high" && guestSlug) item.guestSlug = guestSlug;
    }
    writeAttributionCache(cache);
    log(`classified TikTok clips with Claude: ${needsClassifying.length}`);
  } catch (error) {
    log(`TikTok Claude attribution failed: ${error.message}; leaving clips unattributed`);
  }
}

async function attributeTikTokGuests(items, guests) {
  const publishedGuests = guests.filter((guest) => guest.status === "published");
  const transcriptDocs = transcriptDocuments(publishedGuests);
  const cache = readAttributionCache();
  for (const item of items) {
    if (item.platform !== "tiktok" || item.guestSlug) continue;
    const fullNameSlug = fullGuestNameMatch(item.title, publishedGuests);
    if (fullNameSlug) {
      item.guestSlug = fullNameSlug;
      continue;
    }
    const nameSlug = uniqueGuestNameMatch(item, publishedGuests, transcriptDocs);
    if (nameSlug) {
      item.guestSlug = nameSlug;
      continue;
    }
    const directYoutubeSlug = directYoutubeGuestMatch(item.title, publishedGuests);
    const mentionSlug = explicitMentionGuestMatch(item, publishedGuests);
    const deterministic = [directYoutubeSlug, mentionSlug].filter(Boolean);
    if (new Set(deterministic).size === 1) {
      item.guestSlug = deterministic[0];
      continue;
    }
    const scores = transcriptAttributionScores(item.title, transcriptDocs);
    const [best, second] = scores;
    if (
      best
      && best.score >= TIKTOK_TRANSCRIPT_SCORE_MIN
      && best.score - (second?.score || 0) >= TIKTOK_TRANSCRIPT_MARGIN_MIN
    ) {
      item.guestSlug = best.guest.slug;
      continue;
    }
  }
  await classifyUnattributedWithClaude(items, publishedGuests, cache);
  for (const item of items) {
    if (item._tiktokMentions) delete item._tiktokMentions;
  }
}

function secToClock(t) {
  const total = Math.max(0, Math.floor(Number(t) || 0));
  const seconds = total % 60;
  const totalMinutes = Math.floor(total / 60);
  const minutes = totalMinutes % 60;
  const hours = Math.floor(totalMinutes / 60);
  return hours
    ? `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`
    : `${totalMinutes}:${String(seconds).padStart(2, "0")}`;
}

const INSIGHT_TIMESTAMP_TOLERANCE_SECONDS = 5;
const INSIGHT_MIN_GAP_SECONDS = 45;

function normalizeInsightMoments(parsed, segments) {
  if (!Array.isArray(parsed) || !Array.isArray(segments) || !segments.length) return [];
  const maxStart = segments[segments.length - 1].start;
  const normalized = parsed
    .map((item) => {
      const rawTimestamp = Number(item?.t);
      if (!Number.isFinite(rawTimestamp) || rawTimestamp < 0 || rawTimestamp > maxStart) {
        return null;
      }
      let nearest = null;
      let nearestDistance = Infinity;
      for (const segment of segments) {
        const distance = Math.abs(segment.start - rawTimestamp);
        if (distance < nearestDistance) {
          nearest = segment;
          nearestDistance = distance;
        }
      }
      if (!nearest || nearestDistance > INSIGHT_TIMESTAMP_TOLERANCE_SECONDS) {
        return null;
      }
      return {
        t: nearest.start,
        title: String(item?.title || "").trim().slice(0, 80),
        insight: String(item?.insight || "").trim().slice(0, 200),
      };
    })
    .filter((item) => item && item.title && item.insight)
    .sort((a, b) => a.t - b.t);
  const spaced = [];
  for (const item of normalized) {
    const previous = spaced[spaced.length - 1];
    if (previous && item.t - previous.t < INSIGHT_MIN_GAP_SECONDS) continue;
    spaced.push(item);
  }
  return spaced.slice(0, 8);
}

async function generateInsights(youtubeId, segments) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key || !segments.length) return [];
  const transcript = segments
    .map((segment) => `[t=${segment.start}s | ${secToClock(segment.start)}] ${segment.text}`)
    .join("\n");
  const prompt = `Act as an editor creating chapter markers for a podcast promo page. From the timestamped transcript below, pick the 6 most compelling, substantive moments (key insights, strong quotes, turning points), spread across the episode. Return ONLY a JSON array (no prose, no code fences). Each element must be {"t": <integer seconds; MUST equal or be within 5 seconds of a timestamp that appears in the transcript>, "title": <hook, <=60 chars>, "insight": <one sentence, <=160 chars, what is actually said>}. Order ascending by t and keep selected moments at least 45 seconds apart.\n\n${transcript}`;
  let best = [];
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "x-api-key": key,
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "claude-sonnet-5",
          max_tokens: 1500,
          messages: [{ role: "user", content: prompt }],
        }),
      });
      if (!response.ok) {
        log(`insights fetch failed for ${youtubeId} -> HTTP ${response.status}`);
        continue;
      }
      const data = await response.json();
      const textBlock = Array.isArray(data?.content)
        ? data.content.find((block) => block?.type === "text")
        : null;
      const text = String(textBlock?.text || "");
      const start = text.indexOf("[");
      const end = text.lastIndexOf("]");
      if (start < 0 || end <= start) continue;
      const moments = normalizeInsightMoments(
        JSON.parse(text.slice(start, end + 1)),
        segments,
      );
      if (moments.length > best.length) best = moments;
      if (best.length >= 6) break;
    } catch {
      // Try one bounded retry for malformed or low-yield model responses.
    }
  }
  return best;
}

function readInsights(slug) {
  const path = join(ROOT, "data", "insights", `${slug}.json`);
  if (!existsSync(path)) return [];
  try {
    const data = JSON.parse(readFileSync(path, "utf8"));
    return Array.isArray(data?.moments) ? data.moments : [];
  } catch {
    return [];
  }
}

let crc32Table;

function crc32(buf) {
  if (!crc32Table) {
    crc32Table = Array.from({ length: 256 }, (_, index) => {
      let value = index;
      for (let bit = 0; bit < 8; bit += 1) {
        value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
      }
      return value >>> 0;
    });
  }
  let checksum = 0xffffffff;
  for (const byte of buf) checksum = crc32Table[(checksum ^ byte) & 0xff] ^ (checksum >>> 8);
  return (checksum ^ 0xffffffff) >>> 0;
}

function zipSync(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const compressed = deflateRawSync(data);
    const header = Buffer.alloc(30 + name.length);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0, 6);
    header.writeUInt16LE(8, 8);
    header.writeUInt16LE(0, 10);
    header.writeUInt16LE(0, 12);
    header.writeUInt32LE(crc32(data), 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(name.length, 26);
    header.writeUInt16LE(0, 28);
    name.copy(header, 30);
    localParts.push(header, compressed);

    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    centralParts.push(central);
    offset += header.length + compressed.length;
  }
  const centralDirectory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralDirectory, end]);
}

function xmlEsc(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function buildDocx(title, paragraphs) {
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`;
  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`;
  const titleParagraph = `<w:p><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">${xmlEsc(title)}</w:t></w:r></w:p>`;
  const body = paragraphs
    .map((paragraph) => `<w:p><w:r><w:t xml:space="preserve">${xmlEsc(paragraph)}</w:t></w:r></w:p>`)
    .join("");
  const document = `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${titleParagraph}${body}<w:sectPr/></w:body></w:document>`;
  return zipSync([
    { name: "[Content_Types].xml", data: Buffer.from(contentTypes) },
    { name: "_rels/.rels", data: Buffer.from(rels) },
    { name: "word/document.xml", data: Buffer.from(document) },
  ]);
}

function writeTranscriptDerivatives(slug, title) {
  const txtPath = join(ROOT, "transcripts", `${slug}.txt`);
  const docxPath = join(ROOT, "transcripts", `${slug}.docx`);
  if (existsSync(txtPath) && existsSync(docxPath)) return false;
  const paragraphs = transcriptParagraphs(slug);
  if (!paragraphs.length) return false;
  mkdirSync(join(ROOT, "transcripts"), { recursive: true });
  if (!existsSync(txtPath)) writeFileSync(txtPath, `${title}\n\n${paragraphs.join("\n\n")}\n`);
  if (!existsSync(docxPath)) writeFileSync(docxPath, buildDocx(title, paragraphs));
  return true;
}

function transcriptFormatsForSlug(slug) {
  const formats = [];
  const filename = transcriptFileForSlug(slug);
  if (/\.(?:srt|vtt)$/i.test(filename)) {
    formats.push({ label: "SRT", href: `../../transcripts/${filename}` });
  }
  if (existsSync(join(ROOT, "transcripts", `${slug}.txt`))) {
    formats.push({ label: "TXT", href: `../../transcripts/${slug}.txt` });
  }
  if (existsSync(join(ROOT, "transcripts", `${slug}.docx`))) {
    formats.push({ label: "Word", href: `../../transcripts/${slug}.docx` });
  }
  return formats;
}

function msToSrtTime(ms) {
  const totalMilliseconds = Math.max(0, Number(ms) || 0);
  const milliseconds = totalMilliseconds % 1000;
  const totalSeconds = Math.floor(totalMilliseconds / 1000);
  const seconds = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const minutes = totalMinutes % 60;
  const hours = Math.floor(totalMinutes / 60);
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")},${String(milliseconds).padStart(3, "0")}`;
}

async function fetchTranscriptSrt(youtubeId) {
  const key = process.env.SUPADATA_API_KEY;
  if (!key) return null;

  const headers = { "x-api-key": key };
  const url = `https://api.supadata.ai/v1/transcript?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${youtubeId}`)}&lang=en&mode=auto`;
  let response = await fetch(url, { headers });
  if (!response.ok) {
    log(`transcript fetch failed for ${youtubeId} -> HTTP ${response.status}`);
    return null;
  }

  let payload = await response.json();
  if (!Array.isArray(payload?.content) && payload?.jobId) {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      response = await fetch(
        `https://api.supadata.ai/v1/transcript/${encodeURIComponent(payload.jobId)}`,
        { headers },
      );
      if (!response.ok) {
        log(`transcript fetch failed for ${youtubeId} -> HTTP ${response.status}`);
        return null;
      }
      payload = await response.json();
      if (Array.isArray(payload?.content) || payload?.status === "completed") break;
      if (payload?.status === "failed") return null;
    }
  }

  if (!Array.isArray(payload?.content) || !payload.content.length) return null;
  return payload.content
    .map((segment, index) => {
      const start = Number(segment?.offset) || 0;
      const end = start + (Number(segment?.duration) || 0);
      return `${index + 1}\n${msToSrtTime(start)} --> ${msToSrtTime(end)}\n${String(segment?.text || "")}\n`;
    })
    .join("\n");
}

async function backfillMissingTranscripts(guests) {
  if (!process.env.SUPADATA_API_KEY) {
    log("skipping transcript backfill: SUPADATA_API_KEY is not set");
    return;
  }
  const episodeGuests = guests.filter(
    (guest) => guest.status === "published" && guest.episodeSlug && guest.youtubeId && isPublicGuest(guest),
  );
  const fetched = [];
  for (const guest of episodeGuests) {
    if (transcriptHrefForSlug(guest.episodeSlug)) continue;
    try {
      const srt = await fetchTranscriptSrt(guest.youtubeId);
      if (!srt) continue;
      mkdirSync(join(ROOT, "transcripts"), { recursive: true });
      writeFileSync(join(ROOT, "transcripts", `${guest.episodeSlug}.en.srt`), srt);
      fetched.push(guest.episodeSlug);
      log(`fetched transcript for ${guest.slug}`);
    } catch (error) {
      log(`transcript fetch failed for ${guest.slug}: ${error.message}`);
    }
  }
  log(fetched.length ? `fetched transcripts: ${fetched.join(", ")}` : "no new transcripts fetched");
}

function episodeEditorialHtml(g, { why, topics = [], quotes = [], faqs = [] } = {}) {
  return [
    why && `      <div class="ep-editorial">
        <h2 class="ep-kit-heading">Why this matters</h2>
        <p>${esc(why)}</p>
      </div>`,
    topics.length && `      <div class="ep-editorial">
        <h2 class="ep-kit-heading">Topics covered</h2>
        <ul>${topics.map((topic) => `<li>${esc(topic)}</li>`).join("")}</ul>
      </div>`,
    quotes.length && `      <div class="ep-editorial">
        <h2 class="ep-kit-heading">Key quotes</h2>
${quotes.map(([seconds, topic, quote]) => `        <figure>
          <blockquote><p>“${esc(quote)}”</p></blockquote>
          <figcaption><a href="${esc(`https://www.youtube.com/watch?v=${g.youtubeId}&t=${seconds}s`)}">${esc(secToClock(seconds))} — ${esc(topic)}</a></figcaption>
        </figure>`).join("\n")}
      </div>`,
    faqs.length && `      <div class="ep-editorial" id="episode-faq">
        <h2 class="ep-kit-heading">Frequently asked questions</h2>
${faqs.map(([question, answer]) => `        <h3>${esc(question)}</h3>
        <p>${esc(answer)}</p>`).join("\n")}
      </div>`,
  ].filter(Boolean).join("\n");
}

function episodeKitHtml(g, { reach = {}, clips = [], insights = [], editorial } = {}) {
  const total = (reach.views || 0) + (reach.listens || 0);
  const combinedStat = total > 0 ? `${fmtViews(total)} ${reach.listens > 0 ? "views &amp; listens" : "views"} across tracked platforms` : "";
  const episodeUrl = `https://www.youtube.com/watch?v=${esc(g.youtubeId)}`;
  const editorialBlock = episodeEditorialHtml(g, editorial);
  const transcriptFormats = transcriptFormatsForSlug(g.episodeSlug);
  const guestLinks = [];
  if (g.website) {
    try {
      const websiteUrl = new URL(g.website);
      if (websiteUrl.protocol === "https:" || websiteUrl.protocol === "http:") {
        guestLinks.push({ href: g.website, label: websiteUrl.hostname.replace(/^www\./, "") });
      }
    } catch {}
  }
  if (g.linkedin && /^https?:\/\/(?:www\.)?linkedin\.com\/in\/[A-Za-z0-9._%\-]+\/?$/i.test(g.linkedin)) {
    guestLinks.push({ href: g.linkedin, label: "LinkedIn" });
  }
  if (g.x && /^https:\/\/x\.com\/[A-Za-z0-9_]{1,15}\/?$/i.test(g.x)) {
    guestLinks.push({ href: g.x, label: "X" });
  }
  const guestLinksBlock = guestLinks.length
    ? `<div class="ep-kit-guest-links ep-kit-guest-links--top fade-up">
        <span class="ep-kit-links-label">More from ${esc(g.name)}</span>
${guestLinks.map((link) => `        <a href="${esc(link.href)}" target="_blank" rel="noopener noreferrer" class="share-btn share ep-kit-guest-link">${esc(link.label)}</a>`).join("\n")}
      </div>`
    : "";
  const momentsBlock = insights.length
    ? `<div class="ep-kit-moments">
        <h2 class="ep-kit-heading">Key moments</h2>
        <div class="ep-kit-moment-list">
${insights.map((moment) => `          <a href="${esc(`https://www.youtube.com/watch?v=${g.youtubeId}&t=${moment.t}s`)}" target="_blank" rel="noopener noreferrer" class="ep-kit-moment">
            <span class="ep-kit-ts">${esc(secToClock(moment.t))}</span>
            <span class="ep-kit-moment-text"><span class="ep-kit-moment-title">${esc(moment.title)}</span><span class="ep-kit-moment-insight">${esc(moment.insight)}</span></span>
          </a>`).join("\n")}
        </div>
      </div>`
    : "";
  const transcriptBlock = transcriptFormats.length
    ? `<div class="ep-kit-transcripts fade-up"><span class="ep-kit-tx-label">Download transcript</span>${transcriptFormats.map((format) => `<a href="${esc(format.href)}" download class="share-btn share">${esc(format.label)}</a>`).join("")}</div>`
    : "";
  const clipBlocks = clips.length
    ? `<div class="ep-kit-clips">
        <h2 class="ep-kit-heading">Clips</h2>
        <div class="ep-kit-grid">
${clips.map((clip) => {
  const thumb = clip.thumb || `https://i.ytimg.com/vi/${clip.id}/hqdefault.jpg`;
  const thumbUrl = /^https?:\/\//i.test(thumb) || thumb.startsWith("/") ? thumb : `/${thumb.replace(/^\.?\//, "")}`;
  const platform = PLATFORM_LABEL[clip.platform] || clip.platform;
  return `          <a href="${esc(clip.url)}" target="_blank" rel="noopener noreferrer" class="ep-kit-card">
            <div class="ep-kit-thumb"><img src="${esc(thumbUrl)}" alt="${esc(clip.title)}" loading="lazy" /><span class="ep-kit-badge">${esc(platform)}</span></div>
            <div class="ep-kit-body"><p class="ep-kit-clip-title">${esc(clip.title)}</p><p class="ep-kit-clip-meta">${fmtViews(clip.views || 0)} views</p></div>
          </a>`;
}).join("\n")}
        </div>
      </div>`
    : "";
  return `
  <style>
    .ep-kit{padding:0 0 2rem}.ep-kit-shell{background:linear-gradient(180deg,rgba(10,14,28,1) 0%,#04060e 100%);border-top:1px solid rgba(255,255,255,0.08);border-bottom:1px solid rgba(255,255,255,0.08)}.ep-kit-row{display:flex;flex-wrap:wrap;align-items:center;gap:.75rem 1rem}.ep-kit-stat{color:#A6D2E6;font-size:1rem}.ep-kit-links,.ep-kit-guest-links{display:flex;flex-wrap:wrap;gap:.75rem;margin-top:1.25rem}.ep-kit-transcripts{display:flex;flex-wrap:wrap;align-items:center;gap:.6rem;margin-top:1rem}.ep-kit-tx-label{color:#A6D2E6;font-size:.8rem;letter-spacing:.02em}.ep-kit-guest-links--top{margin-top:0;margin-bottom:1.5rem;align-items:center}.ep-kit-links-label{flex-basis:100%;color:#A6D2E6;font-size:.72rem;letter-spacing:.14em;text-transform:uppercase;margin-bottom:.1rem}.ep-kit-guest-link{border-color:rgba(212,168,75,.55)}.ep-kit-moments{margin-top:2rem}.ep-kit-moment-list{display:flex;flex-direction:column;gap:.5rem;margin-top:1rem}.ep-kit-moment{display:flex;gap:.9rem;align-items:baseline;color:inherit;text-decoration:none;padding:.7rem .9rem;background:rgba(255,255,255,.03);border:1px solid rgba(255,255,255,0.08);border-radius:10px;transition:border-color .3s,transform .3s}.ep-kit-moment:hover{border-color:rgba(212,168,75,.5);transform:translateX(3px)}.ep-kit-ts{color:#D4A84B;font-variant-numeric:tabular-nums;font-size:.85rem;white-space:nowrap;min-width:3.2rem}.ep-kit-moment-text{display:flex;flex-direction:column;gap:.2rem}.ep-kit-moment-title{color:#fff;font-size:.9rem;font-weight:500}.ep-kit-moment-insight{color:rgba(166,210,230,0.75);font-size:.8rem;line-height:1.4}.ep-kit-heading{font-family:'Cormorant Garamond',Georgia,serif;font-size:2rem;line-height:1.15;margin-bottom:1rem}.ep-kit-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,190px));justify-content:center;gap:1rem;margin-top:1rem}.ep-kit-card{display:block;color:inherit;text-decoration:none;background:rgba(255,255,255,.03);border:1px solid rgba(255,255,255,0.08);border-radius:12px;overflow:hidden;transition:transform .3s,border-color .3s}.ep-kit-card:hover{transform:translateY(-3px);border-color:rgba(212,168,75,.5)}.ep-kit-thumb{aspect-ratio:3/4;position:relative;background:#0a0f1e}.ep-kit-thumb img{width:100%;height:100%;object-fit:cover;object-position:center top}.ep-kit-badge{position:absolute;left:.65rem;bottom:.65rem;background:rgba(4,6,14,.85);color:#7EB8DA;padding:.2rem .45rem;border-radius:999px;font-size:.65rem}.ep-kit-body{padding:.9rem .9rem 0}.ep-kit-clip-title{font-size:.82rem;line-height:1.4;color:#fff;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;line-clamp:2;max-height:2.8em;overflow:hidden}.ep-kit-clip-meta{font-size:.75rem;color:rgba(166,210,230,0.6);margin-top:.25rem;padding:.25rem 0 .9rem}
    .ep-editorial{max-width:68ch;margin-top:2rem}.ep-editorial ul{padding-inline-start:1.25em}.ep-editorial figure{margin:0 0 1rem;padding-inline-start:1rem;border-inline-start:2px solid #D4A84B}.ep-editorial blockquote{margin:0}.ep-editorial a{color:#A6D2E6}.ep-editorial h3{font-size:1rem;margin:1.25rem 0 .25rem}
  </style>
  <section class="ep-kit ep-kit-shell">
    <div class="section-container">
${guestLinksBlock ? `      ${guestLinksBlock}\n` : ""}${combinedStat ? `      <p class="ep-kit-stat fade-up">${combinedStat}</p>\n` : ""}      <div class="ep-kit-links fade-up">
        <a href="${episodeUrl}" target="_blank" rel="noopener noreferrer" class="share-btn share">Watch on YouTube</a>
        <a href="${SHOW_LINKS.apple}" target="_blank" rel="noopener noreferrer" class="share-btn share">Listen on Apple Podcasts</a>
        <a href="${SHOW_LINKS.spotify}" target="_blank" rel="noopener noreferrer" class="share-btn share">Listen on Spotify</a>
      </div>${transcriptBlock ? `\n      ${transcriptBlock}` : ""}${momentsBlock ? `\n      ${momentsBlock}` : ""}
${editorialBlock}${clipBlocks ? `\n      ${clipBlocks}` : ""}
    </div>
  </section>`;
}

function indexListSchema(name, entries) {
  const schema = {
    "@context": "https://schema.org",
    "@type": "ItemList",
    name,
    itemListElement: entries.map((item, index) => ({ "@type": "ListItem", position: index + 1, item })),
  };
  return `\n  <script type="application/ld+json">\n${JSON.stringify(schema, null, 2).replace(/</g, "\\u003c")}\n  </script>`;
}

function episodeIndexCardsHtml(guests, items) {
  return `\n${guests.map((g) => {
    const item = items.find((i) => i.id === g.youtubeId);
    const duration = g.duration || item?.duration || "";
    const thumb = `https://img.youtube.com/vi/${esc(g.youtubeId)}/hqdefault.jpg`;
    const meta = duration
      ? `<span>${esc(duration)}</span><span>&middot;</span><span>YouTube</span>`
      : "<span>YouTube</span>";
    return `        <a href="/episodes/${esc(g.episodeSlug)}/" class="episode-card fade-up">
          <div class="episode-thumb"><img src="${thumb}" alt="${esc(g.name)}: Pale Blue Nexus ${esc(g.episode)}" loading="lazy" /></div>
          <div class="episode-info"><p class="episode-number">${esc(g.episode)}</p><h3 class="episode-title">${esc(g.name)}</h3><p class="episode-desc">${esc(g.episodeTitle || item?.title || "")}</p><div class="episode-meta-row">${meta}</div></div>
        </a>`;
  }).join("\n")}`;
}

function latestDropsHtml(items) {
  const withDate = items.filter((i) => i.publishedAt);
  const latest = [...(withDate.length ? withDate : items)]
    .sort((a, b) => new Date(b.publishedAt || 0) - new Date(a.publishedAt || 0))
    .slice(0, LATEST_COUNT);

  return `
  <!-- ════════ LATEST DROPS (auto-generated) ════════ -->
  <section class="feed-section" id="latest-drops">
    <div class="section-container">
      <div class="fade-up" style="text-align:center;max-width:680px;margin:0 auto;">
        <span class="section-eyebrow">Latest Drops</span>
        <h2 class="section-heading">Fresh from the feed.</h2>
        <p class="section-subheading">New videos and clips from YouTube and TikTok, updated automatically.</p>
      </div>
      <div class="feed-grid">
${latest.map((i) => cardHtml(i)).join("\n")}
      </div>
    </div>
  </section>
`;
}

function topPerformingHtml(items) {
  const top = topPerformingItems(items, TOP_COUNT);

  return `
  <!-- ════════ TOP PERFORMING (auto-generated) ════════ -->
  <section class="feed-section feed-section-top" id="top-performing">
    <div class="section-container">
      <div class="fade-up" style="text-align:center;max-width:680px;margin:0 auto;">
        <span class="section-eyebrow">Top Performing</span>
        <h2 class="section-heading">The clips that travelled.</h2>
        <p class="section-subheading">Ranked by reach over time across platforms. The moments resonating most right now.</p>
      </div>
      <div class="feed-grid">
${top.map((i, idx) => cardHtml(i, { rank: idx + 1 })).join("\n")}
      </div>
    </div>
  </section>
`;
}

function topPerformingItems(items, count) {
  return [...items]
    .sort((a, b) => reachTotal(b) - reachTotal(a) || b.score - a.score)
    .slice(0, count);
}

// Channel-level totals across YouTube (regular + Shorts) and TikTok.
async function fetchChannelStats(ttPosts = []) {
  const stats = { generatedAt: new Date().toISOString() };

  const yt = await edFetch("/youtube/channel/detailed-info", { browseId: YT_CHANNEL_ID });
  const about = yt?.data?.metadata?.aboutChannelViewModel || {};
  stats.youtube = {
    views: parseCount(about.viewCountText),
    subscribersText: String(about.subscriberCountText || "").replace(/\s*subscribers?$/i, "").trim(),
    videos: parseInt(String(about.videoCountText || "").replace(/[^0-9]/g, ""), 10) || 0,
  };
  if (!about.viewCountText || !about.subscriberCountText) {
    throw new Error("youtube about block missing viewCountText/subscriberCountText");
  }

  const info = await edFetch("/tt/user/info", { username: TT_USERNAME });
  const s = info?.data?.stats || {};
  let ttViews = 0;
  for (const p of ttPosts) ttViews += p?.statistics?.play_count || 0;
  stats.tiktok = {
    views: ttViews,
    followers: s.followerCount || 0,
    videos: s.videoCount || ttPosts.length || 0,
  };

  stats.totalViews = stats.youtube.views + stats.tiktok.views;
  return stats;
}

function reachStats(stats, podcastTotal) {
  const videos = (stats.youtube?.videos || 0) + (stats.tiktok?.videos || 0);
  const totalReach = (stats.totalViews || 0) + podcastTotal;
  return [
    { n: fmtViews(totalReach), l: "Views &amp; listens across YouTube, TikTok &amp; podcast" },
    { n: esc(stats.youtube?.subscribersText || fmtViews(stats.youtube?.subscribers || 0)), l: "YouTube subscribers" },
    { n: String(videos), l: "Videos &amp; clips published" },
  ];
}

function mediaKitReachHtml(stats, podcastTotal) {
  return "\n" + reachStats(stats, podcastTotal)
    .map(({ n, l }) => `        <div><dt>${l}</dt><dd>${n}</dd></div>`).join("\n");
}

function mediaKitChannelsHtml(stats, podcast) {
  const channels = [
    { count: stats.youtube?.views, label: "YouTube views" },
    { count: stats.tiktok?.views, label: "TikTok views" },
    { count: podcast.totalStreams, label: "Podcast streams" },
  ];
  return "\n" + channels.filter(({ count }) => Number.isFinite(count))
    .map(({ count, label }) => `        <li>${label}: ${count.toLocaleString("en-US")}</li>`).join("\n");
}

// Cumulative reach band, injected high on the homepage.
function statsBandHtml(stats, podcastTotal = 0) {
  if (!stats) return "";
  const items = reachStats(stats, podcastTotal);
  return "\n      <div class=\"reach-grid\">\n" +
    items.map((i) => `        <div class="reach-item fade-up"><div class="reach-number">${i.n}</div><div class="reach-label">${i.l}</div></div>`).join("\n") +
    "\n      </div>";
}

// Subscriber + combined-views stats on the /book/ proof band.
function bookStatsHtml(stats, podcastTotal = 0) {
  if (!stats) return "";
  const subs = stats.youtube?.subscribersText || fmtViews(stats.youtube?.subscribers || 0);
  const totalReach = (stats.totalViews || 0) + podcastTotal;
  return "\n          " +
    `<div class="proof-item fade-up"><div class="proof-number">${esc(subs)}</div><div class="proof-label">YouTube subscribers</div></div>\n          ` +
    `<div class="proof-item fade-up"><div class="proof-number">${fmtViews(totalReach)}</div><div class="proof-label">Views &amp; listens across all channels and growing</div></div>`;
}

function bookTopHtml(items) {
  const top = topPerformingItems(items, 10);
  return `
  <!-- ════════ BOOKING PAGE TOP CLIPS (auto-generated) ════════ -->
  <section class="feed-section" id="best-clips">
    <div class="section-container">
      <div class="section-head fade-up">
        <span class="section-eyebrow">Best Moments</span>
        <h2 class="section-heading">The clips that travelled.</h2>
        <p class="section-subheading">A few conversations that found their audience across the feed.</p>
      </div>
      <div class="book-feed-strip">
${top.map((i, idx) => cardHtml(i, { rank: idx + 1 })).join("\n")}
      </div>
    </div>
  </section>
`;
}

function guestCardHtml(g, item, reach = {}, { isLatest = false } = {}) {
  const isPub = g.status === "published";
  const href = isPub && g.episodeSlug
    ? `/episodes/${g.episodeSlug}/`
    : (g.linkedin || g.website || (g.youtubeId ? `https://www.youtube.com/watch?v=${g.youtubeId}` : "#"));
  const ext = !(isPub && g.episodeSlug);
  const reachTotal = (reach.views || 0) + (reach.listens || 0);
  const reachLabel = reach.listens > 0 ? "views &amp; listens" : "views";
  const reachTag = reachTotal > 0 ? ` &middot; ${fmtViews(reachTotal)} ${reachLabel}` : "";
  const tag = isPub ? `${esc(g.episode)}${reachTag}` : esc(g.episode);
  const statusClass = isPub ? "guest-show-status-published" : "guest-show-status-upcoming";
  const statusLabel = isPub ? "Published" : "Coming soon";
  const tagHtml = isPub ? `<span class="guest-show-tag">${tag}</span>` : "";
  const latest = isLatest ? '<span class="guest-show-latest">Latest</span>' : "";
  const quoteHtml = g.quote ? `<p class="guest-show-quote">&ldquo;${esc(g.quote)}&rdquo;</p>` : "";
  return `        <a href="${esc(href)}"${ext ? ' target="_blank" rel="noopener noreferrer"' : ""} class="guest-show-card${isLatest ? " guest-show-card-latest" : ""} fade-up">
          <div class="guest-show-photo"><img src="${esc(g.photo)}" alt="${esc(g.name)}" loading="lazy" /></div>
          <div class="guest-show-body">
            <div class="guest-show-status-row">${tagHtml}<span class="guest-show-status ${statusClass}"><span class="guest-show-status-dot"></span>${statusLabel}</span>${latest}</div>
            <p class="guest-show-name">${esc(g.name)}</p>
            <p class="guest-show-role">${esc(g.role)}</p>${quoteHtml}<span class="guest-show-promo">Promo kit &rarr;</span>
          </div>
        </a>`;
}

// Uncurated auto-detected drafts (needsReview) and any entry without a real name
// are held back from all public output. A published guest using the branded
// monogram placeholder (needsPhoto, but with a committed SVG asset) still renders
// publicly — the monogram is a valid image, and needsPhoto only flags it for a
// later real-photo swap.
function isPublicGuest(g) {
  return !g.needsReview && !!(g.name && g.name.trim()) && !!g.photo && existsSync(join(ROOT, g.photo));
}

function guestsSectionHtml(guests, byGuest, guestReach) {
  const renderable = guests.filter(isPublicGuest);
  const published = renderable.filter((g) => g.status === "published");
  const upcoming = renderable.filter((g) => g.status !== "published");
  const ordered = [...published, ...upcoming];
  const latestPublished = published.reduce((latest, guest) => {
    if (!latest) return guest;
    const episodeNumber = Number((guest.episode || "").match(/\d+/)?.[0] || 0);
    const latestEpisodeNumber = Number((latest.episode || "").match(/\d+/)?.[0] || 0);
    if (episodeNumber !== latestEpisodeNumber) {
      return episodeNumber > latestEpisodeNumber ? guest : latest;
    }
    return (guest.date || "") > (latest.date || "") ? guest : latest;
  }, null);
  return `
  <!-- ════════ GUESTS SHOWCASE (auto-generated) ════════ -->
  <section class="guests-showcase" id="guests">
    <div class="section-container">
      <div class="fade-up" style="text-align:center;max-width:680px;margin:0 auto;">
        <span class="section-eyebrow">Guests</span>
        <h2 class="section-heading">The operators at the mic.</h2>
        <p class="section-subheading">Founders, investors, and operators at the frontier of AI, space, and emerging tech. Each guest has a ready-to-share promo kit.</p>
      </div>
      <div class="guests-show-grid">
${ordered.map((g) => guestCardHtml(g, byGuest[g.slug], guestReach[g.slug], { isLatest: g.slug === latestPublished?.slug })).join("\n")}
      </div>
    </div>
  </section>
`;
}

function guestsDirectoryData(guests, guestReach) {
  const renderable = guests.filter(isPublicGuest);
  const ordered = [
    ...renderable.filter((guest) => guest.status === "published").sort((a, b) => episodeNumber(a) - episodeNumber(b)),
    ...renderable.filter((guest) => guest.status !== "published"),
  ];
  const data = ordered.map((guest) => {
    let company = "";
    try {
      if (guest.website) company = new URL(guest.website).hostname.replace(/^www\./, "");
    } catch {}
    const nameParts = String(guest.name || "").split(",", 1)[0].trim().split(/\s+/).filter(Boolean);
    const reach = guestReach[guest.slug] || {};
    const total = (reach.views || 0) + (reach.listens || 0);
    return {
      name: guest.name,
      first: nameParts[0] || "",
      last: nameParts.length > 1 ? nameParts[nameParts.length - 1] : "",
      role: guest.role || "",
      bio: firstBioParagraph(guest.bio),
      company,
      photo: `/${guest.photo}`,
      href: guest.episodeSlug
        ? `/episodes/${guest.episodeSlug}/`
        : (guest.website || guest.linkedin || "#"),
      episode: guest.episode || "",
      stat: total > 0 ? `${fmtViews(total)}${reach.listens > 0 ? " views & listens" : " views"}` : "",
      quote: guest.quote || "",
    };
  });
  return data;
}

function guestsDirectoryCardsHtml(guests) {
  return `\n${guests.map((guest) => {
    const data = ["first", "last", "company", "role"].map((key) => `data-${key}="${esc(guest[key])}"`).join(" ");
    const tag = [guest.episode, guest.stat].filter(Boolean).join(" · ");
    return `          <a class="guest-show-card" href="${esc(guest.href)}" ${data}>
            <div class="guest-show-photo"><img src="${esc(guest.photo)}" alt="" loading="lazy" /></div>
            <div class="guest-show-body">
              <span class="guest-show-tag">${esc(tag)}</span>
              <h2 class="guest-show-name">${esc(guest.name)}</h2>
              ${guest.role ? `<p class="guest-show-role">${esc(guest.role)}</p>\n              ` : ""}${guest.bio ? `<p class="guest-show-bio">${esc(guest.bio)}</p>\n              ` : ""}${guest.quote ? `<p class="guest-show-quote">&ldquo;${esc(guest.quote)}&rdquo;</p>\n              ` : ""}<span class="guest-show-promo">Promo kit &rarr;</span>
            </div>
          </a>`;
  }).join("\n")}`;
}

/* --------------------------------------------------- per-guest promo pages */

function promoSvg(g) {
  const wrap = (txt, max) => {
    const words = String(txt).split(/\s+/);
    const lines = [];
    let line = "";
    for (const w of words) {
      if ((line + " " + w).trim().length > max) {
        lines.push(line.trim());
        line = w;
      } else line = (line + " " + w).trim();
    }
    if (line) lines.push(line.trim());
    return lines.slice(0, 4);
  };
  const quoteLines = g.quote ? wrap(`\u201C${g.quote}\u201D`, 34) : wrap(g.bio, 40);
  const quoteTspans = quoteLines
    .map((l, i) => `<tspan x="600" dy="${i === 0 ? 0 : 58}">${esc(l)}</tspan>`)
    .join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630">
<rect width="1200" height="630" fill="#04060e"/>
<rect x="40" y="40" width="1120" height="550" rx="16" fill="none" stroke="#D4A84B" stroke-width="1" stroke-opacity="0.35"/>
<text x="600" y="120" font-family="Inter,Arial,sans-serif" font-size="20" letter-spacing="4" fill="#7EB8DA" text-anchor="middle">PALE BLUE NEXUS</text>
<text x="600" y="280" font-family="Georgia,serif" font-size="44" font-style="italic" fill="#ffffff" text-anchor="middle">${quoteTspans}</text>
<text x="600" y="480" font-family="Montserrat,Arial,sans-serif" font-size="30" fill="#D4A84B" text-anchor="middle">${esc(g.name)}</text>
<text x="600" y="520" font-family="Inter,Arial,sans-serif" font-size="20" fill="#A6D2E6" text-anchor="middle">${esc(g.role)}</text>
<text x="600" y="565" font-family="Inter,Arial,sans-serif" font-size="18" fill="#7EB8DA" text-anchor="middle">palebluenexus.com</text>
</svg>`;
  return svg;
}

function promoPageHtml(g, item) {
  const ogImg = "data:image/svg+xml," + encodeURIComponent(promoSvg(g));
  const ogUrl = `https://palebluenexus.com/images/promo/${g.slug}.svg`;
  const isPub = g.status === "published";
  const epUrl = isPub && g.episodeSlug ? `https://palebluenexus.com/episodes/${g.episodeSlug}/` : "https://palebluenexus.com/";
  const watchUrl = item ? item.url : (g.youtubeId ? `https://www.youtube.com/watch?v=${g.youtubeId}` : epUrl);
  const embed = g.youtubeId
    ? `<div class="promo-embed"><iframe src="https://www.youtube.com/embed/${esc(g.youtubeId)}" title="${esc(g.name)} on Pale Blue Nexus" allow="accelerometer;autoplay;clipboard-write;encrypted-media;gyroscope;picture-in-picture;web-share" allowfullscreen loading="lazy"></iframe></div>`
    : "";
  const viewsLine = item && item.views ? `${fmtViews(item.views)} views and counting` : "";
  const caption = isPub
    ? `Honored to be on the Pale Blue Nexus podcast with Yohann Calpu. A conversation on AI, building, and what comes next. Watch the full episode: ${epUrl}`
    : `Excited to be joining Yohann Calpu on the Pale Blue Nexus podcast soon. Stay tuned: https://palebluenexus.com/`;
  const title = `${g.name} - Pale Blue Nexus`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${esc(title)}</title>
  <meta name="robots" content="noindex, follow" />
  <meta name="description" content="${esc(g.name)}, ${esc(g.role)}. On the Pale Blue Nexus podcast. Share kit and promo card." />
  <meta property="og:title" content="${esc(title)}" />
  <meta property="og:description" content="${esc(collapseWs(g.quote || g.bio))}" />
  <meta property="og:image" content="${ogUrl}" />
  <meta property="og:url" content="https://palebluenexus.com/share/guest/${esc(g.slug)}" />
  <meta property="og:type" content="article" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:image" content="${ogUrl}" />
  <link rel="canonical" href="https://palebluenexus.com/share/guest/${esc(g.slug)}" />
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=Montserrat:ital,wght@0,400;0,500;0,600;0,700;1,400&family=Cormorant+Garamond:ital,wght@0,500;0,600;1,400;1,500&family=Inter:wght@300;400;500;600&display=swap" rel="stylesheet" />
  <link rel="icon" type="image/png" href="../../images/favicon.png" />
  <style>
    *,*::before,*::after{margin:0;padding:0;box-sizing:border-box;}
    :root{--bg-deep:#04060e;--accent-warm:#D4A84B;--accent-blue:#7EB8DA;--text-2:#A6D2E6;--border:rgba(255,255,255,0.08);}
    body{font-family:'Inter',-apple-system,BlinkMacSystemFont,sans-serif;background:var(--bg-deep);color:#fff;min-height:100vh;padding:2.5rem 1.25rem;}
    .promo-wrap{max-width:720px;margin:0 auto;}
    .promo-eyebrow{font-size:.78rem;letter-spacing:.22em;text-transform:uppercase;color:var(--accent-blue);text-align:center;}
    .promo-photo{width:120px;height:120px;border-radius:50%;object-fit:cover;border:2px solid var(--accent-warm);display:block;margin:1.5rem auto 1rem;}
    h1{font-family:'Cormorant Garamond',Georgia,serif;font-size:2.4rem;text-align:center;font-weight:600;}
    .promo-role{text-align:center;color:var(--text-2);margin-top:.35rem;}
    .promo-quote{font-family:'Cormorant Garamond',Georgia,serif;font-style:italic;font-size:1.5rem;text-align:center;color:#fff;margin:1.75rem auto;max-width:560px;line-height:1.4;}
    .promo-views{text-align:center;color:var(--accent-warm);font-size:.9rem;letter-spacing:.05em;margin-bottom:1.5rem;}
    .promo-embed{position:relative;padding-bottom:56.25%;height:0;border-radius:12px;overflow:hidden;border:1px solid var(--border);margin:1.5rem 0;}
    .promo-embed iframe{position:absolute;inset:0;width:100%;height:100%;border:0;}
    .promo-card-img{width:100%;border-radius:12px;border:1px solid var(--border);display:block;margin:1.5rem 0 .75rem;}
    .promo-actions{display:flex;gap:.75rem;flex-wrap:wrap;justify-content:center;margin:1.25rem 0;}
    .promo-btn{appearance:none;cursor:pointer;border:1px solid var(--accent-warm);background:transparent;color:var(--accent-warm);font-family:'Inter',sans-serif;font-size:.85rem;font-weight:500;letter-spacing:.04em;padding:.7rem 1.2rem;border-radius:999px;text-decoration:none;transition:background .2s,color .2s;}
    .promo-btn:hover{background:var(--accent-warm);color:#04060e;}
    .promo-btn-primary{background:var(--accent-warm);color:#04060e;}
    .promo-caption{background:rgba(255,255,255,.04);border:1px solid var(--border);border-radius:12px;padding:1rem 1.1rem;color:var(--text-2);font-size:.92rem;line-height:1.55;margin-top:1rem;}
    .promo-foot{text-align:center;color:rgba(166,210,230,.6);font-size:.8rem;margin-top:2rem;}
    .promo-foot a{color:var(--accent-blue);}
  </style>
</head>
<body>
  <div class="promo-wrap">
    <p class="promo-eyebrow">As seen on Pale Blue Nexus</p>
    <img class="promo-photo" src="../../${esc(g.photo)}" alt="${esc(g.name)}" />
    <h1>${esc(g.name)}</h1>
    <p class="promo-role">${esc(g.role)}</p>
    ${g.quote ? `<p class="promo-quote">&ldquo;${esc(g.quote)}&rdquo;</p>` : `<p class="promo-quote">${esc(collapseWs(firstBioParagraph(g.bio)))}</p>`}
    ${viewsLine ? `<p class="promo-views">${esc(viewsLine)}</p>` : ""}
    ${embed}
    <img class="promo-card-img" id="promo-card" src="${ogImg}" alt="${esc(g.name)} promo card" crossorigin="anonymous" />
    <div class="promo-actions">
      <a class="promo-btn promo-btn-primary" href="${esc(watchUrl)}" target="_blank" rel="noopener noreferrer">${isPub ? "Watch the episode" : "Visit the show"}</a>
      <button class="promo-btn" id="dl-card">Download promo card</button>
      <button class="promo-btn" id="copy-caption">Copy caption</button>
    </div>
    <div class="promo-caption" id="caption-text">${esc(caption)}</div>
    <p class="promo-foot"><a href="/">Pale Blue Nexus</a> &middot; Making sense of the future, from right here.</p>
  </div>
  <script>
    document.getElementById('dl-card').addEventListener('click', function(){
      var img = document.getElementById('promo-card');
      var c = document.createElement('canvas');
      c.width = 1200; c.height = 630;
      var ctx = c.getContext('2d');
      var i = new Image(); i.crossOrigin = 'anonymous';
      i.onload = function(){
        ctx.drawImage(i,0,0,1200,630);
        try {
          var a = document.createElement('a');
          a.download = '${esc(g.slug)}-pbn-promo.png';
          a.href = c.toDataURL('image/png');
          a.click();
        } catch(e){ window.open(img.src,'_blank'); }
      };
      i.onerror = function(){ window.open(img.src,'_blank'); };
      i.src = img.src;
    });
    document.getElementById('copy-caption').addEventListener('click', function(){
      var t = document.getElementById('caption-text').innerText;
      navigator.clipboard.writeText(t).then(function(){
        var b = document.getElementById('copy-caption');
        var o = b.innerText; b.innerText = 'Copied!';
        setTimeout(function(){ b.innerText = o; }, 1600);
      });
    });
  </script>
</body>
</html>
`;
}

/* --------------------------------------------------------------- injection */

function injectBetween(html, marker, replacement) {
  const start = `<!-- ${marker}:start -->`;
  const end = `<!-- ${marker}:end -->`;
  const re = new RegExp(`${start}[\\s\\S]*?${end}`);
  const block = `${start}${replacement}\n  ${end}`;
  if (!re.test(html)) throw new Error(`marker ${marker} not found in index.html`);
  return html.replace(re, () => block);
}

function episodeNumber(guest) {
  return Number(String(guest.episode || "").match(/\d+/)?.[0] || 0);
}

function publicEpisodeGuests(guests) {
  return guests
    .filter((guest) => isPublicGuest(guest) && guest.episodeSlug)
    .sort((a, b) => episodeNumber(a) - episodeNumber(b));
}

function markdownText(value) {
  return String(value || "")
    .replace(/\\/g, "\\\\")
    .replace(/([*_`[\]])/g, "\\$1");
}

function compactEpisodeMarkdown(g, item) {
  const title = g.episodeTitle || item?.title || "";
  const duration = g.duration || item?.duration || "";
  const youtubeUrl = g.youtubeId ? `https://www.youtube.com/watch?v=${g.youtubeId}` : "";
  const guestLine = g.role ? `${g.name} (${g.role})` : g.name;
  const bio = g.bio || `${g.name} appeared on Pale Blue Nexus.`;
  return `# ${markdownText(g.name)} on Pale Blue Nexus

## ${markdownText(g.episode)} — ${markdownText(title)}

**Host:** Yohann Calpu (Pale Blue Nexus, Co-founder Aloomii)
**Guest:** ${markdownText(guestLine)}
**Duration:** ${markdownText(duration)}
**Published:** ${markdownText(g.date || "")}
**YouTube:** ${youtubeUrl}

## About the Guest

${markdownText(bio)}
`;
}

function updateEpisodeMarkdownFiles(guests, items, byGuest) {
  let created = 0;
  for (const guest of publicEpisodeGuests(guests)) {
    const episodeDir = join(ROOT, "episodes", guest.episodeSlug);
    const markdownPath = join(episodeDir, "index.md");
    if (existsSync(markdownPath)) continue;
    mkdirSync(episodeDir, { recursive: true });
    writeFileSync(markdownPath, compactEpisodeMarkdown(guest, byGuest[guest.slug] || items.find((item) => item.id === guest.youtubeId)));
    created += 1;
  }
  return created;
}

function episodeSitemapBlock(guests) {
  const lines = ["  <!-- AUTO-EPISODES:start -->"];
  for (const guest of publicEpisodeGuests(guests)) {
    lines.push(`  <url><loc>https://palebluenexus.com/episodes/${esc(guest.episodeSlug)}/</loc></url>`);
  }
  lines.push("  <!-- AUTO-EPISODES:end -->");
  return lines;
}

function updateSitemap(sitemap, guests) {
  const lines = sitemap.replace(/\r\n/g, "\n").split("\n");
  const cleaned = [];
  let inAutoBlock = false;
  for (const line of lines) {
    if (line.includes("<!-- AUTO-EPISODES:start -->")) {
      inAutoBlock = true;
      continue;
    }
    if (line.includes("<!-- AUTO-EPISODES:end -->")) {
      inAutoBlock = false;
      continue;
    }
    if (inAutoBlock) continue;
    if (/<loc>https:\/\/palebluenexus\.com\/episodes\/[^/]+\/<\/loc>/.test(line)) continue;
    if (/<loc>https:\/\/palebluenexus\.com\/share\/[^<]*<\/loc>/.test(line)) continue;
    cleaned.push(line);
  }
  const indexLine = cleaned.findIndex((line) => line.includes("<loc>https://palebluenexus.com/episodes/</loc>"));
  const insertAt = indexLine >= 0 ? indexLine + 1 : cleaned.length - 1;
  cleaned.splice(insertAt, 0, ...episodeSitemapBlock(guests));
  return `${cleaned.join("\n").replace(/\n+$/, "")}\n`;
}

function videoSitemapBlock(guests, items) {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:video="http://www.google.com/schemas/sitemap-video/1.1">',
  ];
  for (const guest of publicEpisodeGuests(guests)) {
    const item = items.find((candidate) => candidate.id === guest.youtubeId);
    const episodePath = join(ROOT, "episodes", guest.episodeSlug, "index.html");
    const episodeHtml = existsSync(episodePath) ? readFileSync(episodePath, "utf8") : "";
    const metadata = episodeVideoMetadata(guest, { html: episodeHtml });
    const title = videoSitemapField(metadata.name, 100, "title", guest.episodeSlug);
    const description = videoSitemapField(metadata.description, 2048, "description", guest.episodeSlug);
    const playerLoc = `https://www.youtube.com/embed/${guest.youtubeId}`;
    const duration = durationSeconds(guest.duration || item?.duration || "");
    if (duration > 28800) {
      throw new Error(`video sitemap duration exceeds 8 hours for ${guest.episodeSlug}`);
    }
    lines.push(
      "  <url>",
      `    <loc>https://palebluenexus.com/episodes/${xmlEsc(guest.episodeSlug)}/</loc>`,
      "    <video:video>",
      `      <video:thumbnail_loc>${xmlEsc(`https://img.youtube.com/vi/${guest.youtubeId}/maxresdefault.jpg`)}</video:thumbnail_loc>`,
      `      <video:title>${xmlEsc(title)}</video:title>`,
      `      <video:description>${xmlEsc(description)}</video:description>`,
      `      <video:player_loc allow_embed="yes">${xmlEsc(playerLoc)}</video:player_loc>`,
      ...(duration ? [`      <video:duration>${duration}</video:duration>`] : []),
      ...(guest.date ? [`      <video:publication_date>${xmlEsc(guest.date)}</video:publication_date>`] : []),
      "    </video:video>",
      "  </url>",
    );
  }
  lines.push("</urlset>");
  return `${lines.join("\n")}\n`;
}

function videoSitemapField(value, maxLength, field, slug) {
  const text = String(value || "").trim();
  if (!text) throw new Error(`video sitemap ${field} is empty for ${slug}`);
  if (text.length > maxLength) {
    throw new Error(`video sitemap ${field} exceeds ${maxLength} characters for ${slug}`);
  }
  return text;
}

function updateHomepageSeo(html) {
  const ldRe = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/;
  const match = html.match(ldRe);
  if (match) {
    try {
      const schema = JSON.parse(match[1]);
      const series = schema["@graph"]?.find((entry) => entry["@type"] === "PodcastSeries");
      if (series) series.webFeed = RSS_FEED_URL;
      html = html.replace(ldRe, () => `<script type="application/ld+json">\n${JSON.stringify(schema, null, 2)}\n  </script>`);
    } catch (error) {
      log(`warning: homepage JSON-LD update failed: ${error.message}`);
    }
  }
  const rss = `<!-- AUTO-SITE-SEO:start -->
  <link rel="alternate" type="application/rss+xml" title="Pale Blue Nexus" href="${RSS_FEED_URL}" />
  <!-- AUTO-SITE-SEO:end -->`;
  const rssRe = /<!-- AUTO-SITE-SEO:start -->[\s\S]*?<!-- AUTO-SITE-SEO:end -->/;
  return rssRe.test(html) ? html.replace(rssRe, () => rss) : html.replace("</head>", () => `  ${rss}\n</head>`);
}

function updateAgentCard(agentCard) {
  if (agentCard.includes(`"url": "${RSS_FEED_URL}"`)) return agentCard;
  const marker = `      }
    ],
    "published_episodes"`;
  const rss = `      },
      {
        "platform": "Podcast RSS",
        "type": "audio",
        "url": "${RSS_FEED_URL}"
      }
    ],
    "published_episodes"`;
  return agentCard.replace(marker, rss);
}

function episodeLlmsBlock(guests, byGuest, items) {
  const lines = ["<!-- AUTO-EPISODES:start -->"];
  for (const guest of publicEpisodeGuests(guests)) {
    const item = byGuest[guest.slug] || items.find((candidate) => candidate.id === guest.youtubeId);
    const title = guest.episodeTitle || item?.title || "";
    const bio = guest.bio || `${guest.name} appeared on Pale Blue Nexus.`;
    lines.push(
      `### ${markdownText(guest.episode)}: ${markdownText(guest.name)}`,
      markdownText(bio),
      "",
      `- **Title:** ${markdownText(title)}`,
      `- **Date:** ${markdownText(guest.date || "")}`,
      `- **Duration:** ${markdownText(guest.duration || item?.duration || "")}`,
      `- **YouTube:** https://www.youtube.com/watch?v=${guest.youtubeId}`,
      `- **Episode page:** https://palebluenexus.com/episodes/${esc(guest.episodeSlug)}/`,
      `- **Markdown:** https://palebluenexus.com/episodes/${esc(guest.episodeSlug)}/index.md`,
      "",
    );
  }
  lines.push("<!-- AUTO-EPISODES:end -->");
  return lines.join("\n");
}

function updateLlms(llms, guests, byGuest, items) {
  const block = episodeLlmsBlock(guests, byGuest, items);
  const markerRe = /<!-- AUTO-EPISODES:start -->[\s\S]*?<!-- AUTO-EPISODES:end -->/;
  if (markerRe.test(llms)) llms = llms.replace(markerRe, () => block);
  else {
    const sectionRe = /(## Episodes\n)[\s\S]*?(?=\n## Transcripts\b)/;
    if (sectionRe.test(llms)) llms = llms.replace(sectionRe, (_, heading) => `${heading}\n${block}\n`);
    else llms = `${llms.trimEnd()}\n\n## Episodes\n\n${block}\n`;
  }
  const rssSection = `## Podcast RSS\n\n${RSS_FEED_URL}`;
  const rssRe = /## Podcast RSS\n\n[^\n]+/;
  if (rssRe.test(llms)) return llms.replace(rssRe, () => rssSection);
  return llms.replace(/\n## Episodes\b/, () => `\n${rssSection}\n\n## Episodes`);
}

/* -------------------------------------------------------------------- main */

async function main() {
  const guestsCfg = JSON.parse(readFileSync(join(ROOT, "data/guests.json"), "utf8"));
  const editorialBySlug = JSON.parse(readFileSync(join(ROOT, "data/episode-editorial.json"), "utf8"));
  const guests = guestsCfg.guests;
  const feedPath = join(ROOT, "data/feed.json");
  const existingFeed = JSON.parse(readFileSync(feedPath, "utf8"));
  let podcast = { totalStreams: 0, episodes: [] };
  try {
    podcast = JSON.parse(readFileSync(join(ROOT, "data/podcast.json"), "utf8"));
  } catch (e) {
    log("podcast.json missing/invalid; listens disabled", e.message);
  }
  const streamsById = new Map();
  const streamsByKey = new Map();
  for (const episode of podcast.episodes || []) {
    const streams = Number(episode.streams) || 0;
    if (episode.youtubeId) streamsById.set(String(episode.youtubeId), streams);
    else if (episode.title) streamsByKey.set(podcastKey(episode.title), streams);
  }

  const imagesDir = join(ROOT, "images/feed");
  mkdirSync(imagesDir, { recursive: true });
  writeFileSync(join(imagesDir, ".gitkeep"), "");

  let items = existingFeed.items || [];
  let stats = existingFeed.stats || null;
  if (ED_TOKEN) {
    let yt = [];
    let tt = [];
    let ttPosts = [];
    let tiktokPostsFetched = false;
    try {
      yt = await fetchYouTube();
      yt = yt.filter((item) => !item.publishedAt || item.publishedAt >= PODCAST_ERA_START_DATE);
      const episodeDetectionIds = new Set(yt.slice(0, EPISODE_DETECTION_COUNT).map((item) => item.id));
      const audioIds = new Set();
      for (const item of yt) {
        if (await isAudioOnlyThumb(item.id)) audioIds.add(item.id);
      }

      const videoTwins = new Map();
      for (const item of yt) {
        if (audioIds.has(item.id)) continue;
        const title = normalizeTitle(item.title);
        if (title && !videoTwins.has(title)) videoTwins.set(title, item.id);
      }
      const audioToVideo = new Map();
      for (const item of yt) {
        if (audioIds.has(item.id)) {
          const videoTwin = videoTwins.get(normalizeTitle(item.title));
          if (videoTwin) audioToVideo.set(item.id, videoTwin);
        }
      }
      let remappedGuests = 0;
      for (const guest of guests) {
        const videoTwin = audioToVideo.get(guest.youtubeId);
        if (videoTwin) {
          guest.youtubeId = videoTwin;
          remappedGuests += 1;
        }
      }
      const removedDuplicateGuests = removeDuplicateGuestVideos(guests);
      if (remappedGuests || removedDuplicateGuests) {
        writeFileSync(join(ROOT, "data/guests.json"), JSON.stringify(guestsCfg, null, 2) + "\n");
      }
      yt = yt.filter((item) => !audioIds.has(item.id));
      const beforeDedupe = yt.length;
      yt = dedupeYouTube(yt);
      log(`youtube: ${yt.length} videos (dropped ${audioIds.size} audio-only re-uploads, deduped from ${beforeDedupe})`);
      if (remappedGuests) log(`remapped ${remappedGuests} guest audio references to video twins`);
      if (removedDuplicateGuests) log(`removed ${removedDuplicateGuests} duplicate auto-detected guest records`);
      try {
        await syncUnrecognizedEpisodes(
          yt.filter((item) => episodeDetectionIds.has(item.id)),
          guests,
          guestsCfg,
        );
      } catch (e) {
        log("warning: episode draft sync failed:", e.message);
      }
    } catch (e) {
      log("youtube fetch failed:", e.message);
    }
    try {
      ttPosts = await fetchTikTokPosts();
      tiktokPostsFetched = true;
      tt = await fetchTikTok(imagesDir, ttPosts);
      log(`tiktok: ${tt.length} clips`);
    } catch (e) {
      log("tiktok fetch failed:", e.message);
    }
    try {
      if (tiktokPostsFetched) {
        stats = await fetchChannelStats(ttPosts);
        log(`channel stats: ${fmtViews(stats.totalViews)} combined views`);
      } else {
        log("tiktok fetch failed; keeping existing stats from data/feed.json");
      }
    } catch (e) {
      log("channel stats fetch failed:", e.message);
    }
    if (yt.length || tt.length) items = [...yt, ...tt];
    else log("no fresh items fetched; reusing existing data/feed.json");
  } else {
    log("ENSEMBLE_API_KEY is not set; reusing existing data/feed.json");
  }
  if (!items.length) throw new Error("no feed items available; aborting without rewriting");

  // map youtube + tiktok posts -> guests; compute scores
  const ytIdToGuest = {};
  const ttIdToGuest = {};
  for (const g of guests) {
    if (g.youtubeId) ytIdToGuest[g.youtubeId] = g.slug;
    for (const id of g.tiktokIds || []) ttIdToGuest[String(id)] = g.slug;
  }
  for (const it of items) {
    it.guestSlug = (it.platform === "youtube" ? ytIdToGuest[it.id] : ttIdToGuest[it.id]) || null;
    if (it.platform === "youtube") {
      it.listens = streamsById.get(it.id) ?? streamsByKey.get(podcastKey(it.title)) ?? 0;
    } else {
      delete it.listens;
    }
    it.score = Math.round(performanceScore(it));
  }
  let guestsChanged = false;
  for (const g of guests) {
    const episodeItem = g.youtubeId ? items.find((item) => item.id === g.youtubeId) : null;
    if (episodeItem?.duration && g.duration !== episodeItem.duration) {
      g.duration = episodeItem.duration;
      guestsChanged = true;
    }
  }
  if (guestsChanged) {
    writeFileSync(join(ROOT, "data/guests.json"), JSON.stringify(guestsCfg, null, 2) + "\n");
  }
  const socialBackfilled = [];
  for (const guest of guests) {
    if (guest.status !== "published" || !isPublicGuest(guest) || (guest.linkedin && guest.website && guest.x)) continue;
    try {
      const qid = await fetchGuestWikidataQid(guest.name);
      const links = await fetchWikidataLinks(qid);
      let changed = false;
      for (const field of ["website", "linkedin", "x"]) {
        if (!guest[field] && links[field]) {
          guest[field] = links[field];
          changed = true;
        }
      }
      if (changed) socialBackfilled.push(guest.slug);
    } catch (error) {
      log(`warning: social-link backfill failed for ${guest.slug}:`, error.message);
    }
  }
  if (socialBackfilled.length) {
    writeFileSync(join(ROOT, "data/guests.json"), JSON.stringify(guestsCfg, null, 2) + "\n");
    log(`backfilled guest social links: ${socialBackfilled.join(", ")}`);
  }

  await backfillMissingTranscripts(guests);
  await attributeTikTokGuests(items, guests);
  items.sort((a, b) => b.score - a.score);

  // best-performing item per guest (their episode video if present)
  const byGuest = {};
  const guestReach = {};
  for (const g of guests) {
    const own = items.filter((i) => i.guestSlug === g.slug).sort((a, b) => b.score - a.score);
    const preferred = items.find((i) => i.id === g.youtubeId) ||
      own.find((i) => i.platform === "youtube") ||
      own[0] ||
      (g.youtubeId ? items.find((i) => i.id === g.youtubeId) : null);
    byGuest[g.slug] = preferred || null;
    guestReach[g.slug] = {
      views: own.reduce((total, item) => total + (item.views || 0), 0),
      listens: streamsById.get(g.youtubeId) ?? 0,
    };
  }
  const totalReach = stats ? (stats.totalViews || 0) + (Number(podcast.totalStreams) || 0) : 0;

  // write feed.json
  const feed = {
    generatedAt: new Date().toISOString(),
    source: { youtube: `@${"palebluenexus"}`, tiktok: `@${TT_USERNAME}` },
    count: items.length,
    stats,
    items: items.map(({ descSnippet, ...item }) => item),
  };
  if (ED_TOKEN) {
    writeFileSync(feedPath, JSON.stringify(feed, null, 2) + "\n");
    log(`wrote data/feed.json (${items.length} items)`);
  }

  // inject homepage sections
  const originalHtml = readFileSync(join(ROOT, "index.html"), "utf8");
  let html = originalHtml;
  html = injectBetween(html, "AUTO-LATEST", latestDropsHtml(items));
  html = injectBetween(html, "AUTO-TOP", topPerformingHtml(items));
  html = injectBetween(html, "AUTO-GUESTS", guestsSectionHtml(guests, byGuest, guestReach));
  if (stats) html = injectBetween(html, "AUTO-STATS", statsBandHtml(stats, Number(podcast.totalStreams) || 0));
  html = updateHomepageSeo(html);
  if (html !== originalHtml) {
    const modified = new Date().toISOString();
    html = html.replace(/(<meta property="article:modified_time" content=")[^"]*(")/, `$1${modified}$2`);
    html = html.replace(/("dateModified": ")[^"]*(")/g, `$1${modified}$2`);
  }
  writeFileSync(join(ROOT, "index.html"), html);
  log("updated index.html sections");

  const guestsPath = join(ROOT, "guests/index.html");
  let guestsHtml = readFileSync(guestsPath, "utf8");
  const directoryGuests = guestsDirectoryData(guests, guestReach);
  guestsHtml = injectBetween(guestsHtml, "AUTO-GUESTS-CARDS", guestsDirectoryCardsHtml(directoryGuests));
  guestsHtml = injectBetween(guestsHtml, "AUTO-GUESTS-SCHEMA", indexListSchema("Pale Blue Nexus guests", directoryGuests.map((guest) => ({
    "@type": "Person",
    name: guest.name,
    image: `https://palebluenexus.com${guest.photo}`,
    ...(guest.role ? { jobTitle: guest.role } : {}),
    ...(guest.bio ? { description: guest.bio } : {}),
  }))));
  writeFileSync(guestsPath, guestsHtml);
  log("updated guests/index.html cards and schema");

  const bookPath = join(ROOT, "book/index.html");
  let bookHtml = readFileSync(bookPath, "utf8");
  bookHtml = injectBetween(bookHtml, "AUTO-BOOK-TOP", bookTopHtml(items));
  if (stats) bookHtml = injectBetween(bookHtml, "AUTO-BOOK-STATS", bookStatsHtml(stats, Number(podcast.totalStreams) || 0));
  writeFileSync(bookPath, bookHtml);
  log("updated book/index.html clips section");

  const partnerPath = join(ROOT, "partner/index.html");
  let partnerHtml = readFileSync(partnerPath, "utf8");
  if (stats) {
    const subs = esc(stats.youtube?.subscribersText || fmtViews(stats.youtube?.subscribers || 0));
    const reach = fmtViews(totalReach);
    for (const section of ["HERO", "AUD", "HISTORY", "TIMING"]) {
      partnerHtml = injectBetween(partnerHtml, `AUTO-PARTNER-${section}-SUBS`, subs);
      partnerHtml = injectBetween(partnerHtml, `AUTO-PARTNER-${section}-VIEWS`, reach);
    }
  }
  writeFileSync(partnerPath, partnerHtml);
  log("updated partner/index.html audience stats");

  if (stats) {
    const mediaKitPath = join(ROOT, "media-kit/index.html");
    let mediaKitHtml = readFileSync(mediaKitPath, "utf8");
    mediaKitHtml = injectBetween(mediaKitHtml, "AUTO-MEDIA-KIT-REACH", mediaKitReachHtml(stats, Number(podcast.totalStreams) || 0));
    mediaKitHtml = injectBetween(mediaKitHtml, "AUTO-MEDIA-KIT-CHANNELS", mediaKitChannelsHtml(stats, podcast));
    writeFileSync(mediaKitPath, mediaKitHtml);
    log("updated media-kit/index.html reach and channel stats");
  }

  const episodeGuests = guests.filter((g) => g.status === "published" && g.episodeSlug && g.youtubeId && isPublicGuest(g));
  if (process.env.SUPADATA_API_KEY) {
    const fetchedTranscriptSlugs = [];
    for (const g of episodeGuests) {
      if (transcriptHrefForSlug(g.episodeSlug)) continue;
      try {
        const srt = await fetchTranscriptSrt(g.youtubeId);
        if (!srt) continue;
        mkdirSync(join(ROOT, "transcripts"), { recursive: true });
        writeFileSync(join(ROOT, "transcripts", `${g.episodeSlug}.en.srt`), srt);
        fetchedTranscriptSlugs.push(g.episodeSlug);
        log(`fetched transcript for ${g.slug}`);
      } catch (error) {
        log(`transcript fetch failed for ${g.slug}: ${error.message}`);
      }
    }
    log(
      fetchedTranscriptSlugs.length
        ? `fetched transcripts: ${fetchedTranscriptSlugs.join(", ")}`
        : "no new transcripts fetched",
    );
  } else {
    log("skipping transcript backfill: SUPADATA_API_KEY is not set");
  }
  if (process.env.ANTHROPIC_API_KEY) {
    const generatedInsightSlugs = [];
    for (const g of episodeGuests) {
      const insightPath = join(ROOT, "data", "insights", `${g.episodeSlug}.json`);
      if (existsSync(insightPath)) {
        try {
          const existing = JSON.parse(readFileSync(insightPath, "utf8"));
          const segments = parseTranscriptSegments(g.episodeSlug);
          const moments = normalizeInsightMoments(existing?.moments, segments);
          if (segments.length && moments.length && JSON.stringify(moments) !== JSON.stringify(existing?.moments)) {
            writeFileSync(
              insightPath,
              JSON.stringify({ ...existing, moments }, null, 2),
            );
            log(`normalized insights for ${g.slug}`);
          }
        } catch {
          // Leave an existing cache untouched if it cannot be normalized.
        }
        continue;
      }
      try {
        const segments = parseTranscriptSegments(g.episodeSlug);
        if (!segments.length) continue;
        const moments = await generateInsights(g.youtubeId, segments);
        if (!moments.length) continue;
        mkdirSync(join(ROOT, "data", "insights"), { recursive: true });
        writeFileSync(
          insightPath,
          JSON.stringify({
            generatedAt: new Date().toISOString(),
            model: "claude-sonnet-5",
            youtubeId: g.youtubeId,
            moments,
          }, null, 2),
        );
        generatedInsightSlugs.push(g.episodeSlug);
        log(`generated insights for ${g.slug}`);
      } catch (error) {
        log(`insights generation failed for ${g.slug}: ${error.message}`);
      }
    }
    log(
      generatedInsightSlugs.length
        ? `generated insights: ${generatedInsightSlugs.join(", ")}`
        : "no new insights generated",
    );
  } else {
    log("skipping insights: ANTHROPIC_API_KEY is not set");
  }
  const derivativeSlugs = [];
  for (const g of episodeGuests) {
    try {
      const item = items.find((i) => i.id === g.youtubeId) || byGuest[g.slug];
      const title = [g.name, item?.title].filter(Boolean).join(" — ");
      if (writeTranscriptDerivatives(g.episodeSlug, title)) {
        derivativeSlugs.push(g.episodeSlug);
      }
    } catch (error) {
      log(`transcript derivative generation failed for ${g.slug}: ${error.message}`);
    }
  }
  log(
    derivativeSlugs.length
      ? `generated transcript formats: ${derivativeSlugs.join(", ")}`
      : "no new transcript formats generated",
  );
  for (const g of episodeGuests) {
    const episodeItem = items.find((i) => i.id === g.youtubeId) || byGuest[g.slug];
    const clips = items
      .filter((i) => i.guestSlug === g.slug && i.type === "clip")
      .sort((a, b) => b.score - a.score);
    const episodePath = join(ROOT, "episodes", g.episodeSlug, "index.html");
    if (!existsSync(episodePath)) {
      log(`warning: no episode page for ${g.slug}; skipping kit injection`);
      continue;
    }
    const episodeHtml = readFileSync(episodePath, "utf8");
    if (!episodeHtml.includes("<!-- AUTO-EP-KIT:start -->")) {
      log(`warning: ${g.episodeSlug}/index.html has no AUTO-EP-KIT markers; skipping`);
      continue;
    }
    const episodeWithVideo = updateEpisodeVideo(episodeHtml, g);
    const hasYoutubeEmbed = /<iframe\b[^>]+src=["'][^"']*youtube\.com\/embed\//i.test(episodeWithVideo);
    const insights = hasYoutubeEmbed ? readInsights(g.episodeSlug) : [];
    const editorial = editorialBySlug[g.episodeSlug];
    const youtubeViews = youtubeViewCount(episodeItem);
    const updatedEpisodeHtml = updateEpisodeSeo(episodeWithVideo.replace(
      /(<span class="episode-youtube-views")[^>]*>[^<]*<\/span>/,
      (_, span) => youtubeViews ? `${span}>${fmtViews(youtubeViews)} YouTube views</span>` : `${span} hidden></span>`,
    ), g, {
      item: episodeItem,
      insights,
      faqs: editorial?.faqs,
    });
    writeFileSync(
      episodePath,
      injectBetween(updatedEpisodeHtml, "AUTO-EP-KIT", episodeKitHtml(g, {
        reach: guestReach[g.slug],
        clips,
        insights,
        editorial,
      })),
    );
  }
  const episodesIndexPath = join(ROOT, "episodes/index.html");
  let episodesIndexHtml = readFileSync(episodesIndexPath, "utf8");
  const indexEpisodes = [...episodeGuests].sort((a, b) => episodeNumber(b) - episodeNumber(a));
  episodesIndexHtml = injectBetween(episodesIndexHtml, "AUTO-EPISODES", episodeIndexCardsHtml(indexEpisodes, items));
  episodesIndexHtml = injectBetween(episodesIndexHtml, "AUTO-EPISODES-SCHEMA", indexListSchema("Pale Blue Nexus episodes", indexEpisodes.map((guest) => ({
    "@type": "PodcastEpisode",
    name: guest.episodeTitle || items.find((item) => item.id === guest.youtubeId)?.title || guest.name,
    url: `https://palebluenexus.com/episodes/${guest.episodeSlug}/`,
  }))));
  writeFileSync(episodesIndexPath, episodesIndexHtml);
  log(`updated ${episodeGuests.length} episode pages and episodes/index.html`);

  const markdownEpisodesCreated = updateEpisodeMarkdownFiles(guests, items, byGuest);
  const sitemapPath = join(ROOT, "sitemap.xml");
  writeFileSync(sitemapPath, updateSitemap(readFileSync(sitemapPath, "utf8"), guests));
  const videoSitemapPath = join(ROOT, "sitemap-video.xml");
  writeFileSync(videoSitemapPath, videoSitemapBlock(guests, items));
  const robotsPath = join(ROOT, "robots.txt");
  let robots = readFileSync(robotsPath, "utf8");
  if (!robots.includes("Sitemap: https://palebluenexus.com/sitemap-video.xml")) {
    robots = `${robots.trimEnd()}\nSitemap: https://palebluenexus.com/sitemap-video.xml\n`;
  }
  writeFileSync(robotsPath, robots);
  const llmsPath = join(ROOT, "llms.txt");
  writeFileSync(llmsPath, updateLlms(readFileSync(llmsPath, "utf8"), guests, byGuest, items));
  const agentCardPath = join(ROOT, ".well-known/agent-card.json");
  if (existsSync(agentCardPath)) {
    writeFileSync(agentCardPath, updateAgentCard(readFileSync(agentCardPath, "utf8")));
  }
  log(`updated sitemap.xml, sitemap-video.xml, robots.txt, llms.txt, and agent-card; created ${markdownEpisodesCreated} episode Markdown pages`);

  // per-guest promo og:image cards (hosted SVG, fetchable by social crawlers)
  const promoImgDir = join(ROOT, "images/promo");
  mkdirSync(promoImgDir, { recursive: true });
  for (const g of guests.filter(isPublicGuest)) {
    writeFileSync(join(promoImgDir, `${g.slug}.svg`), promoSvg(g));
  }

  // per-guest promo pages
  const promoDir = join(ROOT, "share/guest");
  mkdirSync(promoDir, { recursive: true });
  const publicGuests = guests.filter(isPublicGuest);
  for (const g of publicGuests) {
    writeFileSync(join(promoDir, `${g.slug}.html`), promoPageHtml(g, byGuest[g.slug]));
  }
  log(`wrote ${publicGuests.length} promo pages to share/guest/`);
}

main().catch((e) => {
  console.error("[update-feed] FAILED:", e.message);
  process.exit(1);
});
