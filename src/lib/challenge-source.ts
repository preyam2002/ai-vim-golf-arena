/* eslint-disable */
import type { Challenge } from "./types";
// eslint-disable-next-line import/extensions
import {
  staticChallenges,
  getRandomChallenge,
  getChallengeById,
} from "./static-challenges.ts";
// eslint-disable-next-line import/extensions
import {
  getOfflineChallenge,
  listOfflineChallenges,
} from "./offline-library.ts";

const BEST_HUMAN_UNKNOWN = 999;
const MIN_BEST_HUMAN_SCORE = 2;
const PLACEHOLDER_DESCRIPTIONS = new Set([
  "VimGolf Challenge",
  "Complete the transformation",
]);

function isValidBestHumanScore(score?: number): score is number {
  return (
    typeof score === "number" &&
    Number.isFinite(score) &&
    score >= MIN_BEST_HUMAN_SCORE &&
    score < BEST_HUMAN_UNKNOWN
  );
}

export async function fetchChallenge(id: string): Promise<Challenge | null> {
  if (id === "random") {
    try {
      const randomId = await fetchRandomChallengeIdFromSource();
      if (randomId) {
        return fetchChallenge(randomId);
      }
    } catch (e) {
      console.warn(
        "Failed to fetch random challenge from source, using fallback",
        e
      );
    }
    return getRandomChallenge();
  }

  // Bundled challenges are curated: never fetch them again.
  const bundled = getChallengeById(id) ?? getOfflineChallenge(id);
  if (bundled) return bundled;

  // The id goes into a URL below.
  if (!/^\w+$/.test(id)) return null;

  let challenge: Challenge | null = null;
  try {
    const response = await fetch(
      `https://www.vimgolf.com/challenges/${id}.json`,
      { next: { revalidate: 3600 } }
    );
    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    const data = await response.json();
    challenge = {
      id,
      title: data.title || "VimGolf Challenge",
      description: "Complete the transformation",
      startText: data.in?.data || data.input || "",
      targetText: data.out?.data || data.output || "",
      bestHumanScore: normalizeScore(data.best ?? data.record),
    };
  } catch (error) {
    console.warn(
      `Failed to fetch VimGolf challenge ${id} via JSON, trying the HTML page`,
      error
    );
  }

  // The JSON has no description and often no best score: the page has both.
  const page = await parseVimGolfPage(id);
  if (!challenge) return page;
  if (!page) return challenge;
  return {
    ...challenge,
    description: page.description,
    bestHumanScore: isValidBestHumanScore(challenge.bestHumanScore)
      ? challenge.bestHumanScore
      : page.bestHumanScore,
  };
}

async function fetchRandomChallengeIdFromSource(): Promise<string | null> {
  const offline = listOfflineChallenges(10);
  if (offline.length > 0) {
    const randomIndex = Math.floor(Math.random() * offline.length);
    return offline[randomIndex].id;
  }

  // 2. Fallback to scraping if local file is empty (unlikely but good safety)
  try {
    const response = await fetch("https://www.vimgolf.com/", {
      next: { revalidate: 3600 },
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      },
    });

    if (!response.ok) return null;

    const html = await response.text();
    // Match all challenge links: <a href="/challenges/5d1c...">
    const matches = [...html.matchAll(/href="\/challenges\/([a-z0-9]+)"/g)];

    if (matches.length === 0) return null;

    // Pick a random match
    const randomIndex = Math.floor(Math.random() * matches.length);
    return matches[randomIndex][1];
  } catch (e) {
    console.error("Error scraping vimgolf.com:", e);
    return null;
  }
}

export async function parseVimGolfPage(id: string): Promise<Challenge | null> {
  try {
    const response = await fetch(`https://www.vimgolf.com/challenges/${id}`, {
      headers: {
        Accept: "text/html",
      },
    });

    if (!response.ok) return null;

    const html = await response.text();

    const titleMatch = html.match(/<h2[^>]*>([^<]+)<\/h2>/);
    const descMatch = html.match(/<div class="description"[^>]*>([^<]+)/);
    const scoreMatch = extractBestScore(html);

    let startMatch = html.match(
      /Start file:[\s\S]*?<pre[^>]*>([\s\S]*?)<\/pre>/i
    );
    let endMatch = html.match(/End file:[\s\S]*?<pre[^>]*>([\s\S]*?)<\/pre>/i);

    // Fallback: some pages (e.g. 50ef5caf767623000200004b) omit the "Start file" label.
    if (!startMatch || !endMatch) {
      const preMatches = [...html.matchAll(/<pre[^>]*>([\s\S]*?)<\/pre>/gi)];
      if (preMatches.length >= 2) {
        startMatch = preMatches[preMatches.length - 2];
        endMatch = preMatches[preMatches.length - 1];
      }
    }

    if (!startMatch || !endMatch) return null;

    const leaderboardScore = extractBestScoreFromLeaderboard(html);
    const bestHumanScore = pickBestScore(scoreMatch, leaderboardScore);

    const parsedTitle = titleMatch?.[1]?.trim() || "VimGolf Challenge";
    const description = extractDescription(html) || `${parsedTitle} challenge`;

    return {
      id,
      title: parsedTitle,
      description,
      startText: decodeHtmlEntities(startMatch[1]),
      targetText: decodeHtmlEntities(endMatch[1]),
      bestHumanScore,
    };
  } catch {
    return null;
  }
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ");
}

function cleanText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function extractDescription(html: string): string | undefined {
  const tryDecode = (value?: string | null) =>
    value
      ? cleanText(decodeHtmlEntities(value.replace(/<[^>]+>/g, " ")))
      : undefined;
  const isDateish = (value: string) =>
    /\b\d{2}\/\d{2}\/\d{4}\b/i.test(value) ||
    /\b\d{1,2}:\d{2}(AM|PM)\b/i.test(value);

  const descBlock =
    html.match(/<div class="description"[^>]*>([\s\S]*?)<\/div>/i)?.[1] ?? null;
  const metaOg = html.match(
    /<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["'][^>]*>/i
  )?.[1];
  const metaName = html.match(
    /<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["'][^>]*>/i
  )?.[1];

  // Paragraph immediately after H2 and before the first <pre>/Start file section
  const h2Index = html.search(/<h2[^>]*>/i);
  let paraAfterH2: string | undefined;
  if (h2Index >= 0) {
    const slice = html.slice(h2Index);
    const preBoundary = slice.search(/<pre|Start file:/i);
    const head = preBoundary > 0 ? slice.slice(0, preBoundary) : slice;
    const para = head.match(/<p[^>]*>([\s\S]*?)<\/p>/i)?.[1];
    paraAfterH2 = para ? para.replace(/<[^>]+>/g, " ") : undefined;
  }

  const piChars = html.match(/(\d{2,6}\s*π\s*chars)/i)?.[1];

  const rawCandidates = [descBlock, paraAfterH2, metaOg, metaName, piChars];
  const candidates = rawCandidates.map(tryDecode).filter(Boolean) as string[];

  const pick = candidates.find(
    (t) => t.length > 0 && !PLACEHOLDER_DESCRIPTIONS.has(t) && !isDateish(t)
  );
  return pick;
}

function extractBestScore(html: string): number | null {
  const patterns = [
    /Best score[^0-9]*([0-9]+)/i,
    /record[^0-9]*([0-9]+)/i,
    /Best[^0-9]*([0-9]+)/i,
    /class="best[^"]*">(\d+)/i,
  ];

  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (match?.[1]) {
      const value = Number.parseInt(match[1], 10);
      if (Number.isFinite(value)) return value;
    }
  }

  return null;
}

function extractBestScoreFromLeaderboard(html: string): number | null {
  // Narrow to the leaderboard section to reduce noise from years/timestamps.
  const leaderboardSlice =
    html.match(/Leaderboard[\s\S]*?(?=Changelog|<\/body>|$)/i)?.[0] || html;

  // Strip tags and collapse whitespace.
  const text = leaderboardSlice
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  const scores = new Set<number>();

  // Pattern 1: "Score: 485"
  for (const match of text.matchAll(/Score:\s*([0-9]{1,4})/gi)) {
    const value = Number.parseInt(match[1], 10);
    if (value >= MIN_BEST_HUMAN_SCORE && value < 2000) scores.add(value);
  }

  // Pattern 2: leaderboard line formatted as "<score> #<rank>"
  for (const match of text.matchAll(/(?:^|\s)([0-9]{1,4})\s+#\d+\b/g)) {
    const value = Number.parseInt(match[1], 10);
    if (value >= MIN_BEST_HUMAN_SCORE && value < 2000) scores.add(value);
  }

  if (scores.size === 0) return null;
  return Math.min(...scores);
}

function normalizeScore(value: unknown): number {
  const num =
    typeof value === "string" ? Number.parseInt(value, 10) : (value as number);
  return Number.isFinite(num) ? num : BEST_HUMAN_UNKNOWN;
}

function pickBestScore(
  ...candidates: Array<number | null | undefined>
): number {
  const valid = candidates
    .filter((v) => Number.isFinite(v))
    .map((v) => Number(v))
    .filter((v) => v >= MIN_BEST_HUMAN_SCORE);
  if (valid.length === 0) return BEST_HUMAN_UNKNOWN;
  return Math.min(...valid);
}

export function getAllStaticChallenges(): Challenge[] {
  return [...staticChallenges, ...listOfflineChallenges(10)];
}

export function getDailyChallenge(date: string): Challenge {
  // Simple seeded random using DJB2 hash of the date string
  let hash = 5381;
  for (let i = 0; i < date.length; i++) {
    hash = (hash * 33) ^ date.charCodeAt(i);
  }
  // Force positive
  hash = hash >>> 0;

  const index = hash % staticChallenges.length;
  console.log(
    `[Challenge Source] getDailyChallenge for ${date}: hash=${hash}, index=${index}, id=${staticChallenges[index].id}`
  );
  return staticChallenges[index];
}

// Determine if a challenge id belongs to our default set (static + offline JSON)
export function isDefaultChallengeId(id: string): boolean {
  return Boolean(getChallengeById(id) || getOfflineChallenge(id));
}

// List all default challenges for seeding (full offline list, no limit)
export function listAllDefaultChallenges(): Challenge[] {
  return [...staticChallenges, ...listOfflineChallenges()];
}
