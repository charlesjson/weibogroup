UPDATE "proxy_cache"
SET "expires_at" = NULL
WHERE "expires_at" IS NOT NULL
  AND LOWER("content_type") LIKE 'image/%';
