import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

// Articles table — the single content model for the news platform (SQLite/libSQL).
export const articles = sqliteTable(
  'articles',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    title: text('title', { length: 300 }).notNull(),
    slug: text('slug', { length: 220 }).notNull().unique(),
    content: text('content').notNull(),
    author: text('author', { length: 150 }).notNull().default('Editorial'),
    published_at: integer('published_at', { mode: 'timestamp' }).notNull().defaultNow(),
    category: text('category', { length: 80 }).notNull().default('news'),
    // Cloud Turso DB (legacy schema) stores the image URL in `image`.
    featured_image: text('image'),
    summary: text('summary'),
    link: text('link'),
    source_name: text('source_name'),
    status: text('status').default('published'),
    // DM Motor Group vehicle facts (JSON) for automotive articles; null otherwise.
    dm_data: text('dm_data')
  },
  (t) => [index('articles_slug_idx').on(t.slug), index('articles_published_at_idx').on(t.published_at)]
);

export type Article = typeof articles.$inferSelect;
export type NewArticle = typeof articles.$inferInsert;