import { generatedPosts } from "./generated-posts";
import { isPublicCategory } from "../lib/content-utils.mjs";

export const publicPosts = generatedPosts.filter((article) => isPublicCategory(article.category));
