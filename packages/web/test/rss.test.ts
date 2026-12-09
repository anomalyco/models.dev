import { describe, expect, test } from "bun:test";

import { buildRssFeed } from "../src/rss";

describe("buildRssFeed", () => {
  test("publishes a valid pubDate for month-precision dates", () => {
    const feed = buildRssFeed({
      "gnani/evon-v3.5": {
        name: "Evo",
        description: "month-precision entry",
        last_updated: "2026-11",
      },
      "acme/full-date": {
        name: "Full",
        description: "full-date entry",
        release_date: "2026-12-01",
      },
      "acme/no-date": { name: "NoDate" },
    });

    expect(feed).not.toContain("Invalid Date");
    expect(feed).not.toContain("acme/no-date");

    const dates = [...feed.matchAll(/<pubDate>([^<]+)<\/pubDate>/g)].map((match) => match[1]);
    expect(dates).toHaveLength(2);
    for (const date of dates) {
      expect(Number.isNaN(Date.parse(date))).toBe(false);
    }
    // Newest first; the YYYY-MM entry is normalized to the 1st.
    expect(dates[0]).toBe(new Date("2026-12-01T00:00:00Z").toUTCString());
    expect(dates[1]).toBe(new Date("2026-11-01T00:00:00Z").toUTCString());
  });

  test("escapes item titles and descriptions", () => {
    const feed = buildRssFeed({
      "acme/esc": {
        name: "A <B> & C",
        description: 'x "y" <z>',
        release_date: "2026-12-01",
      },
    });

    expect(feed).toContain("<title>A &lt;B&gt; &amp; C</title>");
    expect(feed).toContain("<description>x &quot;y&quot; &lt;z&gt;</description>");
  });
});
