CREATE TABLE "login_rate_limit" (
  "key" TEXT NOT NULL PRIMARY KEY,
  "count" INTEGER NOT NULL CHECK ("count" >= 0),
  "window_start" INTEGER NOT NULL
);

CREATE INDEX "login_rate_limit_window_idx"
ON "login_rate_limit" ("window_start");
