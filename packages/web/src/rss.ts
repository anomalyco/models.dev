import { escapeHtml } from "./shared.js";

export interface RssModel {
  name: string;
  description?: string;
  last_updated?: string;
  release_date?: string;
}

export function buildRssFeed(models: Record<string, RssModel>) {
  const items = Object.entries(models)
    .map(([id, model]) => ({
      id,
      model,
      date: model.last_updated ?? model.release_date,
    }))
    .filter((entry): entry is typeof entry & { date: string } => !!entry.date)
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 50);

  const itemXml = items
    .map(({ id, model, date }) => {
      const link = `https://models.dev/models/${id
        .split("/")
        .map(encodeURIComponent)
        .join("/")}`;
      // Dates may be month-precision (YYYY-MM); normalize to the 1st so the
      // pubDate is a valid date-time on every engine.
      const day = date.length === 7 ? `${date}-01` : date;
      return [
        "  <item>",
        `    <title>${escapeHtml(model.name)}</title>`,
        `    <link>${link}</link>`,
        `    <guid isPermaLink="true">${link}</guid>`,
        `    <pubDate>${new Date(`${day}T00:00:00Z`).toUTCString()}</pubDate>`,
        `    <description>${escapeHtml(model.description ?? "")}</description>`,
        "  </item>",
      ].join("\n");
    })
    .join("\n");

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0">',
    "<channel>",
    "  <title>Models.dev</title>",
    "  <link>https://models.dev</link>",
    "  <description>New and updated AI models in the models.dev catalog.</description>",
    "  <language>en</language>",
    itemXml,
    "</channel>",
    "</rss>",
    "",
  ].join("\n");
}
