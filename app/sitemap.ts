import type { MetadataRoute } from "next";
import { publicPosts } from "./public-posts";
import { absoluteUrl, articlePath } from "../lib/site";

export const dynamic = "force-static";

export default function sitemap(): MetadataRoute.Sitemap {
  return [{ url: absoluteUrl() }, ...publicPosts.map((article) => ({
    url: absoluteUrl(articlePath(article.id)),
  }))];
}
